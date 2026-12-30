/**
 * Automation bundles: checklist automation_key → the outbox actions completion
 * enqueues. Shared by the API routes (enqueue) and readable by the worker.
 *
 * `delayMinutes` staggers actions that depend on earlier ones having landed
 * (e.g. the compat row needs both chat ids). Every action is idempotent in the
 * worker (guarded by rep-field checks + outbox dedupe_key), so retries are safe.
 */
export interface ActionSpec {
  actionType: string;
  delayMinutes?: number;
  payload?: Record<string, unknown>;
}

export const AUTOMATION_BUNDLES: Record<string, ActionSpec[]> = {
  // Manager submitted the intake form (fired by the intake route, not a checklist item)
  intake_submitted: [
    { actionType: "rep.invite" },
    { actionType: "jotform.mirror_intake" }, // keep form 261604930668664 as the registration record
  ],

  // Rep info form received (fired by the Jotform webhook edge function)
  info_submitted: [
    { actionType: "teams.notify_info_submitted" },
    // The ops copy is now sent globally for every outbound SMS by the worker
    // (sendSmsCopy in worker/actions.ts), so no explicit copy action here.
    { actionType: "sms.send", payload: { template_key: "sms.gusto_contract" } },
  ],

  // Checklist: "Gusto: rep added + contract sent" checked
  gusto_done: [{ actionType: "m365.create_user" }],

  // Checklist: "Microsoft license assigned" checked — Teams infrastructure + app SMS.
  // (Company-wide announcement + welcome email live on the separate
  // "Welcome message" check so one click doesn't blast everything at once.)
  license_done: [
    { actionType: "teams.create_dm" },
    { actionType: "teams.create_phone_room" },
    { actionType: "teams.add_territory_chats", delayMinutes: 2 },
    { actionType: "compat.employee_teams_chats", delayMinutes: 3 },
    { actionType: "sms.app_download", delayMinutes: 1 },
    {
      actionType: "checklist.autocomplete",
      delayMinutes: 4,
      payload: { keys: ["team_channel"] },
    },
  ],

  // Checklist: "Welcome message" checked — the public-facing welcome.
  // The rep joins the company-wide chat FIRST: the announcement is posted in
  // that chat, so a rep who is not a member yet never sees their own welcome.
  // No stagger needed — the worker now drains same-run_after rows in declared
  // order, and teams.company_announcement re-asserts the membership anyway.
  welcome_done: [
    // RNB Academy user; on success it queues its own Academy email
    // (email.academy_welcome). The welcome email does not wait for it.
    { actionType: "academy.create_user" },
    { actionType: "teams.join_company_chat" },
    { actionType: "teams.company_announcement" },
    { actionType: "email.welcome" },
    // 30-minute brand culture meeting request, from its own sender's account.
    { actionType: "teams.brand_culture_invite" },
    // Last: the rep is welcomed, so they go into the company directory workbook.
    { actionType: "directory.add_rep" },
  ],

  // Checklist: "Housecall Pro user created" checked
  hcp_done: [{ actionType: "hcp.verify_employee" }],

  // Checklist: "Business cards ordered" checked
  cards_done: [{ actionType: "email.business_cards" }],

  // Rep passed the final training quiz (fired by the quiz-submit route)
  training_passed: [
    { actionType: "checklist.autocomplete", payload: { keys: ["training"] } },
  ],
};

/**
 * Board stage a checklist automation moves the rep into when it is checked.
 *
 * The checklist owns the board, not the automations it fires: checking "Gusto"
 * means the contract went out, which is `contract_sent`, even though the same
 * check also creates the Microsoft user in the background. Provisioning is a
 * stage the manager sees when the license is assigned and the Teams setup
 * begins, not a side effect of one account being created.
 *
 * `active` means the rep has been welcomed — announced company-wide and sent
 * their welcome email — not that every checklist item is done. The items after
 * it (HCP, GreenSky, business cards, training) keep working on an active rep;
 * they are follow-through, not gates on the rep being real.
 *
 * Applied forward-only (see REP_STATUSES order), so re-checking an item never
 * drags an `active` or `inactive` rep backwards.
 */
export const STATUS_ON_COMPLETE: Record<string, string> = {
  gusto_done: "contract_sent",
  license_done: "provisioning",
  welcome_done: "active",
};

/** Build outbox rows for a bundle. dedupe_key makes double-checking an item a no-op. */
export function outboxRowsFor(automationKey: string, repId: number): Array<Record<string, unknown>> {
  const specs = AUTOMATION_BUNDLES[automationKey] ?? [];
  const now = Date.now();
  return specs.map((s) => ({
    action_type: s.actionType,
    rep_id: repId,
    payload: s.payload ?? {},
    dedupe_key: `${automationKey}:${s.actionType}:${repId}`,
    run_after: new Date(now + (s.delayMinutes ?? 0) * 60_000).toISOString(),
  }));
}
