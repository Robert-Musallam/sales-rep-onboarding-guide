/**
 * Re-match Gusto "can now be paid" notices the watcher left unmatched, using the
 * current matcher (name, then business name), and with --lookup also the Gusto
 * lookup (the person's email / phone read from Gusto, matched to a rep).
 *
 *   npx tsx scripts/gusto_signature_rematch.ts                      preview only
 *   npx tsx scripts/gusto_signature_rematch.ts --lookup             preview, also looking people up in Gusto
 *   npx tsx scripts/gusto_signature_rematch.ts --lookup --id=6242   only that notice
 *   npx tsx scripts/gusto_signature_rematch.ts --send [--lookup]    write
 *
 * --lookup drives the agents' Chrome (:9336) read-only through gusto-agent/lookup-run.sh,
 * which takes the agents' run lock; it waits for nothing and reports "busy" instead.
 *
 * With --send, each newly matched notice is linked to its rep and logged.
 * Only reps still BEFORE contract_signed also get the normal rep.gusto_signed
 * action (ticks the Gusto item, moves the card to Contract Signed, texts ops).
 * Reps already at or past Contract Signed are only linked — no text, no move.
 */
import { execFileSync } from "node:child_process";
import path from "node:path";
import { db, ONBOARDING } from "../worker/db";
import { matchRep } from "../worker/watchers";
import { matchByContact, linkSignature, beforeContractSigned, type ContactRep, type GustoPerson } from "../worker/signer-match";

const arg = (k: string) => process.argv.find((a) => a.startsWith(`--${k}=`))?.split("=")[1];

function lookup(gustoName: string, company: string): { ok?: boolean; reason?: string; people?: GustoPerson[] } {
  const script = path.join(__dirname, "..", "gusto-agent", "lookup-run.sh");
  let text = "";
  try {
    text = execFileSync("/bin/bash", [script, JSON.stringify({ gusto_name: gustoName, company })], { encoding: "utf8", timeout: 180_000, env: { ...process.env, SIG_EVENT_ID: "" } });
  } catch (e) { text = String((e as { stdout?: string }).stdout ?? ""); }
  try { return JSON.parse(text.trim().split("\n").pop() ?? "{}"); } catch { return { ok: false, reason: "no output" }; }
}

async function main() {
  const send = process.argv.includes("--send");
  const withLookup = process.argv.includes("--lookup");
  const only = Number(arg("id") ?? 0);
  let q = db().schema(ONBOARDING).from("gusto_signature_events")
    .select("id, internet_message_id, subject, received_at, gusto_name, gusto_company, note")
    .eq("matched", false).order("received_at", { ascending: true });
  if (only) q = q.eq("id", only);
  const { data: events, error } = await q;
  if (error) throw new Error(error.message);
  const { data: reps, error: rErr } = await db().schema(ONBOARDING).from("reps")
    .select("id, first_name, last_name, status, business_name, personal_email, phone_e164, territory:territories(name)").neq("status", "inactive");
  if (rErr) throw new Error(rErr.message);

  console.log(`${send ? "SEND" : "PREVIEW"}${withLookup ? " + Gusto lookup" : ""} — ${events?.length ?? 0} unmatched notice(s)`);
  for (const e of events ?? []) {
    const day = String(e.received_at).slice(0, 10);
    const byName = matchRep((reps ?? []) as any, e.gusto_name ?? "", e.gusto_company ?? "");
    let rep = byName.rep as ContactRep | null;
    let note = byName.note;
    if (!rep && withLookup) {
      const r = lookup(e.gusto_name ?? "", e.gusto_company ?? "");
      if (!r.ok) note = `${note}; Gusto lookup failed (${r.reason ?? "?"})`;
      else ({ rep, note } = matchByContact((reps ?? []) as ContactRep[], r.people ?? []));
    }
    if (!rep) { console.log(`- [${e.id}] ${day} "${e.subject}" → still unmatched (${note})`); continue; }
    const before = beforeContractSigned(rep.status);
    const action = before ? "link + rep.gusto_signed (Gusto item, Contract Signed, ops text)" : `link only (rep already ${rep.status})`;
    console.log(`- [${e.id}] ${day} "${e.subject}" → rep ${rep.id} ${rep.first_name} ${rep.last_name} [${rep.status}] (${note}) → ${action}`);
    if (!send) continue;
    await linkSignature(e as any, rep, `${note} (re-matched ${new Date().toISOString().slice(0, 10)})`);
  }
}
main().catch((e) => { console.error("❌", e.message ?? e); process.exit(1); });
