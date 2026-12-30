import { NextResponse } from "next/server";
import { SENDER_COOKIE, SENDER_SCOPE, signSender, verifySender } from "@/lib/brandCultureSender";

export const dynamic = "force-dynamic";

const STATE_TTL_MS = 15 * 60_000;

/**
 * GET /api/oauth/microsoft/sender/start?t=<signed link> — the brand culture
 * sender's one-time Microsoft sign-in. They have no login here, so the signed,
 * expiring link (scripts/brand_culture_sender_link.ts) is what lets them in.
 * Separate from ../../start, which connects the admin's account. Microsoft returns
 * to the one registered address, ../../callback, which tells the two apart by `state`.
 */
export async function GET(req: Request) {
  if (!verifySender(new URL(req.url).searchParams.get("t"), "link")) {
    return new NextResponse("This link is not valid or has expired. Ask for a new one.", { status: 401 });
  }
  const clientId = process.env.MS_CLIENT_ID;
  const tenant = process.env.MS_TENANT_ID;
  if (!clientId || !tenant) {
    return new NextResponse("Not set up yet: MS_CLIENT_ID is missing.", { status: 503 });
  }

  const { token: state, nonce } = signSender("state", STATE_TTL_MS);
  const url = new URL(`https://login.microsoftonline.com/${tenant}/oauth2/v2.0/authorize`);
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", `${process.env.APP_BASE_URL ?? new URL(req.url).origin}/api/oauth/microsoft/callback`);
  url.searchParams.set("response_mode", "query");
  url.searchParams.set("scope", SENDER_SCOPE);
  url.searchParams.set("state", state);
  url.searchParams.set("prompt", "select_account");

  const res = NextResponse.redirect(url);
  // Ties the answer to the browser that started, so nobody else's sign-in can be fed in.
  res.cookies.set(SENDER_COOKIE, nonce, {
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    path: "/api/oauth/microsoft",
    maxAge: STATE_TTL_MS / 1000,
  });
  return res;
}
