/**
 * Second chance for a Gusto signature notice that no rep matches by name (Robert 2026-12-21).
 *
 * Rep 56 is "Robert Peck" in Holding OS; he finished Gusto as "Bob Peck", so the notice
 * "Bob Peck from Rock n block florida llc can now be paid" matched nobody. The notice has
 * no email or phone, so gusto-agent/gusto-lookup.js opens that person in Gusto (read-only)
 * and reads the email(s) and phone they gave. This file decides which rep that is: the
 * personal email (any case) or the phone (last 10 digits) must point to exactly one rep.
 */
import { db, ONBOARDING, logActivity } from "./db";
import { REP_STATUSES, type RepStatus } from "../modules/reps/types";

export interface GustoPerson { name?: string; legal_name?: string | null; emails?: string[]; phones?: string[] }
export interface ContactRep { id: number; first_name: string; last_name: string; status: string; personal_email?: string | null; phone_e164?: string | null }

export function emailKey(s: string | null | undefined): string {
  return String(s ?? "").trim().toLowerCase();
}

/** Last 10 digits: "+1 (727) 555-0100", "7275550100" and "+17275550100" are the same phone. */
export function phoneKey(s: string | null | undefined): string {
  const d = String(s ?? "").replace(/\D/g, "");
  return d.length >= 10 ? d.slice(-10) : "";
}

/** The one rep whose email or phone the Gusto person carries, or why there is none. */
export function matchByContact(reps: ContactRep[], people: GustoPerson[]): { rep: ContactRep | null; note: string } {
  if (!people.length) return { rep: null, note: "Gusto lookup: nobody with that name in the company" };
  const emails = new Set(people.flatMap((p) => p.emails ?? []).map(emailKey).filter(Boolean));
  const phones = new Set(people.flatMap((p) => p.phones ?? []).map(phoneKey).filter(Boolean));
  const how = new Map<number, string[]>();
  for (const r of reps) {
    if (r.status === "inactive") continue;
    const why: string[] = [];
    if (emailKey(r.personal_email) && emails.has(emailKey(r.personal_email))) why.push("email");
    if (phoneKey(r.phone_e164) && phones.has(phoneKey(r.phone_e164))) why.push("phone");
    if (why.length) how.set(r.id, why);
  }
  if (how.size === 1) {
    const [id, why] = [...how][0];
    return { rep: reps.find((r) => r.id === id)!, note: `matched by ${why.join(" + ")} from Gusto` };
  }
  if (how.size > 1) return { rep: null, note: `Gusto lookup: email/phone match ${how.size} reps (${[...how.keys()].join(", ")}) — ambiguous` };
  return { rep: null, note: `Gusto lookup: ${people.length} person(s) found, no rep with that email or phone` };
}

/** Still waiting for the signature, so the notice should move the card (not only link it). */
export function beforeContractSigned(status: string): boolean {
  return REP_STATUSES.indexOf(status as RepStatus) < REP_STATUSES.indexOf("contract_signed" as RepStatus);
}

/**
 * Link a notice to its rep. Reps before Contract Signed also get the normal rep.gusto_signed
 * action (Gusto item, Contract Signed, ops text); reps already past it are only linked.
 */
export async function linkSignature(
  ev: { id: number; internet_message_id: string; subject: string; received_at: string; gusto_name: string | null; gusto_company: string | null },
  rep: ContactRep, note: string,
): Promise<"signed" | "linked"> {
  const { error } = await db().schema(ONBOARDING).from("gusto_signature_events")
    .update({ rep_id: rep.id, matched: true, note }).eq("id", ev.id);
  if (error) throw new Error(`gusto_signature_events: ${error.message}`);
  await logActivity(rep.id, "gusto_signature_detected", `Gusto: "${ev.subject}" (${note})`, { subject: ev.subject, received_at: ev.received_at });
  if (!beforeContractSigned(rep.status)) return "linked";
  const { error: oErr } = await db().schema(ONBOARDING).from("outbox").upsert(
    { action_type: "rep.gusto_signed", rep_id: rep.id, payload: { gusto_name: ev.gusto_name, gusto_company: ev.gusto_company, subject: ev.subject }, dedupe_key: `gusto_signed:${ev.internet_message_id}` },
    { onConflict: "dedupe_key", ignoreDuplicates: true });
  if (oErr) throw new Error(`outbox: ${oErr.message}`);
  return "signed";
}
