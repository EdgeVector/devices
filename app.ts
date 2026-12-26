/* Devices: the list of this owner's devices and what each may use.

   A device is its own LastDB node. `devices add` makes that node's key here, grants the
   key each database the device is for, and shows one device code (text and QR) that the
   device takes to become that node and open those databases. The private key is shown
   once and never stored; the list keeps the public node key and the grants. */
import { connectApp } from '@lastdb/app-sdk';
import manifest from './lastdb-app.json';
import { encode, qr, type CodeDatabase, type DeviceCode } from './src/code.ts';
import { mint } from './src/key.ts';

const APP = manifest.app_id;
const SCHEMA = `${APP}/Device`;
const STORE = 'devices';
const KINDS = ['browser', 'ios'];
const ROLES = ['read', 'write'];
const DAY = 86_400_000;

const USAGE = `Usage:
  ${APP} add --kind <${KINDS.join('|')}> --name <name> --database <name-or-id>[:read|write] ... [--renew-days 30]
  ${APP} grant <name> --database <name-or-id>[:read|write] ... [--renew-days 30]
  ${APP} list
  ${APP} show <name>
  ${APP} remove <name> [--database <name-or-id>] ...
  ${APP} --version

Options:
  --json     Print JSON
  --no-qr    Print the device code as text only

A database is granted "write" unless ":read" follows its name.
The device code from "add" holds the device's private key. Treat it like a password.`;

interface Grant {
  database: string;
  database_name: string;
  role: string;
  renew_until_ms: number;
}

interface Device {
  node_key: string;
  name: string;
  kind: string;
  created_at_ms: number;
  grants: Grant[];
}

class Refusal extends Error {}

/* What each command takes: how many names, and its flags. A flag either stands alone
   (`switch`), takes one value (`one`), or may be repeated (`many`). */
type FlagKind = 'switch' | 'one' | 'many';
const COMMANDS: { [command: string]: { names: number; flags: { [flag: string]: FlagKind } } } = {
  add: { names: 0, flags: { '--kind': 'one', '--name': 'one', '--database': 'many', '--renew-days': 'one', '--json': 'switch', '--no-qr': 'switch' } },
  grant: { names: 1, flags: { '--database': 'many', '--renew-days': 'one', '--json': 'switch', '--no-qr': 'switch' } },
  list: { names: 0, flags: { '--json': 'switch' } },
  show: { names: 1, flags: { '--json': 'switch' } },
  remove: { names: 1, flags: { '--database': 'many', '--json': 'switch' } },
};

/* Refuses anything the command does not take. A flag that was ignored could turn a narrow
   request into a wide one: `remove X --databse Y` must not remove the whole device. */
function parse(command: string, argv: string[]) {
  const takes = COMMANDS[command];
  const flags: { [name: string]: string[] } = {};
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('-')) {
      rest.push(arg);
      continue;
    }
    const kind = Object.hasOwn(takes.flags, arg) ? takes.flags[arg] : undefined;
    if (!kind) throw new Refusal(`${APP} ${command} has no option ${arg}; it takes ${Object.keys(takes.flags).join(', ')}`);
    if (kind !== 'many' && flags[arg]) throw new Refusal(`${arg} is given twice`);
    if (kind === 'switch') {
      flags[arg] = ['true'];
      continue;
    }
    const value = argv[i + 1];
    if (!value || value.startsWith('--')) throw new Refusal(`${arg} needs a value`);
    (flags[arg] ||= []).push(value);
    i += 1;
  }
  if (rest.length > takes.names) throw new Refusal(`${APP} ${command} does not take "${rest[takes.names]}"; put a name with spaces in quotes`);
  return { flags, rest };
}

function connect() {
  const socketPath = process.env.LASTDB_SOCKET_PATH;
  if (!socketPath || process.env.LASTDB_APP !== APP) {
    throw new Refusal(`Run ${APP} as an installed LastDB app (or through lastdb dev exec --as-app ${APP}).`);
  }
  return connectApp({ appId: APP, socketPath });
}

type Db = ReturnType<typeof connect>;

/* The app keeps its list in a database of its own, made on first use. */
async function store(db: Db): Promise<string> {
  const { databases } = await db.databasesListAction({ action: 'list' });
  let mine = databases.find((d) => d.name === STORE && !d.owner);
  if (!mine) mine = (await db.databasesCreateAction({ action: 'create', name: STORE })).database;
  const listed = await db.databasesSchemasAction({ action: 'schemas', database: mine.id });
  if (!JSON.stringify(listed).includes(`"${SCHEMA}"`)) {
    const declared = manifest.schemas.find((s) => s.name === 'Device');
    if (!declared) throw new Error('the manifest declares no Device schema');
    await db.databasesDeclareSchemaAction({ action: 'declare_schema', database: mine.id, schema: declared });
  }
  return mine.id;
}

