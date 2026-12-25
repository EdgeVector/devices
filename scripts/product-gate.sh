#!/usr/bin/env bash
# Product proof for Devices on the LastDB channel under test: add a device on an isolated
# node, read its grant back from the node, then remove it.
set -euo pipefail
test -n "${LASTDB_BIN:-}"
export PATH="$LASTDB_BIN:$PATH"
app_id="$(python3 -c 'import json; print(json.load(open("lastdb-app.json"))["app_id"])')"
out="$(mktemp -d)"
bun install --frozen-lockfile
lastdb dev up --json >/dev/null
trap 'lastdb dev down --delete >/dev/null 2>&1 || true; rm -rf "$out"' EXIT
lastdb dev install owner .
lastdb dev exec owner -- lastdb db create gate-database >/dev/null
run() { lastdb dev exec --as-app "$app_id" owner -- "./bin/$app_id" "$@"; }

# The device code holds a private key: keep it out of the log.
run add --kind browser --name gate-device --database gate-database --json >"$out/add.json"
jq -e '.code | startswith("lastdb-device-v1.")' "$out/add.json" >/dev/null
jq -e '.device.grants | length == 1 and .[0].role == "write"' "$out/add.json" >/dev/null

run show gate-device --json >"$out/show.json"
jq -e '.grants[0].in_force.role == "write"' "$out/show.json" >/dev/null

run remove gate-device --json >"$out/remove.json"
jq -e '.entry_deleted == true' "$out/remove.json" >/dev/null
run list --json >"$out/list.json"
jq -e '.devices | length == 0' "$out/list.json" >/dev/null
echo "devices gate: add, show, remove passed"
