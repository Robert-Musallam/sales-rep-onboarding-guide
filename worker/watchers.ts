import { db, ONBOARDING, getSetting, logActivity, rememberSetting } from "./db";
import * as graph from "./connectors/graph";
import { alert } from "./alert";
import { postRnbSlack } from "./rnb-slack";

/**
 * Watchers: sweeps whose trigger is an external signal rather than the clock.
 *
 * Right now there is one — the Gusto contract signature. Gusto has no webhook
 * and sends no mail that says "signed"; the one observable event is the notice
 * that lands in the admin inbox when a contractor finishes setting up their
 * account: "<Name> from <Company> can now be paid". That mail is the signature.
 *
 * Same contract as the sweeps: runs every pass, enqueues outbox rows, and the
 * queue owns delivery, retry and the send gate. Re-running is a no-op — every
 * mail is recorded by its own message id in `gusto_signature_events`.
 */

const SUBJECT = /^(.+?)\s+from\s+(.+?)\s+can now be paid\s*$/i;

/** Lowercase, unaccented, punctuation-free — for comparing human names. */
function norm(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Does the name Gusto used refer to this rep?
 *
 * Last name must match outright. First names are compared by prefix, because
 * Gusto carries whatever the rep typed into their own profile and reps shorten
 * their names there: the mail that prompted this feature said "Phil Carver" for
 * the rep the app knows as "Philip Carver".
 */
export function nameMatches(gustoName: string, first: string, last: string): boolean {
  const parts = norm(gustoName).split(" ");
  if (parts.length < 2) return false;
  const gLast = parts[parts.length - 1];
  const gFirst = parts[0];
  const rLast = norm(last);
  const rFirst = norm(first);
  if (!gLast || !rLast || gLast !== rLast) return false;
  return gFirst === rFirst || gFirst.startsWith(rFirst) || rFirst.startsWith(gFirst);
}

/**
 * Gusto's company names ("Rock n block arizona", "Rock n block florida llc")
 * are per-entity, not per-territory, so they only ever break a tie between two
 * reps who share a surname — never used to reject an otherwise clean match.
 */
function companyHints(company: string, territory: string | null): boolean {
  if (!territory) return false;
  const c = norm(company);
  const t = norm(territory);
  if (c.includes(t)) return true;
  // Florida is one Gusto entity; the app calls that territory Tampa.
  if (t === "tampa" && c.includes("florida")) return true;
  return false;
}

interface RepRow {
  id: number;
  first_name: string;
  last_name: string;
  status: string;
  business_name?: string | null;
  territory?: { name: string } | null;
  gusto_agent_company?: string | null;
  gusto_agent_at?: string | null;
}

const BIZ_SUFFIX = new Set(["llc", "pllc", "inc", "incorporated", "corp", "corporation", "co", "company", "ltd", "lp", "llp"]);

/**
 * Business names for comparison: unaccented, lowercase, punctuation dropped
 * (not spaced, so "L.L.C." → "llc"), trailing entity suffixes removed. Reps who
 * contract through an EIN finish Gusto under the business ("Koenig Sales
 * Services LLC from Rock n block arizona can now be paid"), so the notice has
 * no person's name in it at all.
 */
export function bizNorm(s: string | null | undefined): string {
  const words = String(s ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9\s]/g, "")
    .split(/\s+/)
    .filter(Boolean);
  while (words.length > 1 && BIZ_SUFFIX.has(words[words.length - 1])) words.pop();
  return words.join(" ");
}

/** The rep this signature belongs to, or why it could not be pinned down. */
export function matchRep(
  reps: RepRow[],
  gustoName: string,
  company: string,
): { rep: RepRow | null; note: string } {
  const byName = reps.filter((r) => nameMatches(gustoName, r.first_name, r.last_name));
  if (byName.length === 1) return { rep: byName[0], note: "matched by name" };
  if (byName.length === 0) {
    // EIN contractors sign as their business — compare against reps.business_name.
    const g = bizNorm(gustoName);
    const byBiz = g ? reps.filter((r) => r.business_name && bizNorm(r.business_name) === g) : [];
    if (byBiz.length === 1) return { rep: byBiz[0], note: "matched by business name" };
    if (byBiz.length > 1) {
      const t = byBiz.filter((r) => companyHints(company, r.territory?.name ?? null));
      if (t.length === 1) return { rep: t[0], note: "matched by business name + company" };
      return { rep: null, note: `business "${gustoName}" matches ${byBiz.length} reps (${byBiz.map((r) => r.id).join(", ")}) — ambiguous` };
    }
    return { rep: null, note: `no rep matches "${gustoName}" (by name or business name)` };
  }
  const byTerritory = byName.filter((r) => companyHints(company, r.territory?.name ?? null));
  if (byTerritory.length === 1) return { rep: byTerritory[0], note: "matched by name + company" };
  return {
    rep: null,
    note: `"${gustoName}" matches ${byName.length} reps (${byName.map((r) => r.id).join(", ")}) — ambiguous`,
  };
}

/**
 * Who could an unmatched notice belong to? Only reps still waiting for a signature
 * (contract_sent), the ones the Gusto agent added to that same Gusto company first,
 * then the most recently added. Suggestions for a person to confirm, never a match.
 */
export function signatureCandidates(reps: RepRow[], company: string, max = 3): RepRow[] {
  const same = (r: RepRow) => (norm(r.gusto_agent_company ?? "") === norm(company) ? 1 : 0);
  const at = (r: RepRow) => Date.parse(r.gusto_agent_at ?? "") || 0;
  return reps
    .filter((r) => r.status === "contract_sent")
    .sort((a, b) => same(b) - same(a) || at(b) - at(a))
    .slice(0, max);
}

