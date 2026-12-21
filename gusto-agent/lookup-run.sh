#!/bin/bash
# Read-only Gusto lookup of the person behind a signature notice no rep matched by name
# (gusto-lookup.js). Shares the agents' run lock, window guard and preflight with the other agents.
# Usage: lookup-run.sh '{"gusto_name":"Bob Peck","company":"Rock n block florida llc"}'
#   SIG_EVENT_ID=<gusto_signature_events.id>  also record the result (lookup-record.ts): the worker sets it
#   without it: only print the lookup JSON (scripts/gusto_signature_rematch.ts --lookup)
# Exit: 0 looked · 5 busy (another agent run holds the lock) · 30 hidden window / unexpected page · other = launcher
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/.." && pwd)"
JSON="${1:?lookup json required}"
TS="$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$HERE/logs"
OUT="$HERE/logs/lookup-$TS.json"
LOCK="$HERE/.run.lock"
STALE_SEC=2700
record() {
  [ -n "${SIG_EVENT_ID:-}" ] || return 0
  (cd "$REPO" && zsh -lc "npx tsx gusto-agent/lookup-record.ts '$SIG_EVENT_ID' '$OUT'" >> "$HERE/logs/lookup-record.log" 2>&1)
}
finish() { record; cat "$OUT"; exit "$1"; }

if [ -e "$LOCK" ] && [ $(( $(date +%s) - $(stat -f %m "$LOCK") )) -lt $STALE_SEC ]; then
  printf '{"ok":false,"reason":"busy"}\n' > "$OUT"; finish 5
fi
date +%s > "$LOCK"
trap 'rm -f "$LOCK"' EXIT

bash "$HERE/chrome-gusto.sh" start >/dev/null 2>&1
rc=$?
if [ $rc -ne 0 ]; then printf '{"ok":false,"reason":"busy","launcher_exit":%s}\n' "$rc" > "$OUT"; finish $rc; fi

node "$HERE/window-guard.js" --once 2>>"$HERE/logs/window-guard.log"
node "$HERE/preflight-visible.js" 2>>"$HERE/logs/preflight.log"
if [ $? -eq 30 ]; then printf '{"ok":false,"reason":"browser_window_hidden"}\n' > "$OUT"; finish 30; fi
node "$HERE/window-guard.js" --watch --parent=$$ >/dev/null 2>>"$HERE/logs/window-guard.log" &

node "$HERE/gusto-lookup.js" "$JSON" > "$OUT" 2>>"$HERE/logs/gusto-lookup.log"
finish $?
