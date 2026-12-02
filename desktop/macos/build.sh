#!/usr/bin/env bash
# Build and install the My Assistants macOS app (WKWebView wrapper around the live site).
set -euo pipefail

ROOT=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$ROOT/../.." && pwd)
BUILD="$ROOT/build"
APP_NAME="My Assistants"
INSTALL_DIR=${1:-/Applications}
mkdir -p "$INSTALL_DIR" 2>/dev/null || true
if [[ ! -w "$INSTALL_DIR" ]]; then
  if mkdir -p "$HOME/Applications" 2>/dev/null && [[ -w "$HOME/Applications" ]]; then
    INSTALL_DIR="$HOME/Applications"
  else
    INSTALL_DIR="$BUILD/Applications"
  fi
fi
APP_DIR="$BUILD/${APP_NAME}.app"

rm -rf "$BUILD"
mkdir -p "$BUILD/icons" "$APP_DIR/Contents/MacOS" "$APP_DIR/Contents/Resources"

MODULE_CACHE="/tmp/myassistant-swift-cache"
mkdir -p "$MODULE_CACHE"

echo "Rendering icons..."
swiftc -O -module-cache-path "$MODULE_CACHE" -framework AppKit "$REPO/desktop/shared/render-icons.swift" -o "$BUILD/render-icons"
"$BUILD/render-icons" --out "$BUILD/icons"

ICONSET="$BUILD/AppIcon.iconset"
mkdir -p "$ICONSET"
# Full-bleed master; macOS applies the squircle mask itself.
master="$BUILD/icons/icon-1024.png"
for spec in 16 32 128 256 512; do
  sips -z "$spec" "$spec" "$master" --out "$ICONSET/icon_${spec}x${spec}.png" >/dev/null
done
sips -z 32 32 "$master" --out "$ICONSET/icon_16x16@2x.png" >/dev/null
sips -z 64 64 "$master" --out "$ICONSET/icon_32x32@2x.png" >/dev/null
sips -z 256 256 "$master" --out "$ICONSET/icon_128x128@2x.png" >/dev/null
sips -z 512 512 "$master" --out "$ICONSET/icon_256x256@2x.png" >/dev/null
cp "$master" "$ICONSET/icon_512x512@2x.png"
iconutil -c icns "$ICONSET" -o "$APP_DIR/Contents/Resources/AppIcon.icns"

echo "Compiling My Assistants..."
swiftc -O -module-cache-path "$MODULE_CACHE" -target arm64-apple-macos13 \
  -framework Cocoa -framework WebKit -framework AVFoundation -framework Speech -framework Vision -framework UserNotifications \
  "$ROOT/Sources/main.swift" \
  "$ROOT/Sources/CompanionService.swift" \
  "$ROOT/Sources/CuaDriver.swift" \
  "$REPO/desktop/shared/AssistantVoiceBridge.swift" \
  "$REPO/desktop/shared/AssistantNotificationBridge.swift" \
  -o "$APP_DIR/Contents/MacOS/MyAssistant"

cp "$ROOT/Info.plist" "$APP_DIR/Contents/Info.plist"
printf 'APPL????' > "$APP_DIR/Contents/PkgInfo"

# Sign with a stable identity when one exists: macOS keeps Screen Recording /
# Accessibility grants across rebuilds only when the designated requirement
# doesn't change. Ad-hoc signatures pin the grant to one exact build (cdhash).
SIGN_IDENTITY=${MYASSISTANTS_SIGN_IDENTITY:-$(security find-identity -v -p codesigning 2>/dev/null | awk -F'"' '/Apple Development|Developer ID Application/ {print $2; exit}')}
if [[ -n "$SIGN_IDENTITY" ]] && codesign --force --deep --sign "$SIGN_IDENTITY" "$APP_DIR" 2>/dev/null; then
  echo "Signed with: $SIGN_IDENTITY"
else
  echo "Signing (ad-hoc)..."
  codesign --force --deep --sign - "$APP_DIR"
fi

DEST="$INSTALL_DIR/${APP_NAME}.app"
mkdir -p "$INSTALL_DIR"
# Replace a previous copy without touching other apps.
if [[ -d "$DEST" ]]; then
  rm -rf "$DEST"
fi
cp -R "$APP_DIR" "$DEST"
# The app was called "My Assistant" before; drop that old copy (same bundle id).
LEGACY="$INSTALL_DIR/My Assistant.app"
if [[ -d "$LEGACY" && "$LEGACY" != "$DEST" ]]; then
  osascript -e 'tell application "System Events" to delete (every login item whose name is "My Assistant")' >/dev/null 2>&1 || true
  rm -rf "$LEGACY"
fi
echo "Installed $DEST"
echo "$DEST"
