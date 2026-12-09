#!/usr/bin/env bash
set -euo pipefail

LABEL="com.spotify-library-curator.watcher"
PLIST="$HOME/Library/LaunchAgents/${LABEL}.plist"
UID_NUM="$(id -u)"

launchctl bootout "gui/${UID_NUM}/${LABEL}" 2>/dev/null || true
rm -f "$PLIST"
echo "Stopped and removed ${LABEL}"
