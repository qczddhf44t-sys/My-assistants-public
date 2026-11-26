#!/usr/bin/env bash
# Install and load the macOS LaunchAgent that automatically refreshes the
# Apple Watch & iPhone apps before the 7-day personal-team profile expires,
# and notifies the user whenever manual action (plugging in / unlocking) is needed.
set -euo pipefail

REPO=$(cd "$(dirname "$0")/.." && pwd)
chmod +x "$REPO/scripts/auto-reinstall-watch.sh"

LABEL="com.example.myassistant.watch-renew"
AGENTS_DIR="$HOME/Library/LaunchAgents"
PLIST="$AGENTS_DIR/$LABEL.plist"
LOG_DIR="$REPO/.local"
mkdir -p "$LOG_DIR"

write_plist() {
  local dest="$1"
  cat > "$dest" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>$REPO/scripts/auto-reinstall-watch.sh</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$REPO</string>
  <key>RunAtLoad</key>
  <true/>
  <key>StartInterval</key>
  <integer>1800</integer>
  <key>StandardOutPath</key>
  <string>$LOG_DIR/launchd-watch-renew.out.log</string>
  <key>StandardErrorPath</key>
  <string>$LOG_DIR/launchd-watch-renew.err.log</string>
</dict>
</plist>
EOF
}

write_plist "$LOG_DIR/$LABEL.plist"
if mkdir -p "$AGENTS_DIR" 2>/dev/null && [[ -w "$AGENTS_DIR" ]]; then
  write_plist "$PLIST"
  launchctl unload "$PLIST" >/dev/null 2>&1 || true
  launchctl load -w "$PLIST" >/dev/null 2>&1 || true
  echo "Installed and loaded LaunchAgent: $PLIST"
else
  echo "Generated LaunchAgent plist at: $LOG_DIR/$LABEL.plist"
fi
