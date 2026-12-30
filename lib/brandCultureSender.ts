import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * The second Teams sender: the person who invites each new rep to the 30-minute
 * brand culture meeting. Shared by the sign-in routes (app/api/oauth/microsoft/
 * sender/*), the worker and scripts/brand_culture_sender_link.ts.
 *
 * Their sign-in lives in its OWN onboarding.oauth_tokens row and uses its OWN
 * Azure app (MS_SENDER_CLIENT_ID / _SECRET), limited to ChatMessage.Send. The
 * main app already holds chat, file, calendar and mail permissions, and a
 * sign-in through it would carry all of them. The 'microsoft-delegated' row
 * (the admin's sign-in, used by every other Teams message) is never touched here.
 */
export const SENDER_PROVIDER = "microsoft-sender:brand-culture";
export const SENDER_UPN_SETTING = "brand_culture_sender_upn";
export const SENDER_SCOPE = "offline_access openid profile https://graph.microsoft.com/ChatMessage.Send";
export const SENDER_COOKIE = "rnb_sender_nonce";

type Purpose = "link" | "state";
interface Claims { p: Purpose; exp: number; n: string }

function mac(body: string): Buffer {
  const key = process.env.TOKEN_ENCRYPTION_KEY;
  if (!key) throw new Error("TOKEN_ENCRYPTION_KEY is not set");
  return createHmac("sha256", key).update(`brand-culture-sender:${body}`).digest();
}

/** Signed, expiring value. `link` goes in the URL the sender opens; `state` rides through Microsoft. */
export function signSender(p: Purpose, ttlMs: number, now = Date.now()): { token: string; nonce: string } {
  const nonce = randomBytes(16).toString("hex");
  const body = Buffer.from(JSON.stringify({ p, exp: now + ttlMs, n: nonce } satisfies Claims)).toString("base64url");
  return { token: `${body}.${mac(body).toString("base64url")}`, nonce };
}

/** The nonce when the value is ours, unexpired and made for this purpose; otherwise null. */
export function verifySender(token: string | null | undefined, p: Purpose, now = Date.now()): string | null {
  const [body, sig, extra] = (token ?? "").split(".");
  if (!body || !sig || extra !== undefined) return null;
  const given = Buffer.from(sig, "base64url");
  const want = mac(body);
  if (given.length !== want.length || !timingSafeEqual(given, want)) return null;
  const c = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Claims;
  return c.p === p && c.exp > now ? c.n : null;
}

/** Claims of an id_token that came straight from Microsoft's token endpoint over TLS. */
export function idTokenClaims(idToken: string): { tid?: string; preferred_username?: string } {
  return JSON.parse(Buffer.from(idToken.split(".")[1] ?? "", "base64url").toString("utf8"));
}

export const sameUpn = (a: string | null | undefined, b: string | null | undefined): boolean =>
  !!a?.trim() && a.trim().toLowerCase() === b?.trim().toLowerCase();

export type InviteMode = "off" | "test" | "on";

/** null = send. `test` reaches only test reps, `on` only real ones; anything else is off. */
export function inviteBlockedReason(mode: unknown, isTestRep: boolean): string | null {
  if (mode === "on") return isTestRep ? "brand_culture_invite_mode is on: test reps are not messaged" : null;
  if (mode === "test") return isTestRep ? null : "brand_culture_invite_mode is test: only test reps are messaged";
  return "brand_culture_invite_mode is off";
}
