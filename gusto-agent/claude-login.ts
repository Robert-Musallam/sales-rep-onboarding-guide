/** Pure helpers for the Claude CLI login the Gusto agent runs under (no I/O, no secrets). */

export type ClaudeLogin =
  | { state: "ok"; expiresAt: string | null }
  | { state: "soon"; expiresAt: string; daysLeft: number }
  | { state: "out"; reason: string };

export const WARN_DAYS = 3;

/** Judge the JSON printed by `claude auth status`. Only loggedIn and loginExpiresAt are read. */
export function judgeClaudeStatus(status: unknown, now = new Date()): ClaudeLogin {
  const s = (status ?? {}) as { loggedIn?: boolean; loginExpiresAt?: string };
  if (s.loggedIn !== true) return { state: "out", reason: "claude auth status says not logged in" };
  const exp = s.loginExpiresAt ? new Date(s.loginExpiresAt) : null;
  if (!exp || Number.isNaN(exp.getTime())) return { state: "ok", expiresAt: null };
  const daysLeft = (exp.getTime() - now.getTime()) / 86_400_000;
  if (daysLeft <= 0) return { state: "out", reason: `login expired ${exp.toISOString()}` };
  if (daysLeft < WARN_DAYS) return { state: "soon", expiresAt: exp.toISOString(), daysLeft };
  return { state: "ok", expiresAt: exp.toISOString() };
}

/** True when the CLI's own output says the login is gone (seen 2026-12-12: "reached its time limit"). */
export function isClaudeLoginError(text: unknown): boolean {
  return /time limit and cannot be renewed|claude auth login|not logged in|failed to authenticate|please run \/login|setup-token/i.test(String(text ?? ""));
}

export const LOGIN_FIX = "run `claude auth login` on the Mac mini and approve the page that opens in Chrome";