async function all(db: Db, home: string): Promise<{ device: Device; revision: string }[]> {
  const found: { device: Device; revision: string }[] = [];
  let cursor: string | undefined;
  do {
    const { results: [page] } = await db.read({
      reads: [{ kind: 'key_list', database: home, schema: SCHEMA, limit: 64, ...(cursor ? { cursor } : {}) }],
    });
    if (!page || page.kind === 'error') throw new Error(page ? `${page.error.code}: ${page.error.message}` : 'no reply');
    if (page.kind !== 'keys') throw new Error('expected a page of keys');
    if (page.keys.length > 0) {
      const { results } = await db.read({
        reads: page.keys.map((key) => ({ kind: 'key' as const, database: home, schema: SCHEMA, key: { hash: String(key.hash) } })),
      });
      for (const result of results) {
        if (result.kind !== 'records') continue;
        for (const row of result.records) found.push({ device: row.record as unknown as Device, revision: row.revision });
      }
    }
    cursor = page.next_cursor ?? undefined;
  } while (cursor);
  return found.sort((a, b) => a.device.created_at_ms - b.device.created_at_ms);
}

async function named(db: Db, home: string, name: string | undefined) {
  if (!name) throw new Refusal('name the device');
  const match = (await all(db, home)).find((row) => row.device.name === name || row.device.node_key === name);
  if (!match) throw new Refusal(`no device is named ${name}`);
  return match;
}

/* `name-or-id[:role]` against the databases this node owns. */
async function wanted(db: Db, specs: string[] | undefined, home: string) {
  if (!specs?.length) throw new Refusal('name at least one database with --database');
  const { databases } = await db.databasesListAction({ action: 'list' });
  return specs.map((spec) => {
    const cut = spec.lastIndexOf(':');
    const tail = cut > 0 ? spec.slice(cut + 1) : '';
    const role = ROLES.includes(tail) ? tail : 'write';
    const which = ROLES.includes(tail) ? spec.slice(0, cut) : spec;
    const row = databases.find((d) => d.id === which || d.name === which);
    if (!row) throw new Refusal(`this node has no database ${which}`);
    if (row.id === home) throw new Refusal('the device list itself is not shared with a device');
    if (!row.may?.grant) throw new Refusal(`this node may not grant access to ${which}; only the node that created a database can`);
    return { id: row.id, name: row.name, role };
  });
}

async function give(db: Db, key: string, targets: { id: string; name: string | null; role: string }[], renewDays: number) {
  const renew_until_ms = Date.now() + renewDays * DAY;
  const grants: Grant[] = [];
  const links: CodeDatabase[] = [];
  for (const target of targets) {
    await db.databasesGrantAction({ action: 'grant', database: target.id, grantee: key, role: target.role, renew_until_ms });
    const { link } = await db.databasesShareLinkAction({ action: 'share_link', database: target.id });
    grants.push({ database: target.id, database_name: target.name ?? '', role: target.role, renew_until_ms });
    links.push({ name: target.name, role: target.role, link });
  }
  return { grants, links };
}

function renewDays(flags: { [name: string]: string[] }): number {
  const days = Number(flags['--renew-days']?.[0] ?? 30);
  if (!Number.isFinite(days) || days <= 0 || days > 3650) throw new Refusal('--renew-days is a number of days from 1 to 3650');
  return days;
}

async function show(code: DeviceCode, flags: { [name: string]: string[] }, device: Device) {
  const token = encode(code);
  if (flags['--json']) {
    console.log(JSON.stringify({ device, code: token, ...(code.phrase ? { phrase: code.phrase } : {}) }));
    return;
  }
  console.log(`${device.name} (${device.kind})  node ${device.node_key}`);
  for (const grant of device.grants) console.log(`  ${grant.role.padEnd(5)}  ${grant.database_name || grant.database}`);
  console.log('');
  if (!flags['--no-qr']) {
    const picture = await qr(token);
    console.log(picture ?? '(too long for a QR code; use the text below)');
  }
  console.log(code.phrase
    ? 'Device code. It holds this device\'s private key and is shown once:'
    : 'Device code for the added databases (no key in it):');
  console.log(token);
  if (code.phrase) {
    console.log('');
    console.log('The same key as 24 words, for a device that takes words only (no databases in them):');
    console.log(code.phrase);
  }
}

