/**
 * One automatic retry when an agent run stopped only because the agents' Chrome window was hidden
 * (minimized, covered, screen locked) or gone. Robert 2026-12-21: retry once by itself instead of
 * waiting for a person to re-arm. A second hidden stop within RETRY_WINDOW_H goes to a person as before.
 *
 * Only runs that saved nothing are retried: the preflight's not_started, or a stop whose reason says
 * hidden with no invite sent. Each agent's own duplicate check makes the re-run safe.
 *
 * The "already retried" memory is a small JSON file next to the logs (no schema change).
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { db, ONBOARDING, logActivity } from "../worker/db";

export type Agent = "gusto" | "hcp" | "m365";
export const RETRY_WINDOW_H = 6;
export const RETRY_AFTER_MIN = 2;
const HIDDEN_RE = /hidden|minimi[sz]ed|not[_ ]visible|window[_ ](closed|gone)|no[_ ]window/i;
const DEFAULT_FILE = path.join(__dirname, "logs", "hidden-retry.json");

/** True when the run stopped because of the window and nothing was saved or sent. */
export function isHiddenStop(r: { outcome?: string | null; reason?: string | null; inviteSent?: boolean | null }): boolean {
  if (r.inviteSent) return false;
  if (r.outcome === "not_started") return true;
  return r.outcome === "stopped" && HIDDEN_RE.test(String(r.reason ?? ""));
}

type Memory = Record<string, string>; // "<agent>:<repId>" → ISO time of the last automatic retry

/** Claims the one retry for this rep and agent. False when one was already used in the window. */
export function claimRetry(agent: Agent, repId: number, now = new Date(), file = DEFAULT_FILE): boolean {
  let mem: Memory = {};
  try { mem = JSON.parse(readFileSync(file, "utf8")) as Memory; } catch { /* first use */ }
  const key = `${agent}:${repId}`;
  const last = mem[key] ? Date.parse(mem[key]) : NaN;
  if (Number.isFinite(last) && now.getTime() - last < RETRY_WINDOW_H * 3600_000) return false;
  mem[key] = now.toISOString();
  // keep the file small: drop entries older than a week
  for (const [k, v] of Object.entries(mem)) if (now.getTime() - Date.parse(v) > 7 * 86400_000) delete mem[k];
  writeFileSync(file, JSON.stringify(mem, null, 2));
  return true;
}

const COLS: Record<Agent, { status: string; note: string; at: string; dedupe: (id: number) => string; label: string }> = {
  gusto: { status: "gusto_agent_status", note: "gusto_agent_note", at: "gusto_agent_at", dedupe: (id) => `gusto.add_contractor:${id}`, label: "Gusto" },
  hcp: { status: "hcp_agent_status", note: "hcp_agent_note", at: "hcp_agent_at", dedupe: (id) => `hcp.create_user:${id}`, label: "HCP" },
  m365: { status: "m365_agent_status", note: "m365_agent_note", at: "m365_agent_at", dedupe: (id) => `m365.assign_license:${id}`, label: "M365" },
};

/**
 * If this was a hidden-window stop and the retry is still unused, queue the same action again in
 * RETRY_AFTER_MIN minutes and return true (the caller then records nothing else). Otherwise false.
 */
export async function retryIfHidden(agent: Agent, repId: number, r: { outcome?: string | null; reason?: string | null; inviteSent?: boolean | null }): Promise<boolean> {
  if (!isHiddenStop(r)) return false;
  if (!claimRetry(agent, repId)) return false;
  const c = COLS[agent];
  const why = `window hidden (${r.reason ?? r.outcome}) — nothing saved; automatic retry in ${RETRY_AFTER_MIN} min`;
  await db().schema(ONBOARDING).from("reps")
    .update({ [c.status]: "queued", [c.note]: why, [c.at]: new Date().toISOString() }).eq("id", repId);
  await db().schema(ONBOARDING).from("outbox")
    .update({ state: "pending", run_after: new Date(Date.now() + RETRY_AFTER_MIN * 60_000).toISOString() })
    .eq("dedupe_key", c.dedupe(repId));
  await logActivity(repId, `${agent}_agent_waiting`, `${c.label} agent: ${why}`);
  return true;
}
