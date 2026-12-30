import { NextResponse, type NextRequest } from "next/server";
import { createAdminClient } from "@/lib/os/supabase/admin";
import { ONBOARDING_SCHEMA } from "@/lib/os/schemas";
import { encryptToken } from "@/lib/tokenCrypto";
import {
  idTokenClaims, sameUpn, verifySender,
  SENDER_COOKIE, SENDER_PROVIDER, SENDER_SCOPE, SENDER_UPN_SETTING,
} from "@/lib/brandCultureSender";

const say = (text: string, status: number) => new NextResponse(text, { status });

/**
 * The sender half of GET /api/oauth/microsoft/callback (`state` present): stores the brand culture sender's
 * encrypted refresh token in its own oauth_tokens row. Refuses any account other
 * than app_settings.brand_culture_sender_upn, so a wrong sign-in changes nothing.
 */
export async function senderCallback(req: NextRequest) {
  const q = req.nextUrl.searchParams;
  const nonce = verifySender(q.get("state"), "state");
  if (!nonce || nonce !== req.cookies.get(SENDER_COOKIE)?.value) {
    return say("This sign-in expired or was started in another browser. Open your link again.", 401);
  }
  const code = q.get("code");
  if (!code) return say("Microsoft did not complete the sign-in. Open your link again to retry.", 400);

  try {
    const tenant = process.env.MS_TENANT_ID!;
    const res = await fetch(`https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: process.env.MS_CLIENT_ID!,
        client_secret: process.env.MS_CLIENT_SECRET!,
        grant_type: "authorization_code",
        code,
        redirect_uri: `${process.env.APP_BASE_URL ?? req.nextUrl.origin}/api/oauth/microsoft/callback`,
        scope: SENDER_SCOPE,
      }),
    });
    if (!res.ok) throw new Error(`token exchange ${res.status}: ${await res.text()}`);
    const j = (await res.json()) as { refresh_token?: string; id_token?: string; scope?: string };
    if (!j.refresh_token || !j.id_token) throw new Error("no refresh_token or id_token returned");
    if (!/Chat\.ReadWrite/i.test(j.scope ?? "")) throw new Error(`Chat.ReadWrite not granted (${j.scope})`);

    const admin = createAdminClient();
    const { data: setting, error: readError } = await admin
      .schema(ONBOARDING_SCHEMA)
      .from("app_settings")
      .select("value")
      .eq("key", SENDER_UPN_SETTING)
      .maybeSingle();
    if (readError) throw new Error(readError.message);
    const claims = idTokenClaims(j.id_token);
    if (claims.tid !== tenant || !sameUpn(String(setting?.value ?? ""), claims.preferred_username)) {
      return say("That is not the account expected here, so nothing was saved. Open your link again and pick your Rock N Block account.", 403);
    }

    const { error } = await admin.schema(ONBOARDING_SCHEMA).from("oauth_tokens").upsert(
      {
        provider: SENDER_PROVIDER,
        account_label: claims.preferred_username,
        refresh_token_enc: encryptToken(j.refresh_token),
        scopes: j.scope,
      },
      { onConflict: "provider" },
    );
    if (error) throw new Error(error.message);
  } catch (e) {
    console.error("brand culture sender sign-in failed:", e);
    return say("Something went wrong and nothing was saved. Please tell Robert.", 500);
  }

  const done = say("All set. You can close this page.", 200);
  done.cookies.delete({ name: SENDER_COOKIE, path: "/api/oauth/microsoft" });
  return done;
}
