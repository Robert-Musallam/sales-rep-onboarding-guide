/**
 * Housecall Pro keep-alive and sign-in assist for the agents' Chrome (:9336). launchd, 7:00 AM.
 * Twin of gusto-watch.ts (same schedule, chosen by Robert).
 *
 * It NEVER signs in: no typing, no autofill, no Sign in click, no "Sign in with Google" click.
 * HCP has no silent re-entry like BillTrust's.
 *
 *   one visit a day   signed in: silent; the visit also renews the 14-day session cookie.
 *                     Signed out: the HCP sign-in page ready and in front, one "NEEDS YOU" alert.
 *   one follow-up     only after an alert, 15 minutes later: "Housecall Pro recovered" plus the
 *                     onboarding items stopped for sign-in. It re-runs nothing (a re-run sends invites).
 *
 *   npx tsx gusto-agent/hcp-watch.ts                  real run
 *   npx tsx gusto-agent/hcp-watch.ts --dry            prints alerts, sends nothing, own state file
 *   ... --dry with HCP_WATCH_FAKE=out|in, HCP_WATCH_FAKE_AFTER=out|in, HCP_WATCH_DB=1
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

const HERE = __dirname;
const PORT = process.env.GUSTO_CDP_PORT || "9336";
const BASE = `http://127.0.0.1:${PORT}`;
const PROFILE = process.env.GUSTO_CHROME_PROFILE || path.join(os.homedir(), "chrome-gusto");
const DRY = process.argv.includes("--dry");
let FAKE = DRY ? process.env.HCP_WATCH_FAKE : undefined;
const LOG_DIR = path.join(HERE, "logs");
const STATE = path.join(LOG_DIR, DRY ? "hcp-watch.state.dry.json" : "hcp-watch.state.json");
const RUN_LOCK = path.join(HERE, ".run.lock");
const PROBE_URL = "https://pro.housecallpro.com/app/settings/employees";
const LOGIN_URL = "https://pro.housecallpro.com/app/log_in";
const FOLLOW_UP_MS = DRY ? 1000 : 15 * 60_000;
const NEEDS_YOU =
  "NEEDS YOU: Housecall Pro sign-in, agents' Chrome on the Mac mini: click the password field, let it autofill, click Sign in";

type State = {
  status?: "in" | "out";
  checkedAt?: number;
  since?: number;
  noticeDay?: string;
};
type Target = { id: string; type: string; url: string };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const day = (t = Date.now()) => new Date(t).toLocaleDateString("en-CA");
const when = (t: number) => new Date(t).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

function log(msg: string) {
  const line = `[hcp-watch ${new Date().toISOString()}]${DRY ? " [dry]" : ""} ${msg}`;
  console.log(line);
}

function load(): State {
  try { return JSON.parse(readFileSync(STATE, "utf8")); } catch { return {}; }
}
function save(s: State) {
  mkdirSync(LOG_DIR, { recursive: true });
  writeFileSync(STATE, JSON.stringify(s, null, 2));
}

/** Through appfolio-pipeline/lib/alert.js, #monitor only (no #notifications fallback). */
async function send(level: "WARN" | "SUCCESS", title: string, message: string): Promise<boolean> {
  if (DRY) { log(`WOULD ALERT (${level}) ${title}\n${message}`); return true; }
  try {
    process.env.ALERT_WEBHOOK_FALLBACK = "0";
    const pipeline = path.join(os.homedir(), "appfolio-pipeline", "lib", "alert.js");
    const { sendAlert } = createRequire(pipeline)(pipeline);
    const o = await sendAlert({ level, title, message, force: true });
    log(`alert "${title}": ${o.reason}`);
    try { execFileSync("osascript", ["-e", `display notification ${JSON.stringify(title)} with title "Housecall Pro"`]); } catch { /* best effort */ }
    return !!o.slack_ok;
  } catch (e) {
    log(`alert failed: ${String((e as Error).message).slice(0, 160)}`);
    return false;
  }
}

