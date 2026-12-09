#!/usr/bin/env bash
set -euo pipefail

# Install & start a lightweight macOS LaunchAgent that logs live Spotify plays/skips
# and streams them to your Vercel web app (if WATCH_WEBHOOK_URL is set in .env).

REPO_DIR="$(cd "$(dirname "$0")" && pwd)"
PYTHON_BIN="$(command -v python3)"
LABEL="com.spotify-library-curator.watcher"
PLIST="$HOME/Library/LaunchAgents/${LABEL}.plist"
UID_NUM="$(id -u)"

if [[ ! -f "${REPO_DIR}/data/tokens.json" ]]; then
  echo "Error: Not authenticated yet. Run \`python3 spotify_tool.py auth --client-id YOUR_CLIENT_ID\` first." >&2
  exit 1
fi

mkdir -p "$HOME/Library/LaunchAgents" "${REPO_DIR}/data"

cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${LABEL}</string>
    <key>ProgramArguments</key>
    <array>
        <string>${PYTHON_BIN}</string>
        <string>-u</string>
        <string>${REPO_DIR}/spotify_tool.py</string>
        <string>watch</string>
    </array>
    <key>WorkingDirectory</key>
    <string>${REPO_DIR}</string>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>ThrottleInterval</key>
    <integer>30</integer>
    <key>StandardOutPath</key>
    <string>${REPO_DIR}/data/watch_service.log</string>
    <key>StandardErrorPath</key>
    <string>${REPO_DIR}/data/watch_service.err.log</string>
</dict>
</plist>
EOF

plutil -lint "$PLIST" >/dev/null
launchctl bootout "gui/${UID_NUM}/${LABEL}" 2>/dev/null || true
sleep 1
launchctl bootstrap "gui/${UID_NUM}" "$PLIST"

echo "Installed and started ${LABEL}"
echo "  Logs: ${REPO_DIR}/data/watch_service.log"
echo "  Data: ${REPO_DIR}/data/watch_history.jsonl"
