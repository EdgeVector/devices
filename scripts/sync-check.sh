#!/usr/bin/env bash
# The live check of the Swift library: phones connect to a Mac and stay in sync with it.
# It starts a Mac's LastDB and a relay of its own and deletes them at the end. Run it on a
# Mac with LastDB, Bun and Xcode: scripts/sync-check.sh
set -euo pipefail
cd "$(dirname "$0")/.."
[[ -z "${LASTDB_BIN:-}" ]] || export PATH="$LASTDB_BIN:$PATH"
repo="$PWD"
work="$(mktemp -d)"
bun install --frozen-lockfile
# The iPhone side has to build too; the check itself runs the same code on the Mac.
xcodebuild build -scheme LastDBDevices -destination 'generic/platform=iOS Simulator' \
  -derivedDataPath "$work/ios" -quiet
swift build --package-path swift/SyncCheck
program="$(swift build --package-path swift/SyncCheck --show-bin-path)/SyncCheck"

lastdb dev up --json >"$work/up.json"
trap 'lastdb dev down --delete >/dev/null 2>&1 || true; rm -rf "$work"' EXIT
lastdb dev install owner . >/dev/null
lastdb dev exec owner -- lastdb db create notes >/dev/null
relay="$(jq -r '.relay.url' "$work/up.json")"

for tool in "devices:$repo/bin/devices" "mac:bun scripts/sync-check-mac.ts"; do
  printf '#!/usr/bin/env bash\ncd %q\nexec lastdb dev exec --as-app devices owner -- %s "$@"\n' "$repo" "${tool#*:}" >"$work/${tool%%:*}"
  chmod +x "$work/${tool%%:*}"
done
"$work/mac" prepare
for round in $(seq 1 "${ROUNDS:-1}"); do
  mkdir -p "$work/$round"
  "$program" "$relay" "$work/$round" "$work/devices" "$work/mac"
done
