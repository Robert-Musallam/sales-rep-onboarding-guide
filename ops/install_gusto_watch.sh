#!/bin/zsh
# Install (or reinstall) the Gusto sign-in assist on this machine.
# Usage: ops/install_gusto_watch.sh
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
LABEL="com.rnb.gusto-watch"
PLIST_SRC="$REPO/ops/$LABEL.plist"
PLIST_DST="$HOME/Library/LaunchAgents/$LABEL.plist"

mkdir -p "$REPO/gusto-agent/logs" "$HOME/Library/LaunchAgents"
sed "s|__REPO__|$REPO|g" "$PLIST_SRC" > "$PLIST_DST"

launchctl bootout "gui/$(id -u)" "$PLIST_DST" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST_DST"
launchctl enable "gui/$(id -u)/$LABEL"

echo "Installed $LABEL (daily 07:00). Log: gusto-agent/logs/gusto-watch.log"
echo "Dry run: cd $REPO && npx tsx gusto-agent/gusto-watch.ts --dry"
