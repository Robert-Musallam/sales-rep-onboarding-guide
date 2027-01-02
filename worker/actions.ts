import { doneNoticeRow, noticeSince, startNoticeVars } from "../lib/onboardingStartNotice";
import { db, ONBOARDING, SHARED, getSetting, getTemplate, logActivity } from "./db";
import { smsStatusText } from "./sms-status-text";
import { gate } from "./env";
import { completeChecklistItem, advanceStatus } from "./checklist";
import { gustoAddContractor, gustoLookupSigner } from "./gusto-agent";
import { m365AssignLicense } from "./m365-agent";
import { hcpCreateUser } from "./hcp-agent";
import { alert } from "./alert";
import { ENV } from "./env";
import { renderTemplate, renderFileTemplate } from "./templates";
import * as academyRoster from "./connectors/academy-roster";
import { stateFromZip } from "./usState";
import { inviteBlockedReason, SENDER_UPN_SETTING } from "../lib/brandCultureSender";
import * as graph from "./connectors/graph";
import * as dialpad from "./connectors/dialpad";
import * as hcp from "./connectors/hcp";
import * as jotform from "./connectors/jotform";

/**
 * Outbox action handlers. Contract:
 *  - return {done: true, note} on success
 *  - return {skipped: true, note} when a send gate blocked it (dry-run / pilot)
 *  - throw to retry (the executor backs off and eventually fails the row)
 * Every handler is idempotent: it checks the rep row for already-done work
 * before touching the outside world.
 */
export type ActionResult = { done: true; note?: string } | { skipped: true; note: string };

export interface Rep {
  id: number;
  status: string;
  first_name: string;
  last_name: string;
  personal_email: string | null;
  phone_e164: string | null;
  phone_os: string | null;
  contractor_type: "individual" | "business" | null;
  business_name: string | null;
  home_address: string | null;
  zip_code: string | null;
  dob: string | null;
  expected_start: string | null;
  info: Record<string, unknown>;
  manager_name: string | null;
  territory_id: number | null;
  rnb_email: string | null;
  m365_user_id: string | null;
  m365_temp_password: string | null;
  teams_chat_id: string | null;
  phone_room_chat_id: string | null;
  hcp_employee_id: string | null;
  jotform_info_submission_id: string | null;
  is_test: boolean;
  territory?: { name: string; post_sales_chat_ids: string[]; hcp_api_key_env: string | null; shipping_address: string | null } | null;
}

async function loadRep(repId: number): Promise<Rep> {
  const { data, error } = await db()
    .schema(ONBOARDING)
    .from("reps")
    .select("*, territory:territories(name, post_sales_chat_ids, hcp_api_key_env, shipping_address)")
    .eq("id", repId)
    .maybeSingle();
  if (error) throw new Error(`loadRep: ${error.message}`);
  if (!data) throw new Error(`rep ${repId} not found`);
  return data as unknown as Rep;
}

async function updateRep(repId: number, patch: Record<string, unknown>) {
  const { error } = await db().schema(ONBOARDING).from("reps").update(patch).eq("id", repId);
  if (error) throw new Error(`updateRep: ${error.message}`);
}

export const ACADEMY_EMAIL_SUBJECT = "Welcome to Rock N Block Academy: your training starts here";

/** Queue the "rep finished onboarding" notice (dedupe: once per rep; never for test reps or while off). */
async function queueDoneNotice(rep: Rep): Promise<void> {
  if (rep.is_test || (await getSetting("onboarding_done_notice_mode")) !== "on") return;
  const { error } = await db().schema(ONBOARDING).from("outbox").upsert([doneNoticeRow(rep.id)], { onConflict: "dedupe_key", ignoreDuplicates: true });
  if (error) throw new Error(`outbox: ${error.message}`);
}

/** One automated 1:1 notice about a rep, admin account → onboarding_start_notice_to_upn. */
async function sendOnboardingNotice(rep: Rep, template: string, activity: string, what: string): Promise<ActionResult> {
  // Idempotent: a retry after the message went out must not send it twice.
  const { data: sent, error } = await db().schema(SHARED).from("entity_activity")
    .select("action").eq("entity_type", "rep").eq("entity_id", String(rep.id)).eq("action", activity).limit(1);
  if (error) throw new Error(`activity read: ${error.message}`);
  if (sent?.length) return { done: true, note: "notice already sent" };
  const adminUpn = ((await getSetting<string>("admin_upn")) ?? "").trim();
  const to = ((await getSetting<string>("onboarding_start_notice_to_upn")) ?? "").trim();
  const name = ((await getSetting<string>("onboarding_start_notice_to_name")) ?? "").trim();
  if (!adminUpn || !to || !name) throw new Error("PERMANENT: admin_upn, onboarding_start_notice_to_upn or onboarding_start_notice_to_name is empty (Onboarding Setup → App Settings)");
  const { body } = await renderTemplate(template, startNoticeVars(rep, name));
  const verdict = gate("teams");
  if (!verdict.allowed) return { skipped: true, note: `${verdict.reason} — would tell ${name}: ${what}` };
  const chatId = await graph.createOneOnOneChat(adminUpn, to);
  await graph.sendChatMessage(chatId, body);
  await logActivity(rep.id, activity, `Automated Teams notice sent to ${name}: ${what}`);
  return { done: true, note: `sent to ${name}` };
}

/** Queue the separate Academy email (dedupe: once per rep). */
async function queueAcademyWelcome(repId: number): Promise<void> {
  const { error } = await db().schema(ONBOARDING).from("outbox").upsert(
    [{ action_type: "email.academy_welcome", rep_id: repId, payload: {}, dedupe_key: `academy.welcome_email:${repId}` }],
    { onConflict: "dedupe_key", ignoreDuplicates: true },
  );
  if (error) throw new Error(`outbox: ${error.message}`);
}

/** Trim, drop blanks, and collapse case-insensitive duplicates. */
function dedupeEmails(list: (string | null | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of list) {
    const addr = (raw ?? "").trim();
    if (!addr || seen.has(addr.toLowerCase())) continue;
    seen.add(addr.toLowerCase());
    out.push(addr);
  }
  return out;
}

/**
 * The hiring manager's email, so the welcome email copies the manager of the
 * rep's own city. Managers live in two places: `people` rows carrying the
 * "manager" role (config only, no login — how a manager without an app account
 * gets reached) and `shared.profiles` for the ones who do log in. People wins;
 * profiles is the fallback. Null when the name matches neither — the send goes
 * ahead without the manager rather than failing over a config gap.
 */
/**
 * Membership in the company-wide announcements chat, made certain.
 *
 * Idempotent — graph.addChatMember treats Graph's "already a member" as success
 * — so it is safe to call on every path that needs the guarantee rather than
 * trusting an earlier action to have landed.
 */
async function ensureCompanyChatMember(rep: Rep): Promise<string> {
  if (!rep.m365_user_id) throw new Error("rep has no m365_user_id yet");
  const chatId = (await getSetting<string>("company_wide_chat_id")) ?? "";
  if (!chatId) throw new Error("app_settings.company_wide_chat_id is empty");
  await graph.addChatMember(chatId, rep.m365_user_id);
  return chatId;
}

export async function managerEmail(rep: Rep): Promise<string | null> {
  const name = (rep.manager_name ?? "").trim();
  if (!name) return null;
  const { data: people } = await db()
    .schema(ONBOARDING)
    .from("people")
    .select("email")
    .eq("active", true)
    .contains("roles", ["manager"])
    .ilike("full_name", name)
    .limit(1);
  const fromPeople = people?.[0]?.email as string | undefined;
  if (fromPeople) return fromPeople;
  const { data: profiles } = await db()
    .schema(SHARED)
    .from("profiles")
    .select("email")
    .ilike("full_name", name)
    .limit(1);
  return (profiles?.[0]?.email as string | undefined) ?? null;
}

