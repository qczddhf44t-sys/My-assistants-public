#!/usr/bin/env bash
# Automatically reinstall My Assistants on iPhone and Apple Watch before the
# 7-day personal-team provisioning profile expires, or when native sources change.
# If user action is required (e.g., iPhone/Watch disconnected or locked), sends
# a native macOS notification plus a Web Push & in-app assistant notification.
set -euo pipefail

REPO=$(cd "$(dirname "$0")/.." && pwd)
cd "$REPO"

export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:$PATH"
export DEVELOPER_DIR=${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}

STATE_DIR="$REPO/.local"
mkdir -p "$STATE_DIR"
LAST_INSTALL_FILE="$STATE_DIR/watch-last-installed-at"
IOS_LAST_INSTALL_FILE="$STATE_DIR/ios-last-installed-at"
IOS_EXPIRY_FILE="$STATE_DIR/ios-profile-expires-at"
WATCH_EXPIRY_FILE="$STATE_DIR/watch-profile-expires-at"
LAST_NOTIFY_FILE="$STATE_DIR/watch-last-notified-at"
RELEASE_HASH_FILE="$STATE_DIR/assistant-native-release"
IOS_RELEASE_HASH_FILE="$STATE_DIR/ios-native-release"
WATCH_RELEASE_HASH_FILE="$STATE_DIR/watch-native-release"
LOG_FILE="$STATE_DIR/watch-auto-reinstall.log"

# Refresh every 5 days (432,000s) OR whenever either installed provisioning profile
# has fewer than 48 hours (172,800s) remaining before its 7-day expiry.
RENEW_INTERVAL_SEC=${RENEW_INTERVAL_SEC:-432000}
RENEW_BEFORE_EXPIRY_SEC=${RENEW_BEFORE_EXPIRY_SEC:-172800}
# At most one "action required" notification every 12 hours (43,200s).
NOTIFY_COOLDOWN_SEC=${NOTIFY_COOLDOWN_SEC:-43200}

FORCE=0
CHECK_ONLY=0
for arg in "$@"; do
  case "$arg" in
    --force) FORCE=1 ;;
    --check-only) CHECK_ONLY=1 ;;
  esac
done

now_sec=$(date +%s)
last_install=$(cat "$LAST_INSTALL_FILE" 2>/dev/null || echo 0)
[[ "$last_install" =~ ^[0-9]+$ ]] || last_install=0
age_sec=$((now_sec - last_install))

ios_last_install=$(cat "$IOS_LAST_INSTALL_FILE" 2>/dev/null || echo "$last_install")
[[ "$ios_last_install" =~ ^[0-9]+$ ]] || ios_last_install=0
ios_age_sec=$((now_sec - ios_last_install))

ios_expiry=$(cat "$IOS_EXPIRY_FILE" 2>/dev/null || echo 0)
[[ "$ios_expiry" =~ ^[0-9]+$ ]] || ios_expiry=0
watch_expiry=$(cat "$WATCH_EXPIRY_FILE" 2>/dev/null || echo 0)
[[ "$watch_expiry" =~ ^[0-9]+$ ]] || watch_expiry=0

ios_rem=$((ios_expiry - now_sec))
watch_rem=$((watch_expiry - now_sec))

current_hash=$(git ls-files -c -o --exclude-standard -z -- desktop/ios desktop/shared 2>/dev/null |
  xargs -0 shasum -a 256 2>/dev/null | LC_ALL=C sort | shasum -a 256 | cut -d ' ' -f 1 || echo "")
saved_hash=$(cat "$RELEASE_HASH_FILE" 2>/dev/null || echo "")

current_ios_hash=$(git ls-files -c -o --exclude-standard -z -- desktop/ios/MyAssistant desktop/ios/MyAssistant.xcodeproj desktop/shared 2>/dev/null |
  xargs -0 shasum -a 256 2>/dev/null | LC_ALL=C sort | shasum -a 256 | cut -d ' ' -f 1 || echo "")
saved_ios_hash=$(cat "$IOS_RELEASE_HASH_FILE" 2>/dev/null || echo "")

current_watch_hash=$(git ls-files -c -o --exclude-standard -z -- desktop/ios/MyAssistantWatch 2>/dev/null |
  xargs -0 shasum -a 256 2>/dev/null | LC_ALL=C sort | shasum -a 256 | cut -d ' ' -f 1 || echo "")
saved_watch_hash=$(cat "$WATCH_RELEASE_HASH_FILE" 2>/dev/null || echo "")

needs_reinstall=0
needs_ios=0
needs_watch=0
reason=""
if [[ $FORCE -eq 1 ]]; then
  needs_reinstall=1
  needs_ios=1
  needs_watch=1
  reason="forced reinstall"
