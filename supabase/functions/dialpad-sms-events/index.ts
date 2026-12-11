// Supabase Edge Function: dialpad-sms-events
// Delivery status for the onboarding SMS the worker sends through Dialpad.
//
// Dialpad posts one event per status change of an outbound SMS once an SMS
// event subscription exists with direction=outbound and status=true
// (scripts/dialpad_sms_status_setup.ts creates it). With a webhook secret the
// body is a JWT signed HS256 with that secret, which is verified here.
//
// For each final status (delivered / failed / undelivered) of a message the
// worker sent to a rep, i.e. a `sms_sent` activity whose payload.dialpad.id is
// the event id:
//   • logs `sms_delivered` or `sms_failed` on the rep's timeline (once per id + status)
//   • queues outbox `monitor.sms_status`, which the Mac worker posts to Slack #monitor
//     (✅ delivered · 🔴 failed/undelivered), using the bot token it already has.
// Events for anything else (ops copies, other Dialpad traffic, pending/sent) are ignored.
//
// Deploy:  supabase functions deploy dialpad-sms-events --no-verify-jwt
// Secret:  supabase secrets set DIALPAD_WEBHOOK_SECRET=<same value the setup script gives Dialpad>
// Wire:    scripts/dialpad_sms_status_setup.ts --send (webhook + outbound SMS subscription)
import { createClient } from "npm:@supabase/supabase-js@2";

const supabase = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { autoRefreshToken: false, persistSession: false } },
);

const FINAL = new Set(["delivered", "failed", "undelivered"]);

function b64urlToBytes(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=");
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

/** HS256 JWT → payload, or null when the signature does not match. */
async function verifyJwt(token: string, secret: string): Promise<Record<string, unknown> | null> {
  const parts = token.trim().split(".");
  if (parts.length !== 3) return null;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("HMAC", key, b64urlToBytes(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  if (!ok) return null;
  return JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[1])));
}

const last4 = (n: unknown) => String(n ?? "").replace(/\D/g, "").slice(-4);

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("method not allowed", { status: 405 });
  const secret = Deno.env.get("DIALPAD_WEBHOOK_SECRET") ?? "";
  if (!secret) return new Response("not configured", { status: 503 });

  const body = await req.text();
  const ev = await verifyJwt(body, secret);
  if (!ev) return new Response("bad signature", { status: 401 });

  const status = String(ev.message_status ?? "").toLowerCase();
  if (String(ev.direction ?? "") !== "outbound" || !FINAL.has(status)) return new Response("ignored", { status: 200 });
  const id = String(ev.id ?? "");
  if (!id) return new Response("ignored (no id)", { status: 200 });

  // The send this event belongs to: a rep SMS the worker logged with Dialpad's id.
  const { data: sent } = await supabase
    .schema("shared")
    .from("entity_activity")
    .select("entity_id, payload")
    .eq("entity_type", "rep")
    .eq("action", "sms_sent")
    .eq("payload->dialpad->>id", id)
    .limit(1);
  const hit = sent?.[0];
  if (!hit) return new Response("ignored (not an onboarding SMS)", { status: 200 });
  const repId = Number(hit.entity_id);
  const templateKey = String((hit.payload as Record<string, unknown>)?.template_key ?? "sms");
  const to = String((hit.payload as Record<string, unknown>)?.to ?? (Array.isArray(ev.to_number) ? ev.to_number[0] : ""));
  const result = ev.message_delivery_result ? String(ev.message_delivery_result) : null;
  const action = status === "delivered" ? "sms_delivered" : "sms_failed";

  // Once per message id + outcome (Dialpad may resend an event).
  const { data: seen } = await supabase
    .schema("shared")
    .from("entity_activity")
    .select("id")
    .eq("entity_type", "rep")
    .eq("entity_id", String(repId))
    .eq("action", action)
    .eq("payload->>dialpad_id", id)
    .limit(1);
  if (seen?.length) return new Response("ok (already recorded)", { status: 200 });

  const summary = status === "delivered"
    ? `Dialpad: ${templateKey} SMS delivered to …${last4(to)}`
    : `Dialpad: ${templateKey} SMS ${status} to …${last4(to)}${result ? ` (${result})` : ""}`;
  await supabase.schema("shared").from("entity_activity").insert({
    entity_type: "rep",
    entity_id: String(repId),
    actor_type: "system",
    actor_label: "dialpad-sms-events",
    action,
    summary,
    payload: { dialpad_id: id, message_status: status, message_delivery_result: result, template_key: templateKey },
  });
  await supabase.schema("onboarding").from("outbox").upsert(
    [{
      action_type: "monitor.sms_status",
      rep_id: repId,
      payload: { dialpad_id: id, status, result, template_key: templateKey, to_last4: last4(to) },
      dedupe_key: `sms_status:${id}:${status}`,
    }],
    { onConflict: "dedupe_key", ignoreDuplicates: true },
  );
  return new Response(`ok (${action})`, { status: 200 });
});