/**
 * Street and city for the M365 contact card.
 *
 * The rep-info form keeps them apart (`q34_homeAddress` / `q40_city`) but the
 * webhook stores them joined in `home_address` ("1647 Bay St SE, Saint
 * Petersburg"). Prefer the raw form fields; fall back to splitting on the last
 * comma for rows typed in by hand.
 */
function homeParts(rep: Rep): { street: string | null; city: string | null } {
  const info = rep.info ?? {};
  const rawStreet = typeof info.q34_homeAddress === "string" ? info.q34_homeAddress : null;
  const rawCity = typeof info.q40_city === "string" ? info.q40_city : null;
  if (rawStreet || rawCity) return { street: rawStreet, city: rawCity };

  const joined = (rep.home_address ?? "").trim();
  if (!joined) return { street: null, city: null };
  const i = joined.lastIndexOf(",");
  if (i === -1) return { street: joined, city: null };
  return { street: joined.slice(0, i).trim() || null, city: joined.slice(i + 1).trim() || null };
}

/** Everything the admin center shows under "Manage contact information". */
export async function contactInfo(rep: Rep): Promise<graph.ContactInfo> {
  const { street, city } = homeParts(rep);
  return {
    jobTitle: (await getSetting<string>("m365_job_title")) ?? "Design Consultant",
    companyName: (await getSetting<string>("m365_company_name")) ?? "Rock N Block",
    officeLocation: rep.territory?.name ?? null,
    streetAddress: street,
    city,
    state: stateFromZip(rep.zip_code),
    postalCode: rep.zip_code,
    country: "United States",
    mobilePhone: rep.phone_e164,
    otherMails: rep.personal_email ? [rep.personal_email] : [],
  };
}

/** "(702) 555-1234" for a 10-digit North American number; the raw value otherwise. */
function phoneDisplay(e164: string | null): string {
  if (!e164) return "";
  const d = e164.replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "");
  return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : e164;
}

/** "702.378.6521" for a 10-digit North American number; the raw value otherwise. */
function phoneDots(e164: string | null): string {
  if (!e164) return "";
  const d = e164.replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "");
  return d.length === 10 ? `${d.slice(0, 3)}.${d.slice(3, 6)}.${d.slice(6)}` : e164;
}

function repVars(rep: Rep): Record<string, string | null> {
  return {
    first_name: rep.first_name,
    last_name: rep.last_name,
    territory: rep.territory?.name ?? null,
    manager_name: rep.manager_name,
    // What ops picks in Gusto. Reps from before the form asked have none;
    // say so rather than render an empty line.
    contractor_type:
      rep.contractor_type === "business"
        ? "Business (EIN)"
        : rep.contractor_type === "individual"
          ? "Individual (1099)"
          : "not answered",
    business_name: rep.business_name,
    // " — Acme Turf LLC" after the type in the ops notice; empty otherwise.
    business_suffix: rep.contractor_type === "business" && rep.business_name ? ` — ${rep.business_name}` : "",
    rnb_email: rep.rnb_email,
    phone: rep.phone_e164,
    phone_display: phoneDisplay(rep.phone_e164),
    // "702.378.6521" — how the business card prints it.
    phone_dots: phoneDots(rep.phone_e164),
    // Where the office receives mail (Settings → Territories); the business-card
    // order names it.
    shipping_address: rep.territory?.shipping_address ?? null,
    // The welcome email prints this. Falls back to the constant for reps
    // provisioned before it was stored, so the email is never blank.
    temp_password: rep.m365_temp_password ?? graph.TEMP_PASSWORD,
    rep_url: `${ENV.appBaseUrl()}/reps?open=${rep.id}`,
  };
}

async function sendTemplatedSms(
  rep: Rep,
  templateKey: string,
  extraVars: Record<string, string> = {},
  toOverride?: string,
): Promise<ActionResult> {
  const to = toOverride ?? rep.phone_e164;
  if (!to) throw new Error(`rep ${rep.id} has no phone number`);
  const { body } = await renderTemplate(templateKey, { ...repVars(rep), ...extraVars });
  const verdict = gate("sms", to);
  if (!verdict.allowed) return { skipped: true, note: `${verdict.reason} — would text ${to}: ${body.slice(0, 120)}…` };
  const from = (await getSetting<string>("dialpad_from_number")) ?? "";
  const dp = await dialpad.sendSms({ from, to, text: body });
  // Full message body + Dialpad response land on the timeline; the outbox row
  // keeps a compact receipt (shown in the drawer's Automations list).
  await logActivity(rep.id, "sms_sent", `Texted ${to} (${templateKey}): "${body}"`, {
    template_key: templateKey,
    to,
    from,
    body,
    dialpad: dp,
  });
  const receipt = `dialpad id ${dp.id ?? "?"}${dp.status ? ` · status ${dp.status}` : ""}`;
  // Every SMS that goes to a rep's own phone also gets copied to the ops number.
  // Only primary sends copy (toOverride sends are themselves copies/redirects),
  // which prevents a copy from copying itself.
  if (!toOverride) await sendSmsCopy(rep, templateKey, body);
  return { done: true, note: `→ ${to} (${templateKey}) · ${receipt}` };
}

/** last-10-digits comparison so +1XXXXXXXXXX and (XXX) XXX-XXXX match. */
function sameNumber(a?: string | null, b?: string | null): boolean {
  const da = (a ?? "").replace(/\D/g, "").slice(-10);
  const db = (b ?? "").replace(/\D/g, "").slice(-10);
  return da.length === 10 && da === db;
}

/**
 * Ops copy of any outbound SMS → app_settings.sms_copy_to (falls back to the
 * legacy gusto_sms_copy_to so this works before the new setting is seeded).
 * BEST-EFFORT: never throws. The primary SMS already sent; throwing here would
 * make the executor retry the whole action and re-text the rep.
 */
async function sendSmsCopy(rep: Rep, templateKey: string, body: string): Promise<void> {
  try {
    const copyTo =
      (await getSetting<string>("sms_copy_to")) ||
      (await getSetting<string>("gusto_sms_copy_to")) ||
      "";
    if (!copyTo) return;
    if (sameNumber(rep.phone_e164, copyTo)) return; // rep is the ops number — don't double-text
    const verdict = gate("sms", copyTo);
    if (!verdict.allowed) {
      await logActivity(rep.id, "sms_copy_skipped", `Ops copy to ${copyTo} skipped: ${verdict.reason}`, {
        to: copyTo,
        template_key: templateKey,
      });
      return;
    }
    const from = (await getSetting<string>("dialpad_from_number")) ?? "";
    const text = `[copy → ${rep.first_name} ${rep.last_name}] ${body}`;
    const dp = await dialpad.sendSms({ from, to: copyTo, text });
    await logActivity(rep.id, "sms_copy_sent", `Copied ${templateKey} SMS to ops ${copyTo}`, {
      to: copyTo,
      from,
      body: text,
      template_key: templateKey,
      dialpad: dp,
    });
  } catch (e) {
    await logActivity(rep.id, "sms_copy_failed", `Ops SMS copy failed: ${(e as Error).message}`).catch(() => {});
  }
}

/** Directory sheet: territory → the header row that opens its block. */
const DIRECTORY_SECTION: Record<string, string> = {
  "Las Vegas": "Las Vegas - Sales & Production",
  "San Diego": "San Diego - Sales & Production",
  "OC/IE": "Orange County/Inland Empire - Sales & Production",
  "Santa Clara": "Santa Clara - Sales & Production",
  Arizona: "Arizona - Sales & Production",
  Utah: "Utah - Sales & Production",
  Colorado: "Colorado - Sales & Production",
  Tampa: "Tampa - Sales & Production",
};