/** Process id of the agents' Chrome browser, or null when it is not running. */
function chromePid(): number | null {
  const ps = execFileSync("ps", ["-axo", "pid=,command="], { encoding: "utf8", maxBuffer: 20_000_000 });
  for (const l of ps.split("\n")) {
    if (!l.includes("/Contents/MacOS/Google Chrome") || l.includes(" --type=")) continue;
    if (!`${l} `.includes(`--user-data-dir=${PROFILE} `)) continue;
    return Number(l.trim().split(/\s+/)[0]);
  }
  return null;
}

async function targets(): Promise<Target[]> {
  const r = await fetch(`${BASE}/json/list`, { signal: AbortSignal.timeout(10_000) });
  return ((await r.json()) as Target[]).filter((t) => t.type === "page");
}

async function browserSocket() {
  const v = (await (await fetch(`${BASE}/json/version`, { signal: AbortSignal.timeout(10_000) })).json()) as { webSocketDebuggerUrl: string };
  const ws = new WebSocket(v.webSocketDebuggerUrl);
  await new Promise<void>((ok, no) => { ws.onopen = () => ok(); ws.onerror = () => no(new Error("devtools socket failed")); });
  let n = 0;
  const waiting = new Map<number, (m: any) => void>();
  ws.onmessage = (e) => { const m = JSON.parse(String(e.data)); waiting.get(m.id)?.(m); waiting.delete(m.id); };
  const cmd = (method: string, params: object = {}, sessionId?: string) =>
    new Promise<any>((ok, no) => {
      const id = ++n;
      const timer = setTimeout(() => no(new Error(`${method} timed out`)), 15_000);
      waiting.set(id, (m) => { clearTimeout(timer); m.error ? no(new Error(`${method}: ${m.error.message}`)) : ok(m.result); });
      ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
  const evaluate = async (targetId: string, expression: string) => {
    const { sessionId } = await cmd("Target.attachToTarget", { targetId, flatten: true });
    try { return (await cmd("Runtime.evaluate", { expression, returnByValue: true }, sessionId)).result?.value; }
    finally { await cmd("Target.detachFromTarget", { sessionId }).catch(() => {}); }
  };
  return { cmd, evaluate, close: () => ws.close() };
}

// Same rule as hcp-user.js: /app/settings/login_authentication is a signed-in settings page.
function classify(url: string): "in" | "out" | "unknown" {
  if (!/^https:\/\/pro\.housecallpro\.com\//.test(url)) return "unknown"; // offline, error page, anything else
  if (/\/log_in\b|\/sign_in\b/.test(url) || (/\/login\b/.test(url) && !/login_authentication/.test(url))) return "out";
  return /\/app\//.test(url) ? "in" : "unknown";
}

/** Open Housecall Pro in a background tab, wait until the address settles, close the tab. */
async function probe(): Promise<"in" | "out" | "unknown"> {
  if (FAKE === "in" || FAKE === "out") return FAKE;
  const b = await browserSocket();
  const { targetId } = await b.cmd("Target.createTarget", { url: PROBE_URL, background: true });
  try {
    let last = "", stableSince = 0;
    const t0 = Date.now();
    while (Date.now() - t0 < 45_000) {
      await sleep(2000);
      const here = await b.evaluate(targetId, "document.readyState === 'loading' ? '' : location.href").catch(() => "");
      if (here !== last) { last = here ?? ""; stableSince = Date.now(); }
      else if (last && Date.now() - stableSince >= 8000 && Date.now() - t0 >= 12_000) return classify(last);
    }
    return "unknown";
  } finally {
    await b.cmd("Target.closeTarget", { targetId }).catch(() => {});
    b.close();
  }
}

/** One HCP sign-in tab (reused if there is one), window in front. Clicks nothing on the page. */
async function prepareSignInTab(chromePid: number) {
  const b = await browserSocket();
  try {
    const tab = (await targets()).find((t) => classify(t.url) === "out");
    const targetId = tab?.id ?? ((await b.cmd("Target.createTarget", { url: LOGIN_URL })).targetId as string);
    await b.cmd("Target.activateTarget", { targetId }).catch(() => {});
    try {
      execFileSync("osascript", ["-l", "JavaScript", "-e",
        `ObjC.import('AppKit'); $.NSRunningApplication.runningApplicationWithProcessIdentifier(${chromePid}).activateWithOptions(3)`],
        { timeout: 10_000, stdio: "ignore" });
    } catch { /* the tab is still the active one in that window */ }
    log(`sign-in tab ${tab ? "reused" : "opened"}`);
  } finally {
    b.close();
  }
}

const appTabs = async () => (await targets()).filter((t) => classify(t.url) === "in").map((t) => `${t.id} ${t.url.split("?")[0]}`);

/** Read-only: onboarding items the HCP agent stopped because it needed a sign-in. */
async function stoppedForSignIn(): Promise<string> {
  if (DRY && !process.env.HCP_WATCH_DB) return "(dry run: onboarding database not read)";
  try {
    const { db, ONBOARDING } = await import("../worker/db");
    const a = await db().schema(ONBOARDING).from("reps").select("id, hcp_agent_at")
      .eq("hcp_agent_status", "stopped").ilike("hcp_agent_note", "%sign-in needed%").order("hcp_agent_at", { ascending: false });
    if (a.error) throw new Error(a.error.message);
    const lines = (a.data ?? []).map((r) => `rep ${r.id}: stopped ${when(Date.parse(r.hcp_agent_at))}`);
    return lines.length
      ? `Housecall Pro items stopped for sign-in (not re-run, a re-run sends an invite):\n${lines.join("\n")}`
      : "No Housecall Pro items are stopped for sign-in.";
  } catch (e) {
    return `Could not read the onboarding queue: ${String((e as Error).message).slice(0, 120)}`;
  }
}

/** The one follow-up after an alert. Looks at the tabs first: a new request could spoil a code page. */
async function followUp(s: State, before: string[]) {
  log(`follow-up in ${Math.round(FOLLOW_UP_MS / 60_000)} min`);
  await sleep(FOLLOW_UP_MS);
  if (DRY) FAKE = process.env.HCP_WATCH_FAKE_AFTER ?? FAKE;
  const signInTab = (await targets()).some((t) => classify(t.url) === "out");
  const fresh = (await appTabs()).filter((k) => !before.includes(k));
  if (!FAKE && signInTab && !fresh.length) return log("follow-up: still on the sign-in page; next check tomorrow morning");
  const seen = await probe();
  s.checkedAt = Date.now();
  if (seen !== "in") { log(`follow-up: ${seen}; next check tomorrow morning`); return save(s); }
  const since = s.since ?? Date.now();
  await send("SUCCESS", "Housecall Pro recovered", `Signed in again (signed out since ${when(since)}).\n${await stoppedForSignIn()}`);
  s.status = "in";
  delete s.since;
  save(s);
}

async function main() {
  // Not saving state on these skips makes the 8:00 four-site check look at Housecall Pro itself.
  if (existsSync(RUN_LOCK) && Date.now() - statSync(RUN_LOCK).mtimeMs < 45 * 60_000) return log("skipped: an agent run holds .run.lock");
  const pid = chromePid();
  if (!pid) return log("the agents' Chrome is not running; the 8:00 check reports it");

  const s = load();
  const seen = await probe();
  if (seen === "unknown") return log("could not tell (page did not load); nothing changed");
  s.checkedAt = Date.now();
  if (seen === "in") {
    log("signed in");
    s.status = "in";
    delete s.since;
    return save(s);
  }
  log("signed out");
  s.status = "out";
  s.since = s.since ?? Date.now();
  save(s);
  if (s.noticeDay === day()) return log("already alerted today");
  if (!DRY || process.env.HCP_WATCH_SHOW) await prepareSignInTab(pid).catch((e) => log(`could not prepare the tab: ${e.message}`));
  const before = await appTabs();
  if (!(await send("WARN", NEEDS_YOU, `Signed out since ${when(s.since)} (first seen by this check).`))) return;
  s.noticeDay = day();
  save(s);
  await followUp(s, before);
}

main().then(() => process.exit(0), (e) => { log(`failed: ${String(e?.message ?? e).slice(0, 200)}`); process.exit(2); });
