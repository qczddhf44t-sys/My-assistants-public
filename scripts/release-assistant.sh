#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ $# -gt 1 || ( $# -eq 1 && $1 != --install ) ]]; then
  echo "Usage: $0 [--install]" >&2
  exit 2
fi

npm run lint
npm run typecheck
npm test
npm run build

# Compare native sources to the last build successfully installed on both devices.
NATIVE_VERSION=$(git ls-files -c -o --exclude-standard -z -- desktop/ios desktop/shared |
  xargs -0 shasum -a 256 | LC_ALL=C sort | shasum -a 256 | cut -d ' ' -f 1)
INSTALL_RECORD=.local/assistant-native-release

export APP_RELEASE="$(git rev-parse --short HEAD)-$(date -u +%Y%m%dT%H%M%SZ)"
./deploy/oracle-deploy.sh
echo "Server release $APP_RELEASE is live."
if [[ "${1:-}" == --install || $(cat "$INSTALL_RECORD" 2>/dev/null || true) != "$NATIVE_VERSION" ]]; then
  ./desktop/ios/build-and-install.sh
  mkdir -p "$(dirname "$INSTALL_RECORD")"
  printf '%s\n' "$NATIVE_VERSION" > "$INSTALL_RECORD"
fi