else
  if [[ -n "$current_ios_hash" && "$current_ios_hash" != "$saved_ios_hash" ]]; then
    needs_reinstall=1
    needs_ios=1
    reason="iPhone native source code updated"
  elif [[ $ios_expiry -eq 0 || $ios_rem -le $RENEW_BEFORE_EXPIRY_SEC ]]; then
    needs_reinstall=1
    needs_ios=1
    if [[ $ios_expiry -eq 0 ]]; then
      reason="iPhone provisioning profile expiration unknown (verifying fresh 7-day profile)"
    elif [[ $ios_rem -le 0 ]]; then
      reason="iPhone provisioning profile expired"
    else
      reason="iPhone provisioning profile expires in $((ios_rem / 3600))h"
    fi
  elif [[ $ios_last_install -eq 0 || $ios_age_sec -ge $RENEW_INTERVAL_SEC ]]; then
    needs_reinstall=1
    needs_ios=1
    reason="scheduled 5-day iPhone renewal before 7-day certificate expiry"
  fi

  if [[ -n "$current_watch_hash" && "$current_watch_hash" != "$saved_watch_hash" ]]; then
    needs_reinstall=1
    needs_watch=1
    [[ -n "$reason" ]] || reason="Apple Watch native source code updated"
  elif [[ $watch_expiry -eq 0 || $watch_rem -le $RENEW_BEFORE_EXPIRY_SEC ]]; then
    needs_reinstall=1
    needs_watch=1
    if [[ -z "$reason" ]]; then
      if [[ $watch_expiry -eq 0 ]]; then
        reason="Watch provisioning profile expiration unknown"
      elif [[ $watch_rem -le 0 ]]; then
        reason="Watch provisioning profile expired"
      else
        reason="Watch provisioning profile expires in $((watch_rem / 3600))h"
      fi
    fi
  elif [[ $last_install -eq 0 || $age_sec -ge $RENEW_INTERVAL_SEC ]]; then
    needs_reinstall=1
    needs_watch=1
    [[ -n "$reason" ]] || reason="scheduled 5-day Watch renewal before 7-day certificate expiry"
  fi
fi

if [[ $needs_reinstall -eq 0 ]]; then
  echo "[watch-autorenew] Up to date (iPhone expires in $((ios_rem / 3600))h, Watch expires in $((watch_rem / 3600))h, hashes match)."
  exit 0
fi

notify_user() {
  local status="$1"
  local message="$2"
  local detail="${3:-}"

  if [[ "$status" == "action_required" ]]; then
    local last_notify
    last_notify=$(cat "$LAST_NOTIFY_FILE" 2>/dev/null || echo 0)
    [[ "$last_notify" =~ ^[0-9]+$ ]] || last_notify=0
    if [[ $FORCE -eq 0 && $((now_sec - last_notify)) -lt $NOTIFY_COOLDOWN_SEC ]]; then
      echo "[watch-autorenew] Action required ($message), notification suppressed by cooldown."
      return 0
    fi
    printf '%s\n' "$now_sec" > "$LAST_NOTIFY_FILE"
  else
    rm -f "$LAST_NOTIFY_FILE"
  fi

  # 1. Native macOS notification center alert
  if command -v osascript >/dev/null 2>&1; then
    local title="My Assistants · Apple Watch"
    if [[ "$status" == "action_required" ]]; then
      title="Apple Watch Reinstall Needs You"
    fi
    osascript -e "display notification $(python3 -c 'import json,sys; print(json.dumps(sys.argv[1]))' "$message") with title $(python3 -c 'import json,sys; print(json.dumps(sys.argv[1]))' "$title") sound name \"Glass\"" >/dev/null 2>&1 || true
  fi

  # 2. Server Web Push & In-App notification (using paired Mac companion credential if available)
  local state_json="$HOME/Library/Application Support/MyAssistant/companion-state.json"
  if [[ -f "$state_json" ]] && command -v python3 >/dev/null 2>&1; then
    python3 - "$state_json" "$status" "$message" "$detail" <<'PY' >/dev/null 2>&1 || true
import json, sys, urllib.request

state_path, status, message, detail = sys.argv[1:5]
try:
    data = json.load(open(state_path))
    creds = data.get("pairedCredentials") or {}
except Exception:
    sys.exit(0)

payload = json.dumps({"status": status, "message": message, "detail": detail}).encode("utf-8")
for origin, rec in creds.items():
    token = rec.get("credential")
    if not origin or not token:
        continue
    req = urllib.request.Request(
        origin.rstrip("/") + "/api/watch/v1/reinstall-notify",
        data=payload,
        headers={"Content-Type": "application/json", "Authorization": f"Bearer {token}"},
        method="POST",
    )
    try:
        urllib.request.urlopen(req, timeout=10).read()
    except Exception:
        pass
PY
  fi
}

echo "[watch-autorenew] Reinstall needed ($reason)."

if [[ ! -d "$DEVELOPER_DIR" ]]; then
  notify_user "action_required" "Xcode is required at $DEVELOPER_DIR to refresh your Apple Watch app." "Missing DEVELOPER_DIR"
  exit 1
fi

DEVICE_JSON=$(mktemp /tmp/watch-devices-XXXXXX.json)
trap 'rm -f "$DEVICE_JSON"' EXIT

