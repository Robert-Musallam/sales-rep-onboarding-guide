/**
 * "A new rep started onboarding": automated 1:1 Teams message from the admin
 * account to the person who runs the brand culture meeting.
 *
 * app_settings.onboarding_start_notice_since is both switch and cutoff: empty =
 * off; a timestamp = on for reps registered after it, so turning it on never
 * announces reps who were already under way.
 */
export const START_NOTICE_ACTION = "teams.notify_onboarding_start";

/** The cutoff in ms, or null when the notice is off (empty or not a date). */
export function noticeSince(setting: unknown): number | null {
  if (typeof setting !== "string" || !setting.trim()) return null;
  const ms = Date.parse(setting);
  return Number.isFinite(ms) ? ms : null;
}

export function startNoticeRow(repId: number) {
  return { action_type: START_NOTICE_ACTION, rep_id: repId, payload: {}, dedupe_key: `onboarding_start:${START_NOTICE_ACTION}:${repId}` };
}

export const DONE_NOTICE_ACTION = "teams.notify_onboarding_done";

/** The second notice, queued once the brand culture invite to the rep went out. */
export function doneNoticeRow(repId: number) {
  return { action_type: DONE_NOTICE_ACTION, rep_id: repId, payload: {}, dedupe_key: `onboarding_done:${DONE_NOTICE_ACTION}:${repId}` };
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** "2027-01-05" → "Jan 5, 2027" (a plain date: no time zone shift). */
function plainDate(d: string | null): string | null {
  const ms = d && /^\d{4}-\d{2}-\d{2}$/.test(d) ? Date.parse(`${d}T00:00:00Z`) : NaN;
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toLocaleDateString("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" });
}

/** Template values, escaped: names come from a form that needs no login. */
export function startNoticeVars(
  rep: { first_name: string; last_name: string; manager_name: string | null; expected_start: string | null; territory?: { name: string } | null },
  recipientName: string,
): Record<string, string> {
  return {
    recipient_name: esc(recipientName),
    rep_name: esc(`${rep.first_name} ${rep.last_name}`.trim()),
    territory: esc(rep.territory?.name || "not given"),
    manager_name: esc(rep.manager_name || "not given"),
    expected_start: plainDate(rep.expected_start) ?? "not given",
  };
}
