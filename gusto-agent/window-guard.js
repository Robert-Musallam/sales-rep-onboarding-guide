// Keeps the agents' Chrome (:9336) window usable while an agent run is going (Robert 2026-12-21).
// The 2026-12-19 Gusto run passed the preflight and then lost the window half way: every click
// timed out and the run stopped. This guard runs beside each agent (run.sh, hcp-run.sh, m365-run.sh):
//   - a minimized window is restored (CDP Browser.setWindowBounds windowState 'normal')
//   - no window or no tab left (closed by hand) → a new window is opened on about:blank
// A covered window, a locked or dark screen are handled by the launch flags in chrome-gusto.sh.
// It speaks to the browser target only: it never attaches to a page, clicks, types or navigates.
//
//   node gusto-agent/window-guard.js --once              one check + fix, exit 0 ok / 30 not fixed / 31 no Chrome
//   node gusto-agent/window-guard.js --watch --parent=PID  every 3 s until PID exits (the run script)
const PORT = Number((process.env.GUSTO_CDP_URL || 'http://127.0.0.1:9336').split(':').pop());
const BASE = `http://127.0.0.1:${PORT}`;
const EVERY_MS = 3000;

const arg = (k) => (process.argv.find((a) => a.startsWith(`--${k}=`)) || '').split('=')[1];
const log = (m) => console.error(`[window-guard ${new Date().toISOString()}] ${m}`);

async function browserSession() {
  const v = await (await fetch(`${BASE}/json/version`, { signal: AbortSignal.timeout(3000) })).json();
  const ws = new WebSocket(v.webSocketDebuggerUrl);
  await new Promise((ok, bad) => { ws.onopen = ok; ws.onerror = () => bad(new Error('cdp websocket failed')); });
  let id = 0;
  const waiting = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && waiting.has(m.id)) { const w = waiting.get(m.id); waiting.delete(m.id); m.error ? w.bad(new Error(m.error.message)) : w.ok(m.result); }
  };
  const send = (method, params = {}) => new Promise((ok, bad) => {
    const n = ++id; waiting.set(n, { ok, bad }); ws.send(JSON.stringify({ id: n, method, params }));
    setTimeout(() => { if (waiting.delete(n)) bad(new Error(`${method} timed out`)); }, 5000);
  });
  return { send, close: () => ws.close() };
}

// One check. Returns { ok, fixed: [..] } or throws when Chrome does not answer.
async function checkOnce() {
  const s = await browserSession();
  const fixed = [];
  try {
    const { targetInfos } = await s.send('Target.getTargets');
    const pages = targetInfos.filter((t) => t.type === 'page' && !t.url.startsWith('devtools://'));
    if (pages.length === 0) {
      await s.send('Target.createTarget', { url: 'about:blank', newWindow: true });
      fixed.push('no window: opened a new one');
      return { ok: true, fixed };
    }
    const seen = new Set();
    for (const p of pages) {
      let w;
      try { w = await s.send('Browser.getWindowForTarget', { targetId: p.targetId }); } catch { continue; }
      if (seen.has(w.windowId)) continue;
      seen.add(w.windowId);
      if (w.bounds.windowState === 'minimized') {
        await s.send('Browser.setWindowBounds', { windowId: w.windowId, bounds: { windowState: 'normal' } });
        fixed.push(`window ${w.windowId} was minimized: restored`);
      }
    }
    if (fixed.length) await new Promise((r) => setTimeout(r, 1000));
    // re-read: a restore that did not take is a failure the caller must know about
    let ok = true;
    for (const windowId of seen) {
      const b = await s.send('Browser.getWindowBounds', { windowId }).catch(() => null);
      if (b && b.bounds.windowState === 'minimized') ok = false;
    }
    return { ok, fixed };
  } finally { s.close(); }
}

async function main() {
  if (process.argv.includes('--watch')) {
    const parent = Number(arg('parent') || 0);
    const alive = () => { if (!parent) return true; try { process.kill(parent, 0); return true; } catch { return false; } };
    log(`watching :${PORT}${parent ? ` while pid ${parent} runs` : ''}`);
    while (alive()) {
      try { const r = await checkOnce(); for (const f of r.fixed) log(f); } catch (e) { /* Chrome restarting or busy: next tick */ }
      await new Promise((r) => setTimeout(r, EVERY_MS));
    }
    log('run finished: stop');
    return;
  }
  try {
    const r = await checkOnce();
    for (const f of r.fixed) log(f);
    process.exit(r.ok ? 0 : 30);
  } catch (e) { log(`cannot reach Chrome on :${PORT}: ${String(e.message || e).split('\n')[0]}`); process.exit(31); }
}

if (require.main === module) main();
module.exports = { checkOnce };