if ! xcrun devicectl list devices --json-output "$DEVICE_JSON" >/dev/null 2>&1; then
  notify_user "action_required" "Connect and unlock your iPhone and Apple Watch so My Assistants can reinstall automatically." "devicectl unavailable"
  exit 2
fi

IPHONE_ID=$(python3 "$REPO/desktop/ios/select-device.py" "$DEVICE_JSON" iPhone 2>/dev/null || echo "")
WATCH_ID=$(python3 "$REPO/desktop/ios/select-device.py" "$DEVICE_JSON" Watch 2>/dev/null || echo "")

is_device_reachable() {
  local target_id="$1"
  [[ -n "$target_id" ]] || return 1
  python3 - "$DEVICE_JSON" "$target_id" <<'PY'
import json, sys
data = json.load(open(sys.argv[1]))
target = sys.argv[2]
for item in (data.get("result", {}).get("devices") or data.get("devices") or []):
    ident = str(item.get("identifier") or (item.get("hardwareProperties") or {}).get("udid") or "")
    if ident != target:
        continue
    conn = item.get("connectionProperties") or {}
    transport = str(conn.get("transportType") or "").lower()
    state = str(conn.get("tunnelState") or conn.get("deviceState") or item.get("state") or "").lower()
    if transport in ("wired", "localnetwork") or state in ("connected", "available"):
        sys.exit(0)
    sys.exit(1)
sys.exit(1)
PY
}

if [[ -z "$IPHONE_ID" ]] || ! is_device_reachable "$IPHONE_ID"; then
  notify_user "action_required" "Plug in or wake your iPhone on the same Wi-Fi network and unlock it so My Assistants can refresh your iPhone app." "iPhone not reachable"
  echo "[watch-autorenew] iPhone not currently reachable; waiting to reinstall." >&2
  exit 2
fi

WATCH_REACHABLE=0
if [[ -n "$WATCH_ID" ]] && is_device_reachable "$WATCH_ID"; then
  WATCH_REACHABLE=1
fi

if [[ $CHECK_ONLY -eq 1 ]]; then
  echo "[watch-autorenew] Devices reachable (iPhone=$IPHONE_ID, Watch=${WATCH_ID:-none}, watchReachable=$WATCH_REACHABLE)."
  exit 0
fi

INSTALL_WATCH_FLAG=1
if [[ $WATCH_REACHABLE -eq 0 ]]; then
  if [[ $needs_ios -eq 0 ]]; then
    notify_user "action_required" "Wake and unlock your Apple Watch near your iPhone/Mac so My Assistants can refresh the Watch app." "Apple Watch not reachable"
    echo "[watch-autorenew] iPhone is up to date, Watch not currently reachable; waiting." >&2
    exit 3
  fi
  INSTALL_WATCH_FLAG=0
  echo "[watch-autorenew] Watch not reachable; refreshing iPhone ($IPHONE_ID) now..."
else
  echo "[watch-autorenew] Building and installing on iPhone ($IPHONE_ID) and Watch ($WATCH_ID)..."
fi

if DEVICE_ID="$IPHONE_ID" WATCH_DEVICE_ID="$WATCH_ID" INSTALL_WATCH="$INSTALL_WATCH_FLAG" LAUNCH_APP=0 "$REPO/desktop/ios/build-and-install.sh" >"$LOG_FILE" 2>&1; then
  printf '%s\n' "$now_sec" > "$IOS_LAST_INSTALL_FILE"
  if [[ -n "$current_ios_hash" ]]; then
    printf '%s\n' "$current_ios_hash" > "$IOS_RELEASE_HASH_FILE"
  fi
  if [[ "$INSTALL_WATCH_FLAG" -eq 1 ]]; then
    printf '%s\n' "$now_sec" > "$LAST_INSTALL_FILE"
    if [[ -n "$current_watch_hash" ]]; then
      printf '%s\n' "$current_watch_hash" > "$WATCH_RELEASE_HASH_FILE"
    fi
    if [[ -n "$current_hash" ]]; then
      printf '%s\n' "$current_hash" > "$RELEASE_HASH_FILE"
    fi
    notify_user "installed" "My Assistants was automatically refreshed on your iPhone and Apple Watch."
    echo "[watch-autorenew] Successfully reinstalled iPhone and Apple Watch apps."
    exit 0
  else
    notify_user "installed" "My Assistants was refreshed on your iPhone. Keep your Apple Watch unlocked nearby to refresh the Watch app too."
    echo "[watch-autorenew] Successfully reinstalled iPhone app (Watch pending)."
    exit 0
  fi
else
  tail_err=$(tail -n 8 "$LOG_FILE" 2>/dev/null | tr '\n' ' ' | cut -c 1-240 || echo "build-and-install failed")
  notify_user "action_required" "Unlock your iPhone (and keep it connected) to finish reinstalling My Assistants." "$tail_err"
  echo "[watch-autorenew] Reinstall failed; user notified. See $LOG_FILE" >&2
  exit 4
fi
