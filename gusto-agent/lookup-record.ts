/**
 * Called by lookup-run.sh when the worker started it (SIG_EVENT_ID set): match the Gusto person's
 * email / phone to a rep and link the signature notice, or leave it unmatched with a note.
 *
 *   npx tsx gusto-agent/lookup-record.ts <gusto_signature_events.id> <lookup-out.json>
 *
 * Writes only the notice's link/note, the rep timeline and (for a rep before Contract Signed) the
 * normal rep.gusto_signed action. Never the email or phone themselves.
 */
import { readFileSync } from "node:fs";
import { db, ONBOARDING } from "../worker/db";
import { alert } from "../worker/alert";
import { matchByContact, linkSignature, type GustoPerson, type ContactRep } from "../worker/signer-match";

const RETRY_MIN = 5;

async function main() {
  const [idS, outPath] = process.argv.slice(2);
  const id = Number(idS);
  if (!id || !outPath) throw new Error("usage: lookup-record.ts <event_id> <out.json>");
  const { data: ev, error } = await db().schema(ONBOARDING).from("gusto_signature_events")
    .select("id, internet_message_id, subject, received_at, gusto_name, gusto_company, matched, note").eq("id", id).maybeSingle();
  if (error || !ev) throw new Error(`event ${id} not found`);
  if (ev.matched) return console.log(`event ${id} already matched — nothing to do`);

  let r: { ok?: boolean; reason?: string; people?: GustoPerson[] } = {};
  try { r = JSON.parse(readFileSync(outPath, "utf8").trim().split("\n").pop() ?? "{}"); } catch { /* empty */ }

  if (r.reason === "busy") {
    // Another agent run had the browser: try again shortly.
    await db().schema(ONBOARDING).from("outbox")
      .update({ state: "pending", run_after: new Date(Date.now() + RETRY_MIN * 60_000).toISOString() })
      .eq("dedupe_key", `gusto_lookup:${ev.internet_message_id}`);
    return console.log(`event ${id}: browser busy — retry in ${RETRY_MIN} min`);
  }
  const base = String(ev.note ?? "").replace(/ · Gusto lookup.*$/, "");
  if (!r.ok) {
    const note = `${base} · Gusto lookup failed (${r.reason ?? "no result"})`;
    await db().schema(ONBOARDING).from("gusto_signature_events").update({ note }).eq("id", id);
    await alert("Gusto signature: lookup failed", `"${ev.subject}" — ${r.reason ?? "no result"}. Match it by hand in Holding OS.`);
    return console.log(note);
  }

  const { data: reps, error: rErr } = await db().schema(ONBOARDING).from("reps")
    .select("id, first_name, last_name, status, personal_email, phone_e164").neq("status", "inactive");
  if (rErr) throw new Error(rErr.message);
  const { rep, note } = matchByContact((reps ?? []) as ContactRep[], r.people ?? []);
  if (!rep) {
    await db().schema(ONBOARDING).from("gusto_signature_events").update({ note: `${base} · ${note}` }).eq("id", id);
    return console.log(`event ${id}: ${note}`);
  }
  const done = await linkSignature(ev, rep, note);
  console.log(`event ${id} → rep ${rep.id} (${note}) → ${done === "signed" ? "rep.gusto_signed queued" : `linked only (rep already ${rep.status})`}`);
}

main().catch(async (e) => {
  console.error("lookup-record failed:", e?.message ?? e);
  await alert("Gusto signature: could not record lookup", String(e?.message ?? e)).catch(() => {});
  process.exit(1);
});