/** Directory sheet: what the "Office" column says for a territory when it differs. */
const DIRECTORY_OFFICE: Record<string, string> = {
  Colorado: "Denver",
  Tampa: "Florida",
};

// ── Handlers ─────────────────────────────────────────────────────────────────

const handlers: Record<string, (repId: number, payload: Record<string, unknown>) => Promise<ActionResult>> = {
  /** Intake: create the pre-filled Jotform rep-info submission, text the edit link. */
  "rep.invite": async (repId) => {
    const rep = await loadRep(repId);
    let submissionId = rep.jotform_info_submission_id;
    const verdict = gate("sms", rep.phone_e164 ?? "");
    if (!verdict.allowed) {
      return { skipped: true, note: `${verdict.reason} — would prefill Jotform + text invite to ${rep.phone_e164}` };
    }
    if (!submissionId) {
      const formId = (await getSetting<string>("jotform_info_form_id")) ?? "";
      // Prefill fields 41/42/43 (phone/first/last) — the exact fields the Make
      // scenario prefilled on the live "Onboarding Basic Information" form.
      //
      // The phone goes in as "41_full", not "41". Field 41 is a control_phone
      // with the single masked input, and it is HIDDEN on the form: the rep
      // never types it, the prefill is the only source. "41" stores a bare
      // string that the hidden widget cannot load when the rep opens the edit
      // link, so every edit from 2026-09-23 on came back with full = "".
      // "41_full" stores {full: "(408) 410-5938"}, the shape the form itself
      // writes, and the hidden field carries it through the edit.
      const created = await jotform.createSubmission(formId, {
        "41_full": jotform.prettyPhone(rep.phone_e164),
        "42": rep.first_name,
        "43": rep.last_name,
      });
      submissionId = created.submissionId;
      await updateRep(repId, { jotform_info_submission_id: submissionId });
    }
    return sendTemplatedSms(rep, "sms.invite", {
      info_form_link: `https://www.jotform.com/edit/${submissionId}`,
    });
  },

  /**
   * One nudge for a rep who never filled the info form. Enqueued by
   * sweepInfoFormReminders() (worker/sweeps.ts) with run_after = invite + 24h,
   * one row per rep ever (dedupe_key info_reminder:*).
   *
   * The status re-check here is the real guard: the row sits pending for a day,
   * so the rep may well have submitted in the meantime — the sweep that created
   * it cannot know that.
   */
  "rep.info_form_reminder": async (repId) => {
    const rep = await loadRep(repId);
    if (rep.status !== "invited") {
      return { skipped: true, note: `rep is ${rep.status} — info form already in, no reminder sent` };
    }
    if (!rep.jotform_info_submission_id) {
      return { skipped: true, note: "no prefilled Jotform submission — nothing to link to" };
    }
    return sendTemplatedSms(rep, "sms.info_form_reminder", {
      info_form_link: `https://www.jotform.com/edit/${rep.jotform_info_submission_id}`,
    });
  },

  /**
   * Gusto contract signed (enqueued by the mailbox watcher, see watchers.ts).
   * Checks the Gusto item, moves the rep to Contract Signed, and texts ops.
   *
   * This is the only thing that ever puts a rep in `contract_signed` — a stage
   * that sat unused on the board because nothing knew when a contract came
   * back. Checking the Gusto item by hand means "contract sent", which is a
   * different and earlier fact.
   *
   * In practice the item is usually already checked — the manager ticks it when
   * they send the contract, days before the rep signs — so the auto-check is a
   * no-op and the stage move plus the text are what carry the news. The check
   * earns its place for the reps whose box nobody ever ticks: it fires the same
   * bundle a manual click would, so the M365 user still gets created.
   */
  "gusto.add_contractor": async (repId) => gustoAddContractor(repId),
  "gusto.lookup_signer": async (_repId, payload) => gustoLookupSigner(payload),

  /** HCP agent: start the add-team-member run on the Mac mini (worker/hcp-agent.ts). */
  "hcp.create_user": async (repId) => hcpCreateUser(repId),

  /** HCP agent saved the user → tick "Housecall Pro user created" (fires hcp.verify_employee). */
  "hcp.check_user": async (repId) => {
    const rep = await loadRep(repId);
    const st = (rep as unknown as { hcp_agent_status?: string }).hcp_agent_status;
    if (st !== "checking") return { skipped: true, note: `hcp_agent_status=${st} (not checking)` };
    const result = await completeChecklistItem(repId, "hcp_user");
    await updateRep(repId, { hcp_agent_status: "done", hcp_agent_at: new Date().toISOString() });
    await logActivity(repId, "hcp_user_checked",
      `HCP agent: ticked "Housecall Pro user created"${result.alreadyDone ? " (was already done)" : ` — ${result.enqueued} action(s) queued`}`);
    return { done: true, note: result.alreadyDone ? "already done" : `${result.enqueued} queued` };
  },

  /** M365 agent: start the license run on the Mac mini (worker/m365-agent.ts). */
  "m365.assign_license": async (repId) => m365AssignLicense(repId),

  /**
   * M365 agent saved the license → tick "Microsoft license assigned" exactly as a
   * manager click would (license_done bundle: Teams DM, Phone Room, territory
   * chats, app SMS, Team channels autocomplete; card → Provisioning). Then queue
   * the automatic welcome when m365_agent_auto_welcome is on.
   */
  "m365.check_license": async (repId) => {
    const rep = await loadRep(repId);
    const st = (rep as unknown as { m365_agent_status?: string }).m365_agent_status;
    if (st !== "checking") return { skipped: true, note: `m365_agent_status=${st} (not checking)` };
    const result = await completeChecklistItem(repId, "m365_license");
    const autoWelcome = (await getSetting<boolean>("m365_agent_auto_welcome", false)) === true;
    await updateRep(repId, {
      m365_agent_status: autoWelcome ? "license_checked" : "done",
      m365_agent_at: new Date().toISOString(),
    });
    if (autoWelcome) {
      const { error } = await db().schema(ONBOARDING).from("outbox").upsert(
        { action_type: "m365.auto_welcome", rep_id: repId, payload: {}, dedupe_key: `m365.auto_welcome:${repId}`,
          run_after: new Date(Date.now() + 6 * 60_000).toISOString() },
        { onConflict: "dedupe_key", ignoreDuplicates: true },
      );
      if (error) throw new Error(`outbox: ${error.message}`);
    }
    await logActivity(repId, "m365_license_checked",
      `M365 agent: ticked "Microsoft license assigned"${result.alreadyDone ? " (was already done)" : ` — ${result.enqueued} action(s) queued`}${autoWelcome ? "; welcome queued after Teams setup" : ""}`);
    return { done: true, note: result.alreadyDone ? "already done" : `${result.enqueued} queued` };
  },

  /**
   * Automatic welcome (m365_agent_auto_welcome): once the license bundle has
   * finished — every license_done row done and Team channels ticked — tick
   * "Welcome message sent" (welcome_done bundle: company chat, company-wide
   * announcement, welcome email, directory; card → Active). email.welcome waits
   * for the mailbox on its own. A failed Teams step stops here and alerts.
   */
  "m365.auto_welcome": async (repId) => {
    if ((await getSetting<boolean>("m365_agent_auto_welcome", false)) !== true) {
      return { skipped: true, note: "m365_agent_auto_welcome is off" };
    }
    const rep = await loadRep(repId);
    const { data: rows, error } = await db().schema(ONBOARDING).from("outbox")
      .select("action_type, state").like("dedupe_key", `license_done:%:${repId}`);
    if (error) throw new Error(`outbox: ${error.message}`);
    const failed = (rows ?? []).filter((r) => r.state === "failed").map((r) => r.action_type);
    if (failed.length) {
      await updateRep(repId, { m365_agent_status: "stopped", m365_agent_note: `welcome held: Teams setup failed (${failed.join(", ")})` });
      await alert("M365 agent: welcome held", `${rep.first_name} ${rep.last_name}: Teams setup failed (${failed.join(", ")}). Fix it, then tick "Welcome message sent" by hand.`);
      return { skipped: true, note: `license bundle failed: ${failed.join(", ")}` };
    }
    const open = (rows ?? []).filter((r) => r.state !== "done" && r.state !== "skipped");
    if (!rows?.length || open.length) {
      throw new Error(`WAIT: Teams setup still running (${open.map((r) => r.action_type).join(", ") || "no license rows yet"})`);
    }
    const { data: tc } = await db().schema(ONBOARDING).from("checklist_items")
      .select("status").eq("rep_id", repId).eq("template_key", "team_channel").maybeSingle();
    if (tc && tc.status !== "done") throw new Error("WAIT: Team channels not ticked yet");
    const result = await completeChecklistItem(repId, "welcome_message");
    await updateRep(repId, { m365_agent_status: "done", m365_agent_at: new Date().toISOString() });
    await logActivity(repId, "m365_welcome_checked",
      `M365 agent: ticked "Welcome message sent"${result.alreadyDone ? " (was already done)" : ` — ${result.enqueued} action(s) queued`}`);
    return { done: true, note: result.alreadyDone ? "already done" : `${result.enqueued} queued` };
  },

  "rep.gusto_signed": async (repId, payload) => {
    const rep = await loadRep(repId);
    const result = await completeChecklistItem(repId, "gusto");
    // After the item, so the checklist's own contract_sent move never overrides
    // the later, truer one. Forward-only: a rep already provisioning stays put.
    const signedMove = await advanceStatus(repId, "contract_signed");
    const checkPart = result.alreadyDone
      ? "Gusto checklist item was already checked."
      : `Gusto checklist item auto-checked${result.enqueued ? ` — ${result.enqueued} action(s) queued` : ""}.`;
    const stagePart = signedMove
      ? " Moved to Contract Signed."
      : ` Stage unchanged (already ${rep.status}).`;
    const checklistNote = `${checkPart}${stagePart}`;
    await logActivity(repId, "gusto_contract_signed", `Contract signed in Gusto — ${checklistNote}`, {
      ...payload,
      enqueued: result.enqueued,
      moved_to: signedMove ?? result.movedTo,
    });

    const copyTo =
      (await getSetting<string>("sms_copy_to")) || (await getSetting<string>("gusto_sms_copy_to")) || "";
    if (!copyTo) return { done: true, note: `${checklistNote} No ops number configured — no text sent.` };
    const { body } = await renderTemplate("sms.gusto_signed_ops", {
      ...repVars(rep),
      checklist_note: checklistNote,
    });
    const verdict = gate("sms", copyTo);
    if (!verdict.allowed) return { skipped: true, note: `${verdict.reason} — would text ops ${copyTo}: ${body}` };
    const from = (await getSetting<string>("dialpad_from_number")) ?? "";
    const dp = await dialpad.sendSms({ from, to: copyTo, text: body });
    await logActivity(repId, "sms_sent", `Texted ops ${copyTo} (sms.gusto_signed_ops): "${body}"`, {
      template_key: "sms.gusto_signed_ops",
      to: copyTo,
      from,
      body,
      dialpad: dp,
    });
    return { done: true, note: `${checklistNote} → ops ${copyTo} · dialpad id ${dp.id ?? "?"}` };
  },

  /**
   * Mirror the native /intake submission into the manager form
   * (261604930668664) so it remains the registration record. The edge function
   * recognizes mirrored submissions via the form_submissions row written here
   * and skips re-ingesting them.
   */
  "jotform.mirror_intake": async (repId) => {
    const rep = await loadRep(repId);
    const { data: existing } = await db()
      .schema(ONBOARDING)
      .from("form_submissions")
      .select("id")
      .eq("rep_id", repId)
      .eq("source", "native_mirror")
      .maybeSingle();
    if (existing) return { done: true, note: "already mirrored" };

    const formId = (await getSetting<string>("jotform_manager_form_id")) ?? "";
    if (!formId) throw new Error("app_settings.jotform_manager_form_id is empty");
    const fields: Record<string, string> = {
      "3_first": rep.first_name,
      "3_last": rep.last_name,
      "8": rep.territory?.name ?? "",
      "31": rep.manager_name ?? "",
      // "_full" for the same reason as the rep-info prefill (see rep.invite).
      "32_full": jotform.prettyPhone(rep.phone_e164),
      "34": rep.personal_email ?? "",
      "35": "Design Consultant",
    };
    const start = (rep as unknown as { expected_start?: string | null }).expected_start;
    if (start) {
      const [y, m, d] = start.split("-");
      fields["36_month"] = String(Number(m));
      fields["36_day"] = String(Number(d));
      fields["36_year"] = y;
    }
    const { submissionId } = await jotform.createSubmission(formId, fields);
    const { error } = await db().schema(ONBOARDING).from("form_submissions").insert({
      source: "native_mirror",
      form_id: formId,
      submission_id: submissionId,
      rep_id: repId,
      payload: fields,
    });
    if (error) throw new Error(`mirror record: ${error.message}`);
    await logActivity(repId, "intake_mirrored", `Registration mirrored to Jotform (${submissionId})`);
    return { done: true, note: submissionId };
  },

  /**
   * Generic templated SMS (payload.template_key). Optional recipient override:
   * payload.to (explicit number) or payload.to_setting (app_settings key whose
   * value is the number — empty setting = quietly skip).
   */
  "sms.send": async (repId, payload) => {
    const rep = await loadRep(repId);
    let toOverride: string | undefined;
    if (payload.to) toOverride = String(payload.to);
    else if (payload.to_setting) {
      const v = (await getSetting<string>(String(payload.to_setting))) ?? "";
      if (!v) return { done: true, note: `copy skipped — app_settings.${payload.to_setting} is empty` };
      toOverride = v;
    }
    return sendTemplatedSms(rep, String(payload.template_key), {}, toOverride);
  },

  /** Teams notification into the notify chat when a rep submits their info form. */
  "teams.notify_info_submitted": async (repId) => {
    const rep = await loadRep(repId);
    const chatId = (await getSetting<string>("notify_chat_id")) ?? "";
    if (!chatId) throw new Error("app_settings.notify_chat_id is empty");
    const { body } = await renderTemplate("teams.notify_info_submitted", repVars(rep));
    const verdict = gate("teams");
    if (!verdict.allowed) return { skipped: true, note: `${verdict.reason} — would post info-submitted notice` };
    await graph.sendChatMessage(chatId, body);
    return { done: true };
  },

  /**
   * Automated 1:1 notice that a new rep started onboarding, from the admin
   * account to onboarding_start_notice_to_upn. Queued by
   * sweepOnboardingStartNotices() (worker/sweeps.ts), once per rep.
   */
  "teams.notify_onboarding_start": async (repId) => {
    const rep = await loadRep(repId);
    if (noticeSince(await getSetting("onboarding_start_notice_since")) === null) return { skipped: true, note: "onboarding_start_notice_since is empty (notice off)" };
    return sendOnboardingNotice(rep, "teams.notify_onboarding_start", "onboarding_start_notice_sent", "new rep started onboarding");
  },

  /**
   * Second automated notice: the rep finished onboarding and the brand culture
   * invite went out. Queued by teams.brand_culture_invite, once per rep.
   */
  "teams.notify_onboarding_done": async (repId) => {
    const rep = await loadRep(repId);
    if ((await getSetting("onboarding_done_notice_mode")) !== "on") return { skipped: true, note: "onboarding_done_notice_mode is not on" };
    return sendOnboardingNotice(rep, "teams.notify_onboarding_done", "onboarding_done_notice_sent", "rep finished onboarding");
  },

  /**
   * RNB Academy user (docs/academy-roster-api.md), fired by ticking "Welcome
   * message sent". Login = the rep's Microsoft email, password = the same
   * temporary password as Microsoft (decided 2026-11-20). On success it queues
   * the separate Academy email (email.academy_welcome, decided 2026-11-23: the
   * welcome email itself stays as it was). No ACADEMY_ROSTER_TOKEN = step off:
   * skipped with an alert and no Academy email. API errors throw, so the
   * executor retries and then fails the row with an alert.
   */
  "academy.create_user": async (repId) => {
    const rep = await loadRep(repId);
    if (!rep.rnb_email) throw new Error("rep has no rnb_email yet (create the Microsoft user first)");
    // Idempotent: a retry after a success must not create a second Academy user.
    const { data: done } = await db().schema(SHARED).from("entity_activity")
      .select("action").eq("entity_type", "rep").eq("entity_id", String(repId)).eq("action", "academy_user_created").limit(1);
    if (done?.length) return { done: true, note: "Academy user already created" };
    if (!ENV.academyRosterToken()) {
      await alert("Academy user not created", `${rep.first_name} ${rep.last_name}: ACADEMY_ROSTER_TOKEN is not set in .env.local on the Mac mini. No Academy user and no Academy email; the welcome email is not affected.`);
      return { skipped: true, note: "ACADEMY_ROSTER_TOKEN not set — Academy step off" };
    }
    const verdict = gate("provision");
    if (!verdict.allowed) return { skipped: true, note: `${verdict.reason} — would create Academy user ${rep.rnb_email}` };
    const r = await academyRoster.createRosterUser({
      email: rep.rnb_email,
      password: rep.m365_temp_password ?? graph.TEMP_PASSWORD,
      role: "trainee",
      company: "rnb",
      track: "sales-design-consultant",
      manager: null,
    });
    await logActivity(repId, "academy_user_created", `RNB Academy user created for ${r.email ?? rep.rnb_email}${r.created === false ? " (already existed)" : ""}`, {
      academy_user_id: r.user_id,
      academy_roster_id: r.id,
      created: r.created,
    });
    await queueAcademyWelcome(repId);
    return { done: true, note: `Academy user ${r.user_id} · Academy email queued` };
  },

  /**
   * The separate "Welcome to Rock N Block Academy" email (worker/templates/
   * academy_welcome_email.html), queued only by a successful academy.create_user.
   * Same recipients and mailbox wait as email.welcome.
   */
  "email.academy_welcome": async (repId) => {
    const rep = await loadRep(repId);
    if (!rep.rnb_email) throw new Error("rep has no rnb_email yet");
    const { data: created } = await db().schema(SHARED).from("entity_activity")
      .select("action").eq("entity_type", "rep").eq("entity_id", String(repId)).eq("action", "academy_user_created").limit(1);
    if (!created?.length) return { skipped: true, note: "no Academy user for this rep — Academy email not sent" };
    const sender = (await getSetting<string>("welcome_email_sender")) ?? "";
    if (!sender) throw new Error("app_settings.welcome_email_sender is empty — set it in Settings (SETUP.md §2)");
    const verdict = gate("email", rep.rnb_email);
    if (!verdict.allowed) return { skipped: true, note: `${verdict.reason} — would send the Academy email to ${rep.rnb_email}` };
    if (rep.m365_user_id) {
      const readiness = await graph.mailboxReadiness(rep.m365_user_id);
      if (!readiness.ready) throw new Error(`WAIT: mailbox ${rep.rnb_email} not ready — ${readiness.detail}`);
    }
    const manager = await managerEmail(rep);
    const cc = dedupeEmails([rep.personal_email, ...((await getSetting<string[]>("welcome_email_cc")) ?? []), manager]);
    await graph.sendMail({
      fromUpn: sender,
      to: [rep.rnb_email],
      cc,
      subject: ACADEMY_EMAIL_SUBJECT,
      html: renderFileTemplate("academy_welcome_email.html", repVars(rep)),
    });
    await logActivity(repId, "academy_email_sent", `Academy email → ${rep.rnb_email} (cc ${cc.length}: ${cc.join(", ")})`);
    return { done: true };
  },

  /** Gusto checked → create the Microsoft user (replaces Make's addAMember w/ static password). */
  "m365.create_user": async (repId) => {
    const rep = await loadRep(repId);
    if (rep.m365_user_id) return { done: true, note: "user already created" };
    const verdict = gate("provision");
    if (!verdict.allowed) return { skipped: true, note: `${verdict.reason} — would create M365 user for ${rep.first_name} ${rep.last_name}` };
    const domain = (await getSetting<string>("rnb_email_domain")) ?? "rocknblocklandscape.com";
    const { userId, upn, tempPassword } = await graph.createUser({
      firstName: rep.first_name,
      lastName: rep.last_name,
      domain,
      contact: await contactInfo(rep),
    });
    // Deliberately does NOT touch status: the Gusto check that fired this puts
    // the rep in `contract_sent` (STATUS_ON_COMPLETE in lib/onboarding/
    // automations.ts). Creating the mailbox early is an implementation detail —
    // it should not jump the card to Provisioning while the contract is still
    // out for signature.
    await updateRep(repId, {
      m365_user_id: userId,
      rnb_email: upn,
      m365_temp_password: tempPassword,
    });
    await logActivity(repId, "m365_user_created", `Created Microsoft user ${upn}`);
    return { done: true, note: upn };
  },

  /** License checked → 1:1 chat with the admin + welcome DM. */
  "teams.create_dm": async (repId) => {
    const rep = await loadRep(repId);
    if (!rep.m365_user_id) throw new Error("rep has no m365_user_id yet (create user first)");
    const verdict = gate("teams");
    if (!verdict.allowed) return { skipped: true, note: `${verdict.reason} — would create 1:1 chat + DM` };
    const adminUpn = (await getSetting<string>("admin_upn")) ?? "";
    let chatId = rep.teams_chat_id;
    if (!chatId) {
      chatId = await graph.createOneOnOneChat(adminUpn, rep.m365_user_id);
      await updateRep(repId, { teams_chat_id: chatId });
    }
    const { body } = await renderTemplate("teams.dm_welcome", repVars(rep));
    await graph.sendChatMessage(chatId, body);
    await logActivity(repId, "teams_dm_sent", "Created 1:1 Teams chat and sent welcome DM");
    // The Sales Training notebook goes in as its own message and gets pinned
    // (told 2026-10-19), so it stays at the top of the chat instead of
    // scrolling away inside the welcome text. Empty setting = nothing to pin.
    const notebookUrl = ((await getSetting<string>("sales_training_notebook_url")) ?? "").trim();
    if (notebookUrl) {
      const { id: messageId } = await graph.sendChatMessage(
        chatId,
        `📘 <b>Sales Training notebook</b> — our process, the tools we use, objection handling and more. <a href="${notebookUrl}">Open the notebook</a>`,
      );
      await graph.pinChatMessage(chatId, messageId);
      await logActivity(repId, "teams_dm_pinned", "Pinned the Sales Training notebook link in the 1:1 chat");
      return { done: true, note: "welcome DM + pinned Sales Training link" };
    }
    return { done: true };
  },

  /**
   * 1:1 message asking the rep for the 30-minute brand culture meeting, sent
   * from that person's own account (lib/brandCultureSender.ts), in their own chat
   * with the rep. Same message for every city. Off / test / on:
   * app_settings.brand_culture_invite_mode.
   */
  "teams.brand_culture_invite": async (repId) => {
    const rep = await loadRep(repId);
    const blocked = inviteBlockedReason(await getSetting("brand_culture_invite_mode"), rep.is_test);
    if (blocked) return { skipped: true, note: blocked };
    if (!rep.m365_user_id) throw new Error("rep has no m365_user_id yet");
    // Idempotent: a retry after the message went out must not send it twice.
    const { data: sent, error } = await db().schema(SHARED).from("entity_activity")
      .select("action").eq("entity_type", "rep").eq("entity_id", String(repId)).eq("action", "brand_culture_invite_sent").limit(1);
    if (error) throw new Error(`activity read: ${error.message}`);
    if (sent?.length) {
      await queueDoneNotice(rep);
      return { done: true, note: "brand culture invite already sent" };
    }
    const upn = ((await getSetting<string>(SENDER_UPN_SETTING)) ?? "").trim();
    const name = ((await getSetting<string>("brand_culture_sender_name")) ?? "").trim();
    if (!upn || !name) throw new Error("PERMANENT: brand_culture_sender_upn or brand_culture_sender_name is empty (Onboarding Setup → App Settings)");
    const { body } = await renderTemplate("teams.brand_culture_invite", { ...repVars(rep), sender_name: name });
    const verdict = gate("teams");
    if (!verdict.allowed) return { skipped: true, note: `${verdict.reason} — would send the brand culture invite` };
    // Token first: without a working sign-in, don't leave an empty chat behind.
    const token = await graph.getBrandCultureSenderToken(upn);
    const chatId = await graph.createOneOnOneChat(upn, rep.m365_user_id);
    await graph.sendChatMessage(chatId, body, token);
    await logActivity(repId, "brand_culture_invite_sent", `Brand culture meeting invite sent in Teams from ${name}`, { chat_id: chatId });
    await queueDoneNotice(rep);
    return { done: true, note: `sent from ${name}` };
  },

  /** Phone Room group chat: static roster + territory-conditional people + admin + rep. */
  "teams.create_phone_room": async (repId) => {
    const rep = await loadRep(repId);
    if (!rep.m365_user_id) throw new Error("rep has no m365_user_id yet");
    if (rep.phone_room_chat_id) return { done: true, note: "phone room already exists" };
    const verdict = gate("teams");
    if (!verdict.allowed) return { skipped: true, note: `${verdict.reason} — would create Phone Room chat` };

    const { data: people } = await db()
      .schema(ONBOARDING)
      .from("people")
      .select("azure_user_id, territories")
      .eq("active", true)
      .contains("roles", ["phone_room_roster"]);
    const territory = rep.territory?.name ?? "";
    const rosterIds = (people ?? [])
      .filter((p) => p.azure_user_id)
      .filter((p) => !p.territories?.length || p.territories.includes(territory))
      .map((p) => p.azure_user_id as string);

    const adminUpn = (await getSetting<string>("admin_upn")) ?? "";
    const topic = `${rep.first_name} ${rep.last_name} - ${territory} - Phone Room`;
    const chatId = await graph.createGroupChat(topic, [adminUpn, rep.m365_user_id, ...rosterIds]);
    await updateRep(repId, { phone_room_chat_id: chatId });
    const { body } = await renderTemplate("teams.phone_room_welcome", repVars(rep));
    await graph.sendChatMessage(chatId, body);
    await logActivity(repId, "phone_room_created", `Created Phone Room (${rosterIds.length + 2} members)`);
    return { done: true };
  },

  /** Add the rep to their territory's post-sales chats. */
  "teams.add_territory_chats": async (repId) => {
    const rep = await loadRep(repId);
    if (!rep.m365_user_id) throw new Error("rep has no m365_user_id yet");
    const chatIds = rep.territory?.post_sales_chat_ids ?? [];
    if (!chatIds.length) return { done: true, note: "territory has no post-sales chats configured" };
    const verdict = gate("teams");
    if (!verdict.allowed) return { skipped: true, note: `${verdict.reason} — would add rep to ${chatIds.length} chats` };
    for (const chatId of chatIds) {
      await graph.addChatMember(chatId, rep.m365_user_id);
    }
    await logActivity(repId, "territory_chats_joined", `Added to ${chatIds.length} territory chat(s)`);
    return { done: true };
  },

  /** Keep public.employee_teams_chats fed — the Make "Dialpad" scenario reads it. */
  "compat.employee_teams_chats": async (repId) => {
    const rep = await loadRep(repId);
    if (!rep.teams_chat_id || !rep.phone_room_chat_id) {
      throw new Error("chat ids not ready yet (retry)");
    }
    const { data: existing } = await db()
      .from("employee_teams_chats")
      .select("id")
      .eq("chat_id", rep.teams_chat_id)
      .maybeSingle();
    if (existing) return { done: true, note: "compat row already present" };
    const { error } = await db().from("employee_teams_chats").insert({
      assigned_employee_first_name: rep.first_name,
      assigned_employee_last_name: rep.last_name,
      assigned_employee_email: rep.rnb_email,
      location: rep.territory?.name ?? null,
      chat_id: rep.teams_chat_id,
      phone_room_chat_id: rep.phone_room_chat_id,
    });
    if (error) throw new Error(`compat insert: ${error.message}`);
    return { done: true };
  },

  /** Add the rep to the company-wide announcements chat.
   *  Must land before teams.company_announcement: the announcement is posted in
   *  that chat, so a rep who is not a member yet never sees their own welcome. */
  "teams.join_company_chat": async (repId) => {
    const rep = await loadRep(repId);
    const verdict = gate("teams");
    if (!verdict.allowed) {
      return { skipped: true, note: `${verdict.reason} — would add rep to the company-wide chat` };
    }
    await ensureCompanyChatMember(rep);
    await logActivity(repId, "company_chat_joined", "Added to the company-wide announcements chat");
    return { done: true };
  },

  /** Company-wide welcome announcement. */
  "teams.company_announcement": async (repId) => {
    const rep = await loadRep(repId);
    const verdict = gate("teams");
    if (!verdict.allowed) return { skipped: true, note: `${verdict.reason} — would post company-wide welcome` };
    // Never announce into a room the rep is not in. teams.join_company_chat has
    // normally done this already; repeating it here costs one idempotent call and
    // makes the guarantee independent of that action having succeeded first.
    const chatId = await ensureCompanyChatMember(rep);
    const { body } = await renderTemplate("teams.company_announcement", repVars(rep));
    await graph.sendChatMessage(chatId, body);
    await logActivity(repId, "company_announcement", "Posted company-wide welcome");
    return { done: true };
  },

  /** Welcome email (configurable sender — never info.colorado). */
  "email.welcome": async (repId) => {
    const rep = await loadRep(repId);
    if (!rep.rnb_email) throw new Error("rep has no rnb_email yet");
    const sender = (await getSetting<string>("welcome_email_sender")) ?? "";
    if (!sender) throw new Error("app_settings.welcome_email_sender is empty — set it in Settings (SETUP.md §2)");
    const verdict = gate("email", rep.rnb_email);
    if (!verdict.allowed) return { skipped: true, note: `${verdict.reason} — would email ${rep.rnb_email}` };
    // Exchange only accepts mail for this address once the user is licensed AND
    // the mailbox is provisioned. Before that, sendMail still "succeeds" and the
    // message bounces to the sender's inbox where nobody sees it (Fred Holly,
    // 2026-09-25). So ask first, and wait rather than send: a `WAIT: ` error
    // makes the executor retry every 10 minutes for up to 6 hours (index.ts)
    // instead of the short generic backoff. Reps created before the worker
    // stored m365_user_id keep the old behaviour.
    if (rep.m365_user_id) {
      const readiness = await graph.mailboxReadiness(rep.m365_user_id);
      if (!readiness.ready) {
        throw new Error(`WAIT: mailbox ${rep.rnb_email} not ready — ${readiness.detail}`);
      }
    }
    // Standing list (Robert, Jose, Albert, Fatima, Diego) + the rep's own city
    // manager, all in cc next to the rep's personal address — the list is
    // visible to the rep by design as of 20260902150000.
    const manager = await managerEmail(rep);
    const cc = dedupeEmails([
      rep.personal_email,
      ...((await getSetting<string[]>("welcome_email_cc")) ?? []),
      manager,
    ]);
    // The closing block tells the rep to write here, not to the sender — kept in
    // settings so the contact can change without editing the template.
    const supportEmail =
      (await getSetting<string>("support_contact_email")) ?? "rmusallam@rocknblocklandscape.com";
    const { subject, body } = await renderTemplate("email.welcome", {
      ...repVars(rep),
      support_email: supportEmail,
    });
    await graph.sendMail({
      fromUpn: sender,
      to: [rep.rnb_email],
      cc,
      subject,
      html: body,
    });
    const managerNote = manager
      ? `manager ${manager}`
      : `manager ${rep.manager_name ?? "—"} has no email on file`;
    await logActivity(
      repId,
      "welcome_email_sent",
      `Welcome email → ${rep.rnb_email} (cc ${cc.length}: ${cc.join(", ")}; ${managerNote})`,
    );
    return { done: true };
  },

  /** Teams/WhatsApp download SMS, variant by phone OS. */
  /**
   * Dialpad delivery status of an onboarding SMS, queued by the dialpad-sms-events edge
   * function. Posts one English line to the RNB Slack (Robert, 2026-12-11): channel
   * RNB_SMS_STATUS_CHANNEL (default C0CEZAM9GV6) as the RNB bot (RNB_SLACK_BOT_TOKEN in
   * .env.local). ✅ delivered, 🔴 failed/undelivered. Last 4 digits only.
   * A failed post throws so the outbox retries it.
   */
  "monitor.sms_status": async (repId, payload) => {
    const rep = await loadRep(repId);
    const status = String(payload.status ?? "");
    const ok = status === "delivered";
    const what = String(payload.template_key ?? "SMS");
    const who = `${rep.first_name} ${rep.last_name} (${rep.territory?.name ?? "—"})`;
    let body: string | null = null;
    let description: string | null = null;
    try {
      body = (await renderTemplate(what, repVars(rep))).body;
      description = ((await getTemplate(what)) as { description?: string | null } | null)?.description ?? null;
    } catch { /* unknown template: the notice still posts, without a preview */ }
    const text = smsStatusText({ status, result: payload.result, who, last4: String(payload.to_last4 ?? ""), key: what, description, body });
    const token = process.env.RNB_SLACK_BOT_TOKEN ?? "";
    if (!token) throw new Error("RNB_SLACK_BOT_TOKEN is not set in .env.local");
    const channel = process.env.RNB_SMS_STATUS_CHANNEL || "C0CEZAM9GV6";
    const r = await fetch("https://slack.com/api/chat.postMessage", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ channel, text }),
    });
    const j = (await r.json().catch(() => ({}))) as { ok?: boolean; error?: string; ts?: string };
    if (!j.ok) throw new Error(`RNB Slack ${channel}: ${j.error ?? r.status}`);
    return { done: true, note: `RNB Slack ${channel} · ts ${j.ts}` };
  },

  "sms.app_download": async (repId) => {
    const rep = await loadRep(repId);
    const key = (rep.phone_os ?? "").toLowerCase().includes("android")
      ? "sms.app_download_android"
      : "sms.app_download_ios";
    return sendTemplatedSms(rep, key);
  },

  /** HCP checked → create the employee in the territory's HCP company. */
  /**
   * HCP checked → VERIFY the employee exists in the territory's HCP company and
   * record its id. (The public HCP API cannot create employees — POST /employees
   * 404s, confirmed 2026-08-07. Creation stays manual in the HCP UI; a browser
   * agent can take it over later.)
   */
  "hcp.verify_employee": async (repId) => {
    const rep = await loadRep(repId);
    if (rep.hcp_employee_id) return { done: true, note: "HCP employee already verified" };
    const found = await hcp.findEmployee({
      apiKeyEnv: rep.territory?.hcp_api_key_env,
      territoryName: rep.territory?.name,
      email: rep.rnb_email,
      firstName: rep.first_name,
      lastName: rep.last_name,
    });
    if (!found) {
      throw new Error(
        `No employee matching ${rep.rnb_email ?? `${rep.first_name} ${rep.last_name}`} in the ${rep.territory?.name ?? "?"} HCP — create them in the HCP UI first, then Retry`,
      );
    }
    await updateRep(repId, { hcp_employee_id: found.id });
    await logActivity(
      repId,
      "hcp_user_verified",
      `Verified HCP employee ${found.id} (matched by ${found.matchedBy}${found.email ? `, ${found.email}` : ""})`,
    );
    return { done: true, note: `HCP ${found.id} · matched by ${found.matchedBy}` };
  },

  /**
   * Business-card order to the configured contact, naming the office the cards
   * ship to. Missing configuration is PERMANENT: retrying every few minutes
   * cannot fill in an address — a person does, in Settings, then presses Retry.
   */
  "email.business_cards": async (repId) => {
    const rep = await loadRep(repId);
    const contact = (await getSetting<string>("business_card_contact_email")) ?? "";
    if (!contact) throw new Error("PERMANENT: app_settings.business_card_contact_email is empty — set it in Settings");
    const sender = (await getSetting<string>("business_card_sender_email")) ?? "";
    if (!sender) throw new Error("PERMANENT: app_settings.business_card_sender_email is empty — set it in Settings");
    if (!rep.territory) throw new Error("PERMANENT: the rep has no territory — pick one in the rep drawer");
    if (!rep.territory.shipping_address) {
      throw new Error(`PERMANENT: territory ${rep.territory.name} has no shipping address — set it in Settings → Territories, then Retry`);
    }
    // The card prints the RNB address; it only exists once the Microsoft user does.
    if (!rep.rnb_email) throw new Error("PERMANENT: the rep has no RNB email yet — assign the Microsoft licence first, then Retry");
    const verdict = gate("email", contact);
    if (!verdict.allowed) return { skipped: true, note: `${verdict.reason} — would email ${contact}` };
    const { subject, body } = await renderTemplate("email.business_cards", repVars(rep));
    // Ops keeps a blind copy of every order (business_card_bcc, a JSON array).
    const bcc = ((await getSetting<string[]>("business_card_bcc")) ?? []).filter(Boolean);
    await graph.sendMail({ fromUpn: sender, to: [contact], bcc, subject, html: body.replace(/\n/g, "<br>") });
    await logActivity(repId, "business_cards_requested", `Business-card request → ${contact}${bcc.length ? ` (bcc ${bcc.join(", ")})` : ""}`);
    return { done: true };
  },

  /**
   * Company directory (the "Rock N Block Company Directory.xlsx" workbook on
   * SharePoint, site SRC): once the rep is welcomed, add them as the last row
   * of their office's "<City> - Sales & Production" block. The workbook ids
   * live in app_settings so a moved or re-created file is a settings change.
   *
   * The sheet is hand-kept: sections are contiguous blocks under a header row
   * in column A, columns are Job Title / Name / Phone / Office / Email /
   * Birthday, phones are plain 10-digit numbers and birthdays are real dates
   * shown as d-mmm. We match that, insert a row at the end of the block
   * (shifting the next header down) and never touch anything else. Idempotent
   * on the RNB email in column E.
   */
  "directory.add_rep": async (repId) => {
    const rep = await loadRep(repId);
    if (!rep.rnb_email) throw new Error("rep has no rnb_email yet");
    const driveId = (await getSetting<string>("company_directory_drive_id")) ?? "";
    const itemId = (await getSetting<string>("company_directory_item_id")) ?? "";
    const worksheetId = (await getSetting<string>("company_directory_worksheet_id")) ?? "";
    if (!driveId || !itemId || !worksheetId) {
      throw new Error("PERMANENT: company_directory_* settings are empty — set drive, item and worksheet ids in Settings");
    }
    const territory = rep.territory?.name ?? "";
    const section = DIRECTORY_SECTION[territory];
    if (!section) throw new Error(`PERMANENT: no directory section mapped for territory "${territory || "—"}"`);
    const verdict = gate("provision");
    if (!verdict.allowed) return { skipped: true, note: `${verdict.reason} — would add ${rep.first_name} ${rep.last_name} under "${section}"` };

    const range = await graph.excelUsedRange(driveId, itemId, worksheetId);
    const email = rep.rnb_email.toLowerCase();
    const listedAt = range.values.findIndex((row) => String(row[4] ?? "").trim().toLowerCase() === email);
    if (listedAt >= 0) return { done: true, note: `already listed (row ${range.startRow + listedAt})` };

    const isHeader = (row: unknown[]) => /Sales & Production|Division$/.test(String(row[0] ?? ""));
    const headerIdx = range.values.findIndex((row) => String(row[0] ?? "").trim() === section);
    if (headerIdx < 0) throw new Error(`PERMANENT: section "${section}" not found in the directory sheet`);
    let nextIdx = range.values.findIndex((row, i) => i > headerIdx && isHeader(row));
    if (nextIdx < 0) nextIdx = range.values.length;
    const rowNo = range.startRow + nextIdx; // becomes the last row of the block

    const digits = (rep.phone_e164 ?? "").replace(/\D/g, "").slice(-10);
    const phone: number | string = digits.length === 10 ? Number(digits) : (rep.phone_e164 ?? "");
    // Excel serial date (days since 1899-12-30), so the cell is a real date like its neighbours.
    const toSerial = (ymd: string) => Math.round((Date.parse(ymd + "T00:00:00Z") - Date.UTC(1899, 11, 30)) / 86_400_000);
    const dobSerial = rep.dob ? toSerial(rep.dob) : "";
    // Column G "Start Date" (added 2026-10-27): the start date the manager put on
    // the intake form. Blank when the intake had none; ops fills it by hand.
    const startSerial = rep.expected_start ? toSerial(rep.expected_start) : "";
    const values = [[
      "Design Consultant",
      `${rep.first_name} ${rep.last_name}`.trim(),
      phone,
      DIRECTORY_OFFICE[territory] ?? territory,
      rep.rnb_email,
      dobSerial,
      startSerial,
    ]];
    await graph.excelInsertRows(driveId, itemId, worksheetId, `A${rowNo}:H${rowNo}`);
    await graph.excelWriteRange(driveId, itemId, worksheetId, `A${rowNo}:G${rowNo}`, values, [
      ["General", "General", "General", "General", "General", "d-mmm", "m/d/yyyy"],
    ]);
    await logActivity(repId, "directory_added", `Added to the company directory under "${section}" (row ${rowNo})`);
    return { done: true, note: `row ${rowNo} under "${section}"` };
  },

  /** System-completes checklist items (welcome_message/team_channel/training). */
  "checklist.autocomplete": async (repId, payload) => {
    const keys = (payload.keys as string[]) ?? [];
    const { error } = await db()
      .schema(ONBOARDING)
      .from("checklist_items")
      .update({ status: "done", completed_at: new Date().toISOString() })
      .eq("rep_id", repId)
      .in("template_key", keys)
      .eq("status", "pending");
    if (error) throw new Error(`autocomplete: ${error.message}`);
    await logActivity(repId, "checklist_autocompleted", `Auto-completed: ${keys.join(", ")}`);
    return { done: true };
  },
  /**
   * The drawer changed the rep's name (PATCH /api/rnb/reps/[id] in Holding OS
   * queues this). Carry it to every system that copied the old one: the
   * Microsoft 365 user (display, given and surname — the UPN keeps its
   * initial+lastname), the rep-info Jotform submission (42/43) and the
   * manager-form mirror (3_first/3_last). Reads the rep row rather than the
   * payload, so the latest name wins when two edits queue up.
   */
  "rep.sync_name": async (repId) => {
    const rep = await loadRep(repId);
    const full = `${rep.first_name} ${rep.last_name}`.trim();
    const verdict = gate("provision");
    if (!verdict.allowed) return { skipped: true, note: `${verdict.reason} — would rename to "${full}" in M365 + Jotform` };
    const touched: string[] = [];
    if (rep.m365_user_id) {
      await graph.updateUser(rep.m365_user_id, {
        displayName: full,
        givenName: rep.first_name,
        surname: rep.last_name,
      });
      touched.push(`M365 ${rep.rnb_email ?? rep.m365_user_id}`);
    }
    if (rep.jotform_info_submission_id) {
      await jotform.updateSubmission(rep.jotform_info_submission_id, { "42": rep.first_name, "43": rep.last_name });
      touched.push("info form");
    }
    const { data: mirror } = await db()
      .schema(ONBOARDING)
      .from("form_submissions")
      .select("submission_id")
      .eq("rep_id", repId)
      .eq("source", "native_mirror")
      .maybeSingle();
    if (mirror?.submission_id) {
      await jotform.updateSubmission(String(mirror.submission_id), { "3_first": rep.first_name, "3_last": rep.last_name });
      touched.push("manager form mirror");
    }
    const note = touched.length ? `"${full}" → ${touched.join(", ")}` : `"${full}" — nothing to sync yet`;
    await logActivity(repId, "name_synced", `Name synced: ${note}`);
    return { done: true, note };
  },
  /**
   * Payment-confirmation email from the GCVPM Payroll screen. Unlike the rep
   * automations this row carries no rep (rep_id is null): the recipient and the
   * fully-rendered subject/body come in the payload, so the worker just sends it.
   * Respects the same send gate as every other channel.
   */
  "notify.payment": async (_repId, payload) => {
    const channel = String(payload.channel ?? "email");
    if (channel !== "email") throw new Error(`notify.payment: unsupported channel ${channel}`);
    const toEmail = String(payload.to_email ?? "").trim();
    if (!toEmail) throw new Error("notify.payment: payload.to_email is empty");
    const subject = String(payload.subject ?? "Payment confirmation");
    const bodyText = String(payload.body ?? "");
    const sender = String(payload.from ?? "").trim() || ((await getSetting<string>("welcome_email_sender")) ?? "");
    if (!sender) throw new Error("app_settings.welcome_email_sender is empty — set it in Settings");
    const verdict = gate("email", toEmail);
    if (!verdict.allowed) return { skipped: true, note: `${verdict.reason} — would email ${toEmail}` };
    const attachments = Array.isArray(payload.attachments)
      ? (payload.attachments as { filename: string; contentType: string; contentBase64: string }[])
      : undefined;
    const fromName = String(payload.from_name ?? "").trim() || undefined;
    const replyToOne = String(payload.reply_to ?? "").trim();
    const replyTo = replyToOne ? [replyToOne] : undefined;
    await graph.sendMail({ fromUpn: sender, to: [toEmail], subject, html: bodyText.replace(/\n/g, "<br>"), attachments, fromName, replyTo });
    const meta = (payload.meta ?? {}) as Record<string, unknown>;
    console.log(`[notify.payment] payment email -> ${toEmail} (pay_run ${String(meta.pay_run_id ?? "?")})`);
    return { done: true, note: `Payment email -> ${toEmail}` };
  },
};

export function getHandler(actionType: string) {
  return handlers[actionType] ?? null;
}
