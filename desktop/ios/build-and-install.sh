#!/usr/bin/env bash
# Build the iOS My Assistants wrapper and install it on a connected iPhone.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$ROOT/../.." && pwd)
export DEVELOPER_DIR=${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}
TEAM=${DEVELOPMENT_TEAM:-YOUR_TEAM_ID}
DERIVED=${DERIVED_DATA:-"$ROOT/DerivedData"}
# Purge cached personal-team profiles for My Assistants when less than 6 days remain
# so xcodebuild -allowProvisioningUpdates actually mints a fresh 7-day profile from Apple
# instead of reusing an about-to-expire cached profile.
PROFILE_REFRESH_MIN_REMAINING_SEC=${PROFILE_REFRESH_MIN_REMAINING_SEC:-518400}
INSTALL_WATCH=${INSTALL_WATCH:-1}
LAUNCH_APP=${LAUNCH_APP:-0}

if [[ ! -d "$DEVELOPER_DIR" ]]; then
  echo "Full Xcode is not installed at $DEVELOPER_DIR." >&2
  exit 1
fi

profile_expiry_epoch() {
  local profile_path="$1"
  [[ -f "$profile_path" ]] || { echo 0; return; }
  python3 - "$profile_path" <<'PY' 2>/dev/null || echo 0
import plistlib, subprocess, sys
from datetime import datetime, timezone

path = sys.argv[1]
raw = subprocess.check_output(["security", "cms", "-D", "-i", path], stderr=subprocess.DEVNULL)
plist = plistlib.loads(raw)
exp = plist.get("ExpirationDate")
if isinstance(exp, datetime):
    if exp.tzinfo is None:
        exp = exp.replace(tzinfo=timezone.utc)
    print(int(exp.timestamp()))
else:
    print(0)
PY
}

purge_stale_profiles() {
  local min_rem="$PROFILE_REFRESH_MIN_REMAINING_SEC"
  [[ "$min_rem" =~ ^[0-9]+$ ]] && [[ "$min_rem" -gt 0 ]] || return 0
  python3 - "$min_rem" "$DERIVED" <<'PY'
import glob, os, plistlib, subprocess, sys, time
from datetime import datetime, timezone

min_rem = int(sys.argv[1])
derived = sys.argv[2]
now = int(time.time())
targets = {
    "com.example.myassistant",
    "com.example.myassistant.watchkitapp",
}
dirs = [
    os.path.expanduser("~/Library/Developer/Xcode/UserData/Provisioning Profiles"),
    os.path.expanduser("~/Library/MobileDevice/Provisioning Profiles"),
]
purged_any = False
for d in dirs:
    if not os.path.isdir(d):
        continue
    for path in glob.glob(os.path.join(d, "*.mobileprovision")):
        try:
            raw = subprocess.check_output(["security", "cms", "-D", "-i", path], stderr=subprocess.DEVNULL)
            plist = plistlib.loads(raw)
        except Exception:
            continue
        ent = plist.get("Entitlements") or {}
        app_id = str(ent.get("application-identifier") or "")
        bundle_id = app_id.split(".", 1)[1] if "." in app_id else app_id
        if bundle_id not in targets:
            continue
        exp = plist.get("ExpirationDate")
        if not isinstance(exp, datetime):
            continue
        if exp.tzinfo is None:
            exp = exp.replace(tzinfo=timezone.utc)
        rem = int(exp.timestamp()) - now
        if rem < min_rem:
            try:
                os.remove(path)
                purged_any = True
                print(f"Purged stale cached profile for {bundle_id} (expired/expiring at {exp.isoformat()}).")
            except OSError:
                pass

if purged_any:
    for rel in (
        "Build/Products/Debug-iphoneos/My Assistants.app/embedded.mobileprovision",
        "Build/Products/Debug-iphoneos/My Assistants.app/Watch/My Assistants Watch.app/embedded.mobileprovision",
        "Build/Products/Debug-watchos/My Assistants Watch.app/embedded.mobileprovision",
    ):
        p = os.path.join(derived, rel)
        if os.path.exists(p):
            try:
                os.remove(p)
            except OSError:
                pass
PY
}

purge_stale_profiles

echo "Rendering app icon..."
mkdir -p "$ROOT/build/icons"
swiftc -O -framework AppKit "$REPO/desktop/shared/render-icons.swift" -o "$ROOT/build/render-icons"
"$ROOT/build/render-icons" --out "$ROOT/build/icons"
cp "$ROOT/build/icons/icon-1024.png" "$ROOT/MyAssistant/Assets.xcassets/AppIcon.appiconset/icon-1024.png"

DEVICE_JSON=$(mktemp)
trap 'rm -f "$DEVICE_JSON"' EXIT
xcrun devicectl list devices --json-output "$DEVICE_JSON" >/dev/null
DEVICE_ID=${DEVICE_ID:-}
if [[ -z "$DEVICE_ID" ]]; then
  DEVICE_ID=$(python3 "$ROOT/select-device.py" "$DEVICE_JSON")
