/**
 * Post to the RNB Slack as the RNB bot (RNB_SLACK_BOT_TOKEN in .env.local), channel
 * RNB_SMS_STATUS_CHANNEL (default C0CEZAM9GV6, #project-onboarding). Throws on failure;
 * returns the channel and message ts. Used by monitor.sms_status and the unmatched
 * Gusto signature alert (watchers.ts).
 */
export async function postRnbSlack(text: string): Promise<{ channel: string; ts: string }> {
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
  return { channel, ts: j.ts ?? "" };
}
