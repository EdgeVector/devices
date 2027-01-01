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

# A phone's code is a trial: it holds the key as a seed, its access is not renewed, and
# confirm turns the renewal on.
for expected in Phone "Phone 2"; do
  run add --kind ios --name Phone --next-name --database gate-database --trial-minutes 10 --json >"$out/trial.json"
  jq -e --arg name "$expected" '.device.name == $name and .device.grants[0].renew_until_ms == 0' "$out/trial.json" >/dev/null
done
python3 - "$out/trial.json" <<'PY'
import base64, json, sys
code = json.load(open(sys.argv[1]))["code"].split(".", 1)[1]
body = json.loads(base64.urlsafe_b64decode(code + "=" * (-len(code) % 4)))
if "phrase" in body or len(base64.urlsafe_b64decode(body["seed"] + "=")) != 32:
    raise SystemExit("a phone's code must hold the key as a 32-byte seed and no words")
PY
key="$(jq -r .device.node_key "$out/trial.json")"
run show "$key" --json >"$out/show.json"
jq -e '.grants[0].in_force | .role == "write" and .renew_until_ms == null' "$out/show.json" >/dev/null
run confirm "$key" --renew-days 365 --json >/dev/null
run show "$key" --json >"$out/show.json"
jq -e '.grants[0].in_force.renew_until_ms > (now * 1000)' "$out/show.json" >/dev/null
run confirm "$key" --renew-days 30 --json >/dev/null
run show "$key" --json >"$out/show.json"
jq -e '.grants[0].in_force.renew_until_ms > ((now + 300 * 86400) * 1000)' "$out/show.json" >/dev/null
run list --json >"$out/list.json"
jq -e '[.devices[].state] == ["waiting", "connected"]' "$out/list.json" >/dev/null

echo "devices gate: add, show, remove, trial and confirm passed"