/**
 * Slack text for a notice no rep matches. Rep 42 (2026-12-12): the rep chose
 * "individual" on our form but finished Gusto under a company name, so the notice
 * carried a name we did not know and the card sat in Contract Sent for two days.
 */
export function unmatchedText(gustoName: string, company: string, reps: RepRow[]): string {
  const c = signatureCandidates(reps, company);
  const who = (r: RepRow) => {
    const added = r.gusto_agent_at ? `, added to Gusto ${r.gusto_agent_at.slice(0, 10)}` : "";
    const here = norm(r.gusto_agent_company ?? "") === norm(company) ? ", same Gusto company" : "";
    return `• ${r.first_name} ${r.last_name} (${r.territory?.name ?? "—"}${added}${here})`;
  };
  const head = `:warning: *Gusto signature not matched* · "${gustoName}" finished onboarding in ${company}, but no rep has that name or business name.`;
  return c.length
    ? `${head}\nReps still waiting in Contract Sent:\n${c.map(who).join("\n")}\nIf it is one of them, move the card to Contract Signed in Holding OS.`
    : `${head}\nNo rep is waiting in Contract Sent, so this is probably a contractor outside the rep onboarding.`;
}

/**
 * Read the admin inbox for Gusto signature notices and enqueue one
 * `rep.gusto_signed` action per new mail.
 *
 * The cursor is a watermark, not a guarantee: it is re-read with a small
 * overlap and duplicates are cut by the unique message id, so a mail that
 * arrives while a pass is mid-flight is never lost.
 */
export async function watchGustoSignatures(): Promise<void> {
  if ((await getSetting<boolean>("gusto_signature_watch_enabled", true)) === false) return;
  const mailbox =
    (await getSetting<string>("gusto_signature_mailbox")) || (await getSetting<string>("admin_upn")) || "";
  if (!mailbox) return;
  const sender = ((await getSetting<string>("gusto_signature_sender")) ?? "gustonoreply@gusto.com").toLowerCase();
  const cursor = (await getSetting<string>("gusto_signature_cursor")) ?? new Date().toISOString();
  const OVERLAP_MS = 10 * 60_000;
  const since = new Date(Date.parse(cursor) - OVERLAP_MS).toISOString();

  const messages = (await graph.listInboxSince(mailbox, since)).filter((m) => m.from === sender);
  const signatures = messages
    .map((m) => ({ m, parsed: SUBJECT.exec(m.subject) }))
    .filter((x) => x.parsed);

  // The watermark moves over everything read, not just the signatures — payroll
  // noise from the same sender must not be re-read on every pass.
  const newest = messages.length ? messages[messages.length - 1].receivedDateTime : null;

  if (signatures.length) {
    const { data: reps, error } = await db()
      .schema(ONBOARDING)
      .from("reps")
      .select("id, first_name, last_name, status, business_name, gusto_agent_company, gusto_agent_at, territory:territories(name)")
      .neq("status", "inactive");
    if (error) throw new Error(`reps: ${error.message}`);

    for (const { m, parsed } of signatures) {
      const gustoName = parsed![1].trim();
      const company = parsed![2].trim();
      const { rep, note } = matchRep((reps ?? []) as unknown as RepRow[], gustoName, company);

      const { data: inserted, error: iErr } = await db()
        .schema(ONBOARDING)
        .from("gusto_signature_events")
        .upsert(
          {
            internet_message_id: m.internetMessageId,
            graph_message_id: m.id,
            subject: m.subject,
            received_at: m.receivedDateTime,
            gusto_name: gustoName,
            gusto_company: company,
            rep_id: rep?.id ?? null,
            matched: Boolean(rep),
            note,
          },
          { onConflict: "internet_message_id", ignoreDuplicates: true },
        )
        .select("id");
      if (iErr) throw new Error(`gusto_signature_events: ${iErr.message}`);
      if (!inserted?.length) continue; // already handled by an earlier pass

      if (!rep) {
        // Nobody to attribute it to: never guess, but say so. The notice was just
        // recorded, so this runs once per mail. A failed post must not stop the watcher.
        console.warn(`gusto signature unmatched: ${m.subject} — ${note}`);
        try {
          await postRnbSlack(unmatchedText(gustoName, company, (reps ?? []) as unknown as RepRow[]));
        } catch (e) {
          await alert("Gusto signature not matched to a rep", `${m.subject} — ${note} (Slack post failed: ${(e as Error).message})`);
        }
        continue;
      }

      const { error: oErr } = await db()
        .schema(ONBOARDING)
        .from("outbox")
        .upsert(
          [
            {
              action_type: "rep.gusto_signed",
              rep_id: rep.id,
              payload: { gusto_name: gustoName, gusto_company: company, subject: m.subject },
              dedupe_key: `gusto_signed:${m.internetMessageId}`,
            },
          ],
          { onConflict: "dedupe_key", ignoreDuplicates: true },
        );
      if (oErr) throw new Error(`outbox: ${oErr.message}`);
      await logActivity(rep.id, "gusto_signature_detected", `Gusto: "${m.subject}" (${note})`, {
        subject: m.subject,
        received_at: m.receivedDateTime,
      });
    }
  }

  if (newest && Date.parse(newest) > Date.parse(cursor)) {
    await db()
      .schema(ONBOARDING)
      .from("app_settings")
      .update({ value: newest })
      .eq("key", "gusto_signature_cursor");
    rememberSetting("gusto_signature_cursor", newest);
  }
}