fi
if [[ -z "$DEVICE_ID" ]]; then
  echo "No physical iPhone is visible to Xcode. Plug it in over USB, unlock it, and trust this computer if asked." >&2
  exit 2
fi
echo "Using device $DEVICE_ID"

echo "Building..."
xcodebuild \
  -project "$ROOT/MyAssistant.xcodeproj" \
  -scheme MyAssistant \
  -configuration Debug \
  -destination "id=$DEVICE_ID" \
  -derivedDataPath "$DERIVED" \
  -allowProvisioningUpdates \
  DEVELOPMENT_TEAM="$TEAM" \
  CODE_SIGN_STYLE=Automatic \
  build

APP="$DERIVED/Build/Products/Debug-iphoneos/My Assistants.app"
if [[ ! -d "$APP" ]]; then
  echo "Build finished, but the .app was not found in $DERIVED." >&2
  exit 1
fi

IOS_EXPIRY=$(profile_expiry_epoch "$APP/embedded.mobileprovision")
echo "Installing ${APP} (profile expires epoch=${IOS_EXPIRY})..."
xcrun devicectl device install app --device "$DEVICE_ID" "$APP"
mkdir -p "$REPO/.local"
date +%s > "$REPO/.local/ios-last-installed-at"
if [[ "$IOS_EXPIRY" -gt 0 ]]; then
  printf '%s\n' "$IOS_EXPIRY" > "$REPO/.local/ios-profile-expires-at"
fi
IOS_HASH=$(git -C "$REPO" ls-files -c -o --exclude-standard -z -- desktop/ios/MyAssistant desktop/ios/MyAssistant.xcodeproj desktop/shared 2>/dev/null |
  xargs -0 shasum -a 256 2>/dev/null | LC_ALL=C sort | shasum -a 256 | cut -d ' ' -f 1 || echo "")
if [[ -n "$IOS_HASH" ]]; then
  printf '%s\n' "$IOS_HASH" > "$REPO/.local/ios-native-release"
fi
if [[ "$LAUNCH_APP" == "1" ]]; then
  echo "Launching..."
  xcrun devicectl device process launch --device "$DEVICE_ID" com.example.myassistant || true
fi
echo "Installed My Assistants on the iPhone."

if [[ "$INSTALL_WATCH" == "0" ]]; then
  exit 0
fi

WATCH_APP="$APP/Watch/My Assistants Watch.app"
if [[ ! -d "$WATCH_APP" ]]; then
  echo "The iPhone build does not contain the Watch app." >&2
  exit 1
fi
WATCH_DEVICE_ID=${WATCH_DEVICE_ID:-$(python3 "$ROOT/select-device.py" "$DEVICE_JSON" Watch)}
if [[ -n "$WATCH_DEVICE_ID" ]]; then
  xcodebuild \
    -project "$ROOT/MyAssistant.xcodeproj" \
    -scheme MyAssistantWatch \
    -configuration Debug \
    -destination "id=$WATCH_DEVICE_ID" \
    -derivedDataPath "$DERIVED" \
    -allowProvisioningUpdates -allowProvisioningDeviceRegistration \
    DEVELOPMENT_TEAM="$TEAM" CODE_SIGN_STYLE=Automatic build
  WATCH_BUILT_APP="$DERIVED/Build/Products/Debug-watchos/My Assistants Watch.app"
  WATCH_EXPIRY=$(profile_expiry_epoch "$WATCH_BUILT_APP/embedded.mobileprovision")
  xcrun devicectl device install app --device "$WATCH_DEVICE_ID" "$WATCH_BUILT_APP"
  mkdir -p "$REPO/.local"
  date +%s > "$REPO/.local/watch-last-installed-at"
  if [[ "$WATCH_EXPIRY" -gt 0 ]]; then
    printf '%s\n' "$WATCH_EXPIRY" > "$REPO/.local/watch-profile-expires-at"
  fi
  WATCH_HASH=$(git -C "$REPO" ls-files -c -o --exclude-standard -z -- desktop/ios/MyAssistantWatch 2>/dev/null |
    xargs -0 shasum -a 256 2>/dev/null | LC_ALL=C sort | shasum -a 256 | cut -d ' ' -f 1 || echo "")
  if [[ -n "$WATCH_HASH" ]]; then
    printf '%s\n' "$WATCH_HASH" > "$REPO/.local/watch-native-release"
  fi
  ALL_HASH=$(git -C "$REPO" ls-files -c -o --exclude-standard -z -- desktop/ios desktop/shared 2>/dev/null |
    xargs -0 shasum -a 256 2>/dev/null | LC_ALL=C sort | shasum -a 256 | cut -d ' ' -f 1 || echo "")
  if [[ -n "$ALL_HASH" ]]; then
    printf '%s\n' "$ALL_HASH" > "$REPO/.local/assistant-native-release"
  fi
  echo "Installed My Assistants on Apple Watch (profile expires epoch=${WATCH_EXPIRY})."
else
  echo "Watch not found by Xcode. Set WATCH_DEVICE_ID or reconnect the Watch and rerun." >&2
  exit 3
fi
