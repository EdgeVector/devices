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

## Connect your iPhone app to your Mac app

There are two sides. The **host** is the app on the Mac that owns the data. It makes the
phone's node and its permissions, and shows one code. The **device** is the app on the
phone. It takes the code, and that is all it needs. There is no server to run, no account
to make on the phone and no second step.

Both sides are in one Swift package. In Xcode, add `https://github.com/EdgeVector/devices`
at version `0.3.0` or later, and import `LastDBDevices`. It brings the LastDB SDK with it.

**Host (macOS)**

```swift
let code = try await DeviceHost().add(name: "Phone", databases: ["notes"])
Image(code.qrCode!, scale: 1, label: Text("Scan with your phone"))
```

**Device (iOS)**

```swift
let device = LastDBDevice(app: "Notes")

// Each start. It needs no network. Nil means that there is no connection yet.
var databases = try await device.open()

// The first time. DeviceScanner is a camera view.
DeviceScanner { text in Task { databases = try await device.connect(text) } }

// Then read, write and sync. Nothing syncs until you call `sync`: when the app comes to the
// screen, after a write, and on a timer while someone is looking.
try await device.run { db in try db.getRecord(database: id, schema: "notes/Note", hash: key) }
let report = try await device.sync()      // each database: outcome, unsent, more
```

What to know:

- The Mac needs LastDB with the Devices app (`lastdb app install devices`), and the host app
  cannot be sandboxed.
- The iPhone app needs `NSCameraUsageDescription` in its Info.plist. Also accept a pasted
  code: `connect` takes any text.
- `connect` tries again by itself when the network drops. After an error, call it again with
  the same code.
- The code holds a private key. Show it once, and never log it. If nobody scanned it, call
  `DeviceHost().remove(code.nodeKey)`.
- Every record the phone writes has `created_by` set to `code.nodeKey`, so the host can tell
  its devices apart.

**A host in another language** runs the same command and shows `qr_svg` or `code`:

```sh
devices add --kind ios --name Phone --next-name --database notes --renew-days 3650 --json
```

**A code that ends by itself.** Add `--trial-minutes 10` in place of `--renew-days`. The
access then ends after ten minutes unless the host runs `devices confirm <node key>` after
authenticating the phone's arrival.

Swift hosts can use the same temporary grant without changing the existing `add` default:

```swift
let host = DeviceHost()
let code = try await host.add(name: "Phone", databases: ["notes"], trialMinutes: 10)
// Show code once. After authenticating the phone's arrival:
try await host.confirm(code.nodeKey)
```

`host.confirm(code.nodeKey)` requires the 64-character lowercase hex `nodeKey` (not a
display name) and defaults to `renewDays: 3650` (matching `add`). Calling `confirm` again
is idempotent on retry and never shortens an existing longer renewal. Confirm does not
detect a connection; the host must verify arrival before calling it. An unattributed record
or its creator metadata alone does not authenticate its latest writer. The trial limits an
unused code, but the code remains a secret while it is valid.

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

`scripts/sync-check.sh` checks the Swift library on a Mac with LastDB, Bun and Xcode. It connects two phones to a Mac with the library alone. After each step, the Mac and both phones must hold exactly the same records: new, changed and deleted ones, writes at the same time, a phone that was closed, and a phone that wrote without a network. CI runs it on every change.
