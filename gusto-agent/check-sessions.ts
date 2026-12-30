/**
 * Daily session check for the agents' Chrome (~/chrome-gusto, :9336).
 *
 * Read-only: opens each site the agents use in a NEW tab, decides signed in or
 * not from where the page lands, closes the tab. Never types, clicks or signs in.
 * Alerts only when something is wrong, so a quiet day means all four sessions are
 * alive. Where: the GCV #monitor Slack channel (same bot, channel and token source as
 * appfolio-pipeline/monitor/collect_kanban.js: Vault secret slack_ops_bot_token read
 * through ~/appfolio-pipeline/config/.env DATABASE_URL, nothing copied), plus
 * worker/logs/alerts.log and a Mac notification. Teams to Robert (worker/notify.ts) is
 * tried too; it fails 401 today and starts working once that is fixed.
 *
 *   npx tsx gusto-agent/check-sessions.ts            check + alert on problems
 *   npx tsx gusto-agent/check-sessions.ts --quiet    dry run: check and print, send nothing
 *
 * Also checks the Claude login the Gusto agent runs under (claude auth status).
 * Exit: 0 all signed in · 1 at least one signed out · 2 Chrome not usable · 3 skipped (agent run in progress)
 * Started daily at 08:00 by launchd (ops/com.rnb.check-sessions.plist), wrapped in an external kill.
 */
import { existsSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { alert } from "../worker/alert";
import { notifyRobert } from "../worker/notify";
import { postMonitor } from "../worker/monitor-post";
import { getSetting } from "../worker/db";
import { getBrandCultureSenderToken } from "../worker/connectors/graph";
import { SENDER_UPN_SETTING } from "../lib/brandCultureSender";
import { judgeClaudeStatus, LOGIN_FIX } from "./claude-login";

const req = createRequire(path.join(__dirname, "package.json"));
const { chromium } = req("playwright-core") as typeof import("playwright-core");


const CDP = process.env.GUSTO_CDP_URL || "http://127.0.0.1:9336";
const RUN_LOCK = path.join(__dirname, ".run.lock");
const QUIET = process.argv.includes("--quiet");
const WATCHERS: Record<string, string> = { Gusto: "gusto-watch.state.json", "Housecall Pro": "hcp-watch.state.json" };

type Check = { name: string; url: string; signedIn: (url: string) => boolean; wait?: "m365" };
const SITES: Check[] = [
  { name: "Gusto", url: "https://app.gusto.com/u/companies", signedIn: (u) => /app\.gusto\.com/.test(u) && !/login/.test(u) },
  { name: "Microsoft 365", url: "https://admin.cloud.microsoft/#/users", signedIn: () => false, wait: "m365" },
  { name: "Holding OS", url: "https://gcv-renewals.vercel.app/rnb/reps", signedIn: (u) => !/\/login/.test(u) },
  // Only /app/log_in is the sign-in page; /app/settings/login_authentication is a signed-in settings page.
  { name: "Housecall Pro", url: "https://pro.housecallpro.com/app/settings/employees", signedIn: (u) => /pro\.housecallpro\.com\/app\//.test(u) && !/\/app\/log_in/.test(u) },
];

function macNotify(title: string, message: string) {
  try {
    execFileSync("osascript", ["-e", `display notification ${JSON.stringify(message)} with title ${JSON.stringify(title)}`]);
  } catch { /* best effort */ }
}

async function report(title: string, lines: string[]) {
  const message = lines.join("\n");
  console.log(`${title}\n${message}`);
  if (QUIET) return;
  await alert(title, message);
  macNotify(title, lines[0] ?? "");
  console.log(await postMonitor(`:rotating_light: *RNB onboarding agents — ${title}*\n${lines.map((l) => `• ${l}`).join("\n")}`));
  console.log(await notifyRobert(`${title}\n${message}`));
}

const FIX =
  "Fix: on the Mac mini, in the agents' Chrome window (profile ~/chrome-gusto), sign in again. " +
  "If that Chrome is not open: bash ~/rnb-onboarding/gusto-agent/chrome-gusto.sh signin";

// The Gusto agent runs `claude -p` under a login that expires on its own (2026-12-12, rep 42:
// "this login reached its time limit"). Not a website, so it is checked here, before Chrome.
function claudeStatusJson(): unknown {
  try {
    return JSON.parse(execFileSync("/bin/zsh", ["-lc", "claude auth status"], { timeout: 60000, encoding: "utf8" }));
  } catch (e) {
    try { return JSON.parse(String((e as { stdout?: string }).stdout ?? "")); } catch { return null; }
  }
}

// The brand culture sender's Microsoft sign-in dies after 90 unused days, or at once on an
// admin password reset. Renewing it daily keeps it alive and says so the day it stops.
async function checkBrandCultureSender(): Promise<boolean> {
  const mode = await getSetting<string>("brand_culture_invite_mode");
  if (mode !== "on" && mode !== "test") return true;
  try {
    await getBrandCultureSenderToken((await getSetting<string>(SENDER_UPN_SETTING)) ?? "");
    console.log("OK  Brand culture sender's Microsoft sign-in");
    return true;
  } catch (e) {
    await report("Brand culture invite cannot be sent", [
      String((e as Error)?.message ?? e).replace(/^WAIT: /, "").slice(0, 200),
      "Fix: on the Mac mini, npx tsx scripts/brand_culture_sender_link.ts, and send the link to the sender to sign in again.",
    ]);
    return false;
  }
}

async function main() {
  const senderOk = await checkBrandCultureSender();
  const login = judgeClaudeStatus(process.env.CLAUDE_STATUS_FAKE ? JSON.parse(process.env.CLAUDE_STATUS_FAKE) : claudeStatusJson());
  console.log(login.state === "ok" ? "OK  Claude login on the Mac mini" : login.state === "soon" ? `WARN Claude login expires ${login.expiresAt}` : `OUT Claude login — ${login.reason}`);
  if (login.state === "out") {
    await report("NEEDS YOU: Claude sign-in for the Gusto agent expired", [
      `NEEDS YOU: Claude sign-in for the Gusto agent expired — ${LOGIN_FIX}.`,
      "Until then the Gusto agent cannot add a new rep.",
    ]);
  } else if (login.state === "soon") {
    await report("Claude sign-in for the Gusto agent expires soon", [
      `Expires ${login.expiresAt.slice(0, 10)} (${login.daysLeft.toFixed(1)} days left). Before then: ${LOGIN_FIX}.`,
    ]);
  }
  const claudeOk = login.state !== "out" && senderOk;
  // An agent run owns the browser; checking now could close its tab via tidy-tabs races. Try tomorrow.
  if (existsSync(RUN_LOCK) && Date.now() - statSync(RUN_LOCK).mtimeMs < 45 * 60_000) {
    console.log("skipped: an agent run holds .run.lock");
    process.exit(3);
  }

  let browser;
  try {
    browser = await chromium.connectOverCDP(CDP, { timeout: 15000 });
  } catch (e) {
    await report("Agents' Chrome not usable", [
      `Could not connect to ${CDP}: ${String((e as Error).message).split("\n")[0].slice(0, 160)}`,
      "Gusto, M365 and HCP agents will all fail until it is reopened.",
      "Fix: bash ~/rnb-onboarding/gusto-agent/chrome-gusto.sh stop && bash ~/rnb-onboarding/gusto-agent/chrome-gusto.sh signin, then sign in to the four sites.",
    ]);
    process.exit(2);
  }

  const ctx = browser.contexts()[0];
  // The 7:00 watchers own that day's alert for their site; a site with no result from
  // its watcher today is checked here.
  const watched = (name: string) => {
    if (QUIET || !WATCHERS[name]) return false;
    const f = path.join(__dirname, "logs", WATCHERS[name]);
    return existsSync(f) && statSync(f).mtime.toDateString() === new Date().toDateString();
  };
  const results: { name: string; ok: boolean; detail: string }[] = [];
  for (const s of SITES.filter((x) => !watched(x.name))) {
    const page = await ctx.newPage();
    const t0 = Date.now();
    try {
      await page.goto(s.url, { waitUntil: "domcontentloaded", timeout: 60000 });
      let ok: boolean;
      if (s.wait === "m365") {
        await page.waitForURL((u) => !/login\.microsoftonline\.com/.test(String(u)), { timeout: 60000 }).catch(() => {});
        ok = await page.getByRole("searchbox").first().waitFor({ state: "visible", timeout: 90000 }).then(() => true, () => false);
      } else {
        await page.waitForTimeout(8000);
        ok = s.signedIn(page.url());
      }
      results.push({ name: s.name, ok, detail: `${((Date.now() - t0) / 1000).toFixed(1)}s ${page.url().split("?")[0].slice(0, 80)}` });
    } catch (e) {
      results.push({ name: s.name, ok: false, detail: `error: ${String((e as Error).message).split("\n")[0].slice(0, 120)}` });
    } finally {
      await page.close().catch(() => {});
    }
  }
  await browser.close().catch(() => {});

  for (const r of results) console.log(`${r.ok ? "OK " : "OUT"} ${r.name} — ${r.detail}`);
  const out = results.filter((r) => !r.ok);
  if (!out.length) process.exit(claudeOk === false ? 1 : 0);
  await report(`Agents' Chrome: signed out of ${out.map((r) => r.name).join(", ")}`, [
    ...out.map((r) => `${r.name}: not signed in (${r.detail})`),
    FIX,
  ]);
  process.exit(1);
}

main().catch(async (e) => {
  console.error("check-sessions failed:", e);
  if (!QUIET) await alert("Session check crashed", String((e as Error)?.message ?? e)).catch(() => {});
  process.exit(2);
});
