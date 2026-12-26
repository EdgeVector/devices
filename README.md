# Devices

A LastDB app that keeps the list of your devices and what each may use.

Every device is its own LastDB node with its own key. It never holds your main identity.
`devices add` makes the device's key on your main node, grants that key the databases the
device is for, and prints one device code, as text and as a QR code. The device takes the
code, becomes that node, and opens the databases. You remove access from the main node.

```sh
devices add --kind browser --name "Chrome on the Mac" --database parti-pull-street
devices add --kind ios --name "Phone, LastCorp" --database lastcorp:read
devices list
devices show "Chrome on the Mac"
devices grant "Chrome on the Mac" --database another-database
devices remove "Chrome on the Mac" --database another-database
devices remove "Chrome on the Mac"
```

## What to know

- **The device code is a secret.** It holds the device's private key (a 24-word LastDB
  recovery phrase). It is printed once and never stored. The list keeps only the public
  node key. A code from `devices grant` carries share links and no key.
- **Only the node that created a database can grant it.** `devices add` refuses a
  database this node received from someone else.
- **Access is a renewing grant.** A grant runs for one period (24 hours by default on the
  node) and the owner's node renews it until `--renew-days` (30) has passed. The main node
  has to be running from time to time for that.
- **A command refuses an option it does not know.** A mistyped `--database` on
  `devices remove` stops with an error and changes nothing. Repeat `--database` to remove
  several databases; without it, `remove` takes the whole device off the list.
- **Removing stops renewal.** The device stops syncing when the current period ends. What
  it already downloaded stays readable on it.
- **One QR code holds about two databases.** Past that, use the text.

## Device code

`lastdb-device-v1.` followed by base64url of JSON:

```json
{ "v": 1, "name": "Chrome on the Mac", "kind": "browser",
  "phrase": "<24 words, absent on a grant-only code>",
  "databases": [{ "name": "parti-pull-street", "role": "write", "link": "lastdb-read-v2.…" }] }
```

A reader ignores members it does not know.

## Storage

The list lives in a database named `devices` that the app creates on first use, schema
`devices/Device`, one record per device keyed by its node key.

## Develop

```sh
bun install
lastdb dev up
lastdb dev install owner .
lastdb dev exec owner -- lastdb db create sample
lastdb dev exec --as-app devices owner -- ./bin/devices add --kind browser --name sample-device --database sample
lastdb dev down
```
