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
devices confirm "Phone, LastCorp"
devices show "Chrome on the Mac"
devices grant "Chrome on the Mac" --database another-database
devices remove "Chrome on the Mac" --database another-database
devices remove "Chrome on the Mac"
```

## What to know

- **The device code is a secret.** It holds the device's private key: 24 words (a LastDB
  recovery phrase) for a browser, the 32-byte seed for a phone. It is printed once and
  never stored. The list keeps only the public
  node key. A code from `devices grant` carries share links and no key.
- **Only the node that created a database can grant it.** `devices add` refuses a
  database this node received from someone else.
- **Access is a renewing grant.** A grant runs for one period (24 hours by default on the
  node) and the owner's node renews it until `--renew-days` (30) has passed. The main node
  has to be running from time to time for that.
- **A command refuses an option it does not know.** A mistyped `--database` on
  `devices remove` stops with an error and changes nothing. Repeat `--database` to remove
  several databases; without it, `remove` takes the whole device off the list.
- **A code can be a trial.** With `--trial-minutes 10` the access lasts ten minutes and is
  not renewed. `devices confirm` turns the renewal on; without it the access ends by itself
  and the entry leaves the list. An app that shows a code uses this, so a code that nobody
  scanned gives nobody access.
- **Removing stops renewal.** The device stops syncing when the current period ends. What
  it already downloaded stays readable on it.
- **One QR code holds about two databases.** Past that, use the text.

## Device code

`lastdb-device-v1.` followed by base64url of JSON:

```json
{ "v": 1, "name": "Chrome on the Mac", "kind": "browser",
  "phrase": "<24 words, on a browser's code>",
  "seed": "<the same key as 32 bytes in base64url, on a phone's code>",
  "databases": [{ "name": "parti-pull-street", "role": "write", "link": "lastdb-read-v2.…" }] }
```

A reader ignores members it does not know. A code from `devices grant` has neither
`phrase` nor `seed`.

## Extend an app to a phone

The app on the Mac declares `devices` as a dependency and shows the code:

1. `devices add --kind ios --name Phone --next-name --database <chat> --trial-minutes 10 --json`
   gives the code to show as a QR code. Error correction level L keeps it easy to scan.
2. The phone sets itself up from the code, then writes a first record of the app's own. The
   record's `created_by` is the phone's node key, which no other member can fake.
3. When the app sees that record, it runs `devices confirm <node key> --renew-days 365`.

The app on the phone adds this repository as a Swift package and uses `LastDBDevices`. It
has no dependencies: the app connects its own LastDB SDK through the five calls of
`DeviceNode`.

```swift
import LastDBDevices

let code = try DeviceCode(scanned)
let setup = DeviceSetup(code: code, node: myNode) { progress in show(progress) }
let databases = try await setup.run()
```

`run()` tries again after a lost connection. When it throws `NoAccess`, call it again to go
on with the same code.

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
