/** Text of the RNB Slack "SMS delivered / NOT delivered" notice. Pure, no I/O. */

export const STEP_TITLES: Record<string, string> = {
  "sms.invite": "Welcome & info form link",
  "sms.info_form_reminder": "Info form reminder",
  "sms.gusto_contract": "Info received: Gusto contract coming",
  "sms.app_download_ios": "Contract signed: download Teams (iPhone)",
  "sms.app_download_android": "Contract signed: download Teams (Android)",
  "sms.gusto_signed_ops": "Gusto setup finished (team notice)",
};

export function stepTitle(key: string, description?: string | null): string {
  return (description && description.trim()) || STEP_TITLES[key] || key;
}

/** First ~max chars of the SMS, links shortened to their domain, one line. */
export function smsPreview(body: string, max = 120): string {
  const flat = body
    .replace(/https?:\/\/([^\s/)]+)[^\s)]*/gi, "$1")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length > max ? `${flat.slice(0, max).trimEnd()}…` : flat;
}

export function smsStatusText(a: {
  status: string; result?: unknown; who: string; last4: string; key: string; description?: string | null; body?: string | null;
}): string {
  const ok = a.status === "delivered";
  const head = ok
    ? `:white_check_mark: SMS delivered · ${a.who} · ending …${a.last4}`
    : `:red_circle: *SMS NOT delivered* · ${a.who} · ending …${a.last4} · ${a.status}${a.result ? ` (${a.result})` : ""} — check the phone on the card`;
  const lines = [head, `*Step:* ${stepTitle(a.key, a.description)}`];
  if (a.body) lines.push(`> ${smsPreview(a.body)}`);
  return lines.join("\n");
}
