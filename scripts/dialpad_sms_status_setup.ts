/**
 * One-time wiring for SMS delivery status (supabase/functions/dialpad-sms-events).
 *
 *   npx tsx scripts/dialpad_sms_status_setup.ts          dry run: show what would be created
 *   npx tsx scripts/dialpad_sms_status_setup.ts --send   create the webhook + outbound SMS subscription
 *
 * Needs in .env.local: DIALPAD_API_KEY (already there) and DIALPAD_WEBHOOK_SECRET
 * (a new random value; the same value goes to the edge function with
 * `supabase secrets set DIALPAD_WEBHOOK_SECRET=...`). Never printed.
 *
 * The subscription is scoped to the Dialpad target that owns app_settings.dialpad_from_number
 * (the number the worker texts from), so other people's texting does not reach the function.
 * Leaves the existing Make webhook and its inbound subscriptions alone.
 */
import { ENV } from "../worker/env";
import { getSetting } from "../worker/db";

const SEND = process.argv.includes("--send");

async function dp(path: string, init?: RequestInit): Promise<any> {
  const r = await fetch(`${ENV.dialpadBaseUrl()}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${ENV.dialpadApiKey()}`, "Content-Type": "application/json", ...(init?.headers ?? {}) },
  });
  const t = await r.text();
  if (!r.ok) throw new Error(`dialpad ${init?.method ?? "GET"} ${path}: ${r.status} ${t.slice(0, 300)}`);
  return t ? JSON.parse(t) : {};
}

async function main() {
  const secret = process.env.DIALPAD_WEBHOOK_SECRET ?? "";
  if (!secret) throw new Error("DIALPAD_WEBHOOK_SECRET is not set in .env.local");
  const supabaseUrl = ENV.supabaseUrl().replace(/\/$/, "");
  const hookUrl = `${supabaseUrl}/functions/v1/dialpad-sms-events`;
  const from = (await getSetting<string>("dialpad_from_number")) ?? "";
  if (!from) throw new Error("app_settings.dialpad_from_number is empty");

  const num = await dp(`/numbers/${encodeURIComponent(from)}`);
  const target = { target_type: num.target_type, target_id: num.target_id };
  console.log(`from number …${from.slice(-4)} belongs to ${target.target_type} ${target.target_id}`);

  const hooks = await dp("/webhooks");
  const existing = (hooks.items ?? []).find((h: any) => String(h.hook_url ?? "").startsWith(hookUrl));
  console.log(existing ? `webhook already exists: ${existing.id}` : `would create webhook → ${hookUrl} (signed, HS256)`);
  const subs = await dp("/subscriptions/sms");
  const sub = existing && (subs.items ?? []).find((s: any) => String(s.webhook?.id ?? s.endpoint?.id ?? "") === String(existing.id));
  console.log(sub ? `subscription already exists: ${sub.id}` : `would create SMS subscription: outbound, status=true, ${target.target_type} ${target.target_id}`);
  if (!SEND) { console.log("dry run — nothing created (pass --send)"); return; }

  const hook = existing ?? (await dp("/webhooks", { method: "POST", body: JSON.stringify({ hook_url: hookUrl, secret }) }));
  console.log(`webhook: ${hook.id}`);
  if (!sub) {
    // The docs name the field webhook_id in prose and endpoint_id in the schema: send both.
    const created = await dp("/subscriptions/sms", {
      method: "POST",
      body: JSON.stringify({ direction: "outbound", status: true, enabled: true, include_internal: false, ...target, webhook_id: hook.id, endpoint_id: hook.id }),
    });
    console.log(`subscription: ${created.id} (direction ${created.direction}, status ${created.status})`);
  }
}

main().catch((e) => { console.error(e.message ?? e); process.exit(1); });