async function main() {
  const [command, ...tail] = process.argv.slice(2);
  if (command === '--version') {
    console.log(`${APP} ${manifest.version}`);
    return;
  }
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    console.log(USAGE);
    return;
  }
  if (!Object.hasOwn(COMMANDS, command)) throw new Refusal(USAGE);
  if (tail.includes('--help') || tail.includes('-h')) {
    console.log(USAGE);
    return;
  }
  const { flags, rest } = parse(command, tail);
  const db = connect();
  const home = await store(db);

  if (command === 'add') {
    const kind = flags['--kind']?.[0];
    const name = flags['--name']?.[0];
    if (!kind || !KINDS.includes(kind)) throw new Refusal(`--kind is one of ${KINDS.join(', ')}`);
    if (!name) throw new Refusal('give the device a --name');
    if ((await all(db, home)).some((row) => row.device.name === name)) throw new Refusal(`a device is already named ${name}`);
    const targets = await wanted(db, flags['--database'], home);
    const key = mint();
    const { grants, links } = await give(db, key.nodeKey, targets, renewDays(flags));
    const device: Device = { node_key: key.nodeKey, name, kind, created_at_ms: Date.now(), grants };
    const write = await db.write({
      database: home,
      mutations: [{ schema: SCHEMA, op: 'create', key: { hash: device.node_key }, record: device as never }],
    });
    if (write.status !== 'applied') throw new Error(`the device list did not take the entry: ${write.status}`);
    await show({ v: 1, name, kind, phrase: key.phrase, databases: links }, flags, device);
    return;
  }

  if (command === 'grant') {
    const { device, revision } = await named(db, home, rest[0]);
    const targets = await wanted(db, flags['--database'], home);
    const { grants, links } = await give(db, device.node_key, targets, renewDays(flags));
    const kept = device.grants.filter((old) => !grants.some((fresh) => fresh.database === old.database));
    const next: Device = { ...device, grants: [...kept, ...grants] };
    await db.write({
      database: home,
      mutations: [{ schema: SCHEMA, op: 'replace', key: { hash: device.node_key }, revision, record: next as never }],
    });
    await show({ v: 1, name: device.name, kind: device.kind, node_key: device.node_key, databases: links }, flags, next);
    return;
  }

  if (command === 'list') {
    const devices = (await all(db, home)).map((row) => row.device);
    if (flags['--json']) console.log(JSON.stringify({ devices }));
    else if (devices.length === 0) console.log('No devices.');
    else {
      for (const device of devices) {
        const what = device.grants.map((g) => `${g.database_name || g.database.slice(0, 8)}:${g.role}`).join(', ') || 'nothing';
        console.log(`${device.name}  ${device.kind}  ${device.node_key.slice(0, 12)}  ${what}`);
      }
    }
    return;
  }

  if (command === 'show') {
    const { device } = await named(db, home, rest[0]);
    const live = await Promise.all(device.grants.map(async (grant) => {
      const { members } = await db.databasesGrantsAction({ action: 'grants', database: grant.database });
      const member = members.find((m) => m.signer === device.node_key);
      return { ...grant, in_force: member ? { role: member.role, until_ms: member.until_ms, renew_until_ms: member.renew_until_ms } : null };
    }));
    if (flags['--json']) console.log(JSON.stringify({ device, grants: live }));
    else {
      console.log(`${device.name} (${device.kind})  node ${device.node_key}`);
      console.log(`added ${new Date(device.created_at_ms).toISOString()}`);
      for (const grant of live) {
        const state = grant.in_force
          ? `${grant.in_force.role} until ${new Date(grant.in_force.until_ms).toISOString()}`
          : 'no grant in force';
        console.log(`  ${grant.database_name || grant.database}  ${state}`);
      }
    }
    return;
  }

  if (command === 'remove') {
    const { device, revision } = await named(db, home, rest[0]);
    const only = flags['--database'];
    const on = (which: string) => (g: Grant) => g.database === which || g.database_name === which;
    for (const which of only ?? []) {
      if (!device.grants.some(on(which))) throw new Refusal(`${device.name} has no grant on ${which}`);
    }
    const going = only ? device.grants.filter((g) => only.some((which) => on(which)(g))) : device.grants;
    for (const grant of going) {
      await db.databasesRemoveMemberAction({ action: 'remove_member', database: grant.database, grantee: device.node_key });
    }
    const key = { hash: device.node_key };
    if (only) {
      const next: Device = { ...device, grants: device.grants.filter((g) => !going.includes(g)) };
      await db.write({ database: home, mutations: [{ schema: SCHEMA, op: 'replace', key, revision, record: next as never }] });
    } else {
      await db.write({ database: home, mutations: [{ schema: SCHEMA, op: 'delete', key, revision }] });
    }
    const names = going.map((g) => g.database_name || g.database);
    if (flags['--json']) console.log(JSON.stringify({ removed: device.name, databases: names, entry_deleted: !only }));
    else {
      console.log(`${device.name}: renewal stopped on ${names.join(', ') || 'nothing'}.`);
      console.log('Access ends when the current grant period runs out. What the device already downloaded stays on it.');
    }
  }
}

try {
  await main();
} catch (error) {
  if (error instanceof Refusal) {
    console.error(error.message);
    process.exitCode = 2;
  } else {
    const e = error as { code?: string; message?: string };
    console.error(e?.code ? `${e.code}: ${e.message}` : (e?.message ?? String(error)));
    process.exitCode = 1;
  }
}
