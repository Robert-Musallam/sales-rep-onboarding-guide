import { ENV } from "../worker/env";
import { getSetting } from "../worker/db";
import { SENDER_UPN_SETTING, signSender } from "../lib/brandCultureSender";

/**
 * Prints the sign-in link for the brand culture sender (valid 3 days). Sends
 * nothing. Only the account in app_settings.brand_culture_sender_upn can use it.
 *
 *   npx tsx scripts/brand_culture_sender_link.ts
 */
async function main() {
  const upn = ((await getSetting<string>(SENDER_UPN_SETTING)) ?? "").trim();
  if (!upn) throw new Error(`app_settings.${SENDER_UPN_SETTING} is empty: set it first (Onboarding Setup → App Settings)`);
  const { token } = signSender("link", 3 * 86_400_000);
  console.log(`For ${upn}, valid 3 days:\n${ENV.appBaseUrl().replace(/\/+$/, "")}/api/oauth/microsoft/sender/start?t=${token}`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
