/* Devices: the list of this owner's devices and what each may use.

   A device is its own LastDB node. `devices add` makes that node's key here, grants the
   key each database the device is for, and shows one device code (text and QR) that the
   device takes to become that node and open those databases. The private key is shown
   once and never stored; the list keeps the public node key and the grants. */
import { connectApp } from '@lastdb/app-sdk';
import manifest from './lastdb-app.json';
import { encode, qr, qrSvg, type CodeDatabase, type DeviceCode } from './src/code.ts';
import { mint } from './src/key.ts';

const APP = manifest.app_id;
const SCHEMA = `${APP}/Device`;
const STORE = 'devices';
const KINDS = ['browser', 'ios'];
const ROLES = ['read', 'write'];
const DAY = 86_400_000;
const MINUTE = 60_000;
/* The longest trial of a code. An unconfirmed entry older than this has no access left. */
const MAX_TRIAL_MINUTES = 60;
/* A trial is not confirmed in its last seconds: a renewal signed after its end would be a
   new grant for a code nobody used in time. */
const TRIAL_MARGIN = 10_000;

const USAGE = `Usage:
  ${APP} add --kind <${KINDS.join('|')}> --name <name> --database <name-or-id>[:read|write] ... [--renew-days 30 | --trial-minutes <1-${MAX_TRIAL_MINUTES}>] [--next-name]
  ${APP} confirm <name-or-node-key> [--renew-days 30]
  ${APP} grant <name> --database <name-or-id>[:read|write] ... [--renew-days 30]
  ${APP} list
  ${APP} show <name>
  ${APP} remove <name> [--database <name-or-id>] ...
  ${APP} --version

Options:
  --json     Print JSON
  --no-qr    Print the device code as text only
  --trial-minutes  Give access for this long only. "confirm" then keeps it renewed; without
             it the access ends by itself and the entry leaves the list
  --next-name  When the name is taken, use "<name> 2" and so on

A database is granted "write" unless ":read" follows its name.
The device code from "add" holds the device's private key. Treat it like a password.`;

interface Grant {
  database: string;
  database_name: string;
  role: string;
  /** Until when this node renews the grant. 0 while the device is on trial. */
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
  add: { names: 0, flags: { '--kind': 'one', '--name': 'one', '--database': 'many', '--renew-days': 'one', '--trial-minutes': 'one', '--next-name': 'switch', '--json': 'switch', '--no-qr': 'switch' } },
  confirm: { names: 1, flags: { '--renew-days': 'one', '--json': 'switch' } },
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

async function byKey(db: Db, home: string, nodeKey: string): Promise<{ device: Device; revision: string } | null> {
  const { results: [page] } = await db.read({
    reads: [{ kind: 'key', database: home, schema: SCHEMA, key: { hash: nodeKey } }],
  });
  if (!page) throw new Error('no reply');
  if (page.kind === 'error') {
    if (page.error.code === 'not_found') return null;
    const err = new Error(page.error.message) as Error & { code?: string };
    err.code = page.error.code;
    throw err;
  }
  if (page.kind !== 'records') throw new Error('expected a page of records');
  const row = page.records[0];
  return row ? { device: row.record as unknown as Device, revision: row.revision } : null;
}

const ROLE_RANK: { [role: string]: number } = { read: 1, submit: 2, write: 3 };
const roleRank = (role: string) => ROLE_RANK[role] ?? 0;
const strongerRole = (a: string, b: string) => (roleRank(b) > roleRank(a) ? b : a);
function strongestRole(first: string, ...rest: string[]): string {
  let best = first;
  for (const role of rest) best = strongerRole(best, role);
  return best;
}
function roleCovers(actual: string, required: string): boolean {
  if (actual === required) return true;
  const ar = roleRank(actual);
  const rr = roleRank(required);
  return ar > 0 && rr > 0 && ar >= rr;
}

function confirmable<T extends { until_ms: number; renew_until_ms?: number | null }>(member: T | undefined, now: number): member is T {
  if (!member) return false;
  return member.renew_until_ms == null ? member.until_ms - TRIAL_MARGIN > now : member.renew_until_ms > now;
}

function isWriteConflict(error: unknown): boolean {
  const code = (error as { code?: string })?.code;
  return code === 'conflict' || code === 'cas_conflict';
}

/* On trial: added with --trial-minutes and not confirmed yet. */
const onTrial = (device: Device) => device.grants.length > 0 && device.grants.every((g) => g.renew_until_ms === 0);
/* Unconfirmed: at least one grant is still on trial (including after a partial confirm). */
const needsConfirm = (device: Device) => device.grants.length > 0 && device.grants.some((g) => g.renew_until_ms === 0);

/* Settle the entries whose trial is long over. A device that still has access was kept by its
   app and stays on the list as connected. Any other entry is a code that nobody used. */
async function sweep(db: Db, home: string, rows: { device: Device; revision: string }[]) {
  const kept: typeof rows = [];
  for (const row of rows) {
    const { device, revision } = row;
    if (!needsConfirm(device) || Date.now() - device.created_at_ms <= MAX_TRIAL_MINUTES * MINUTE) {
      kept.push(row);
      continue;
    }
    const key = { hash: device.node_key };
    try {
      let anyInForce = false;
      const grants = await Promise.all(device.grants.map(async (grant) => {
        const { members } = await db.databasesGrantsAction({ action: 'grants', database: grant.database });
        const member = members.find((m) => m.signer === device.node_key);
        const now = Date.now();
        if (member && member.until_ms > now) anyInForce = true;
        const liveRenew = member?.renew_until_ms != null && member.renew_until_ms > now ? member.renew_until_ms : 0;
        const renew_until_ms = Math.max(0, grant.renew_until_ms, liveRenew);
        const role = member && (liveRenew > 0 || member.until_ms > now) ? strongerRole(grant.role, member.role) : grant.role;
        return { ...grant, role, renew_until_ms };
      }));
      const next: Device = { ...device, grants };
      if (onTrial(next) && !anyInForce) {
        const write = await db.write({ database: home, mutations: [{ schema: SCHEMA, op: 'delete', key, revision }] });
        if (write.status !== 'applied') kept.push(row);
      } else {
        const changed = grants.some(
          (g, i) => g.renew_until_ms !== device.grants[i].renew_until_ms || g.role !== device.grants[i].role,
        );
        if (changed) {
          const write = await db.write({ database: home, mutations: [{ schema: SCHEMA, op: 'replace', key, revision, record: next as never }] });
          if (write.status === 'applied') kept.push({ device: next, revision: write.revisions[0] ?? revision });
          else kept.push(row);
        } else {
          kept.push(row);
        }
      }
    } catch {
      /* another command changed the entry, or a database cannot be asked now; the next one looks again */
      if (!kept.some((other) => other.device.node_key === device.node_key)) kept.push(row);
    }
  }
  return kept;
}

/* Stop access. A key that holds no grant any more needs nothing. */
async function take(db: Db, database: string, key: string) {
  try {
    await db.databasesRemoveMemberAction({ action: 'remove_member', database, grantee: key });
  } catch (error) {
    if ((error as { code?: string }).code !== 'not_found') throw error;
  }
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

async function give(db: Db, key: string, targets: { id: string; name: string | null; role: string }[], term: { renewDays: number } | { trialMinutes: number }) {
  const trial = 'trialMinutes' in term;
  const renew_until_ms = trial ? 0 : Math.ceil(Date.now() + term.renewDays * DAY);
  const length = trial ? { period_ms: term.trialMinutes * MINUTE } : { renew_until_ms };
  const grants: Grant[] = [];
  const links: CodeDatabase[] = [];
  for (const target of targets) {
    await db.databasesGrantAction({ action: 'grant', database: target.id, grantee: key, role: target.role, ...length });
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

function trialMinutes(flags: { [name: string]: string[] }): number | null {
  const given = flags['--trial-minutes']?.[0];
  if (given === undefined) return null;
  if (flags['--renew-days']) throw new Refusal('--trial-minutes and --renew-days do not go together; give --renew-days to confirm');
  const minutes = Number(given);
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_TRIAL_MINUTES) throw new Refusal(`--trial-minutes is a whole number from 1 to ${MAX_TRIAL_MINUTES}`);
  return minutes;
}

/* `name`, or with --next-name the first of "name", "name 2", … that is free. */
function freeName(name: string, taken: Set<string>, next: boolean): string {
  if (!taken.has(name)) return name;
  if (!next) throw new Refusal(`a device is already named ${name}`);
  let n = 2;
  while (taken.has(`${name} ${n}`)) n += 1;
  return `${name} ${n}`;
}

async function show(code: DeviceCode, flags: { [name: string]: string[] }, device: Device, phrase?: string) {
  const token = encode(code);
  if (flags['--json']) {
    console.log(JSON.stringify({ device, code: token, qr_svg: await qrSvg(token), ...(phrase ? { phrase } : {}) }));
    return;
  }
  console.log(`${device.name} (${device.kind})  node ${device.node_key}`);
  for (const grant of device.grants) console.log(`  ${grant.role.padEnd(5)}  ${grant.database_name || grant.database}`);
  console.log('');
  if (!flags['--no-qr']) {
    const picture = await qr(token);
    console.log(picture ?? '(too long for a QR code; use the text below)');
  }
  console.log(phrase
    ? 'Device code. It holds this device\'s private key and is shown once:'
    : 'Device code for the added databases (no key in it):');
  console.log(token);
  if (phrase) {
    console.log('');
    console.log('The same key as 24 words, for a device that takes words only (no databases in them):');
    console.log(phrase);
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
    const asked = flags['--name']?.[0];
    if (!kind || !KINDS.includes(kind)) throw new Refusal(`--kind is one of ${KINDS.join(', ')}`);
    if (!asked) throw new Refusal('give the device a --name');
    const trial = trialMinutes(flags);
    const term = trial === null ? { renewDays: renewDays(flags) } : { trialMinutes: trial };
    const rows = await sweep(db, home, await all(db, home));
    const name = freeName(asked, new Set(rows.map((row) => row.device.name)), !!flags['--next-name']);
    const targets = await wanted(db, flags['--database'], home);
    const key = mint();
    const created_at_ms = Date.now();
    let device: Device;
    let links: CodeDatabase[];
    try {
      const given = await give(db, key.nodeKey, targets, term);
      links = given.links;
      device = { node_key: key.nodeKey, name, kind, created_at_ms, grants: given.grants };
      const write = await db.write({
        database: home,
        mutations: [{ schema: SCHEMA, op: 'create', key: { hash: device.node_key }, record: device as never }],
      });
      if (write.status !== 'applied') throw new Error(`the device list did not take the entry: ${write.status}`);
    } catch (error) {
      /* no code was shown, so nothing can use these grants */
      for (const target of targets) await take(db, target.id, key.nodeKey).catch(() => {});
      throw error;
    }
    /* a phone gets the key itself, which keeps the QR code small enough to scan with ease */
    const secret = kind === 'ios' ? { seed: key.seed } : { phrase: key.phrase };
    await show({ v: 1, name, kind, ...secret, databases: links }, flags, device, key.phrase);
    return;
  }

  /* The app that asked for the device saw it arrive: what was a trial is renewed from now on. */
  if (command === 'confirm') {
    const { device } = await named(db, home, rest[0]);
    const days = renewDays(flags);
    if (device.grants.length === 0) {
      throw new Refusal(`the access of ${device.name} has ended; add the device again`);
    }
    let committed: Device | null = null;
    const required = new Map<string, { until_ms: number; role: string }>();
    try {
      const targetDbs: string[] = [];
      const prechecked = new Map<string, {
        initialRenew: number;
        initialRole: string;
        preRenew: number;
        preUntil: number;
        preRole: string;
      }>();
      for (const grant of device.grants) {
        const { members } = await db.databasesGrantsAction({ action: 'grants', database: grant.database });
        const member = members.find((m) => m.signer === device.node_key);
        const now = Date.now();
        if (!confirmable(member, now)) {
          throw new Refusal(`the access of ${device.name} has ended; add the device again`);
        }
        const prev = prechecked.get(grant.database);
        if (!prev) targetDbs.push(grant.database);
        prechecked.set(grant.database, {
          initialRenew: prev ? Math.max(prev.initialRenew, grant.renew_until_ms) : grant.renew_until_ms,
          initialRole: prev ? strongerRole(prev.initialRole, grant.role) : grant.role,
          preRenew: prev ? Math.max(prev.preRenew, member.renew_until_ms ?? 0) : (member.renew_until_ms ?? 0),
          preUntil: prev ? Math.max(prev.preUntil, member.until_ms) : member.until_ms,
          preRole: prev ? strongerRole(prev.preRole, member.role) : member.role,
        });
      }

      for (const database of targetDbs) {
        const pre = prechecked.get(database)!;
        const latest = await byKey(db, home, device.node_key);
        if (!latest) throw new Refusal(`the access of ${device.name} has ended; add the device again`);
        const homeGrants = latest.device.grants.filter((g) => g.database === database);
        if (homeGrants.length === 0) {
          throw new Refusal(`the access of ${device.name} has ended; add the device again`);
        }
        const homeRenew = Math.max(...homeGrants.map((g) => g.renew_until_ms));
        const homeRole = homeGrants.reduce((best, g) => strongerRole(best, g.role), homeGrants[0].role);

        const { members } = await db.databasesGrantsAction({ action: 'grants', database });
        const member = members.find((m) => m.signer === device.node_key);
        const now = Date.now();
        if (!confirmable(member, now)) {
          throw new Refusal(`the access of ${device.name} has ended; add the device again`);
        }
        const requested_until_ms = Math.ceil(now + days * DAY);
        const target_until_ms = Math.ceil(Math.max(
          requested_until_ms,
          pre.initialRenew,
          homeRenew,
          pre.preRenew,
          pre.preUntil,
          member.renew_until_ms ?? 0,
          member.until_ms,
        ));
        const target_role = strongestRole(
          pre.initialRole,
          homeRole,
          pre.preRole,
          member.role,
        );
        const existing_renew_ms = Math.ceil(Math.max(
          pre.initialRenew,
          homeRenew,
          pre.preRenew,
          member.renew_until_ms ?? 0,
        ));
        required.set(database, { until_ms: existing_renew_ms, role: target_role });
        await db.databasesGrantAction({
          action: 'grant',
          database,
          grantee: device.node_key,
          role: target_role,
          renew_until_ms: target_until_ms,
        });
        required.set(database, { until_ms: target_until_ms, role: target_role });
      }

      for (let attempt = 0; attempt <= 3; attempt += 1) {
        const latest = await byKey(db, home, device.node_key);
        if (!latest) throw new Refusal(`the access of ${device.name} has ended; add the device again`);
        const uniqueDbs = [...new Set(latest.device.grants.map((g) => g.database))];
        if (uniqueDbs.length === 0) {
          throw new Refusal(`the access of ${device.name} has ended; add the device again`);
        }
        let pendingError: Error | null = null;
        for (const database of targetDbs) {
          if (!latest.device.grants.some((g) => g.database === database)) {
            pendingError = new Refusal(`the access of ${device.name} has ended; add the device again`);
            break;
          }
        }
        const observed = new Map<string, { role: string; until_ms: number; renew_until_ms?: number } | undefined>();
        for (const database of uniqueDbs) {
          const { members } = await db.databasesGrantsAction({ action: 'grants', database });
          observed.set(database, members.find((m) => m.signer === device.node_key));
        }
        const now = Date.now();
        let healed = false;
        for (const database of uniqueDbs) {
          const homeGrants = latest.device.grants.filter((g) => g.database === database);
          const homeRenew = Math.max(...homeGrants.map((g) => g.renew_until_ms));
          const homeRole = homeGrants.reduce((best, g) => strongerRole(best, g.role), homeGrants[0].role);
          const member = observed.get(database);
          const req = required.get(database);
          if (!member || member.renew_until_ms == null || member.renew_until_ms <= now) {
            const err = !confirmable(member, now)
              ? new Refusal(`the access of ${device.name} has ended; add the device again`)
              : new Error(`concurrent grant change left unconfirmed access on ${device.name}; run confirm again`);
            if (!pendingError || (!(pendingError instanceof Refusal) && err instanceof Refusal)) {
              pendingError = err;
            }
            continue;
          }
          const floorUntil = Math.ceil(Math.max(req?.until_ms ?? 0, homeRenew));
          const floorRole = strongestRole(homeRole, member.role, ...(req ? [req.role] : []));
          if (
            member.renew_until_ms < floorUntil ||
            !roleCovers(member.role, floorRole) ||
            (req != null && !roleCovers(req.role, floorRole))
          ) {
            if (attempt < 3) {
              const healUntil = Math.ceil(Math.max(floorUntil, member.renew_until_ms, member.until_ms));
              const healRole = strongerRole(floorRole, member.role);
              await db.databasesGrantAction({
                action: 'grant',
                database,
                grantee: device.node_key,
                role: healRole,
                renew_until_ms: healUntil,
              });
              required.set(database, { until_ms: healUntil, role: healRole });
              healed = true;
            } else if (!pendingError) {
              pendingError = new Error(`concurrent grant change shortened access on ${database}`);
            }
          }
        }
        if (pendingError) throw pendingError;
        if (healed) continue;

        const mergedGrants = latest.device.grants.map((grant) => {
          const member = observed.get(grant.database);
          if (member && member.renew_until_ms != null && member.renew_until_ms > now) {
            return {
              ...grant,
              renew_until_ms: Math.ceil(Math.max(grant.renew_until_ms, member.renew_until_ms)),
              role: strongerRole(grant.role, member.role),
            };
          }
          return grant;
        });
        if (mergedGrants.length === 0 || mergedGrants.some((g) => g.renew_until_ms <= 0)) {
          throw new Error(`concurrent grant change left unconfirmed access on ${device.name}; run confirm again`);
        }
        const next: Device = { ...latest.device, grants: mergedGrants };
        try {
          const write = await db.write({
            database: home,
            mutations: [{ schema: SCHEMA, op: 'replace', key: { hash: device.node_key }, revision: latest.revision, record: next as never }],
          });
          if (write.status !== 'applied') throw new Error(`the device list did not take the change: ${write.status}`);
          committed = next;
          break;
        } catch (writeError) {
          if (isWriteConflict(writeError) && attempt < 3) continue;
          throw writeError;
        }
      }
    } catch (error) {
      try {
        for (let attempt = 0; attempt <= 3; attempt += 1) {
          const current = await byKey(db, home, device.node_key);
          if (!current) break;
          const uniqueDbs = [...new Set(current.device.grants.map((g) => g.database))];
          const observed = new Map<string, {
            ok: boolean;
            member?: { role: string; until_ms: number; renew_until_ms?: number };
            now: number;
          }>();
          for (const database of uniqueDbs) {
            try {
              const { members } = await db.databasesGrantsAction({ action: 'grants', database });
              let member = members.find((m) => m.signer === device.node_key);
              let readNow = Date.now();
              const req = required.get(database);
              if (req && member && member.renew_until_ms != null && member.renew_until_ms > readNow) {
                const homeGrants = current.device.grants.filter((g) => g.database === database);
                const homeRenew = Math.max(...homeGrants.map((g) => g.renew_until_ms));
                const homeRole = homeGrants.reduce((best, g) => strongerRole(best, g.role), homeGrants[0].role);
                const floorUntil = Math.ceil(Math.max(req.until_ms, homeRenew));
                const floorRole = strongestRole(req.role, homeRole, member.role);
                if (
                  member.renew_until_ms < floorUntil ||
                  !roleCovers(member.role, floorRole) ||
                  !roleCovers(req.role, floorRole)
                ) {
                  try {
                    const healUntil = Math.ceil(Math.max(floorUntil, member.renew_until_ms, member.until_ms));
                    await db.databasesGrantAction({
                      action: 'grant',
                      database,
                      grantee: device.node_key,
                      role: floorRole,
                      renew_until_ms: healUntil,
                    });
                    required.set(database, { until_ms: healUntil, role: floorRole });
                    const refreshed = await db.databasesGrantsAction({ action: 'grants', database });
                    member = refreshed.members.find((m) => m.signer === device.node_key);
                    readNow = Date.now();
                  } catch {
                    /* best-effort chain floor heal; still reconcile observed state below */
                  }
                }
              }
              observed.set(database, { ok: true, member, now: readNow });
            } catch {
              observed.set(database, { ok: false, now: Date.now() });
            }
          }
          const reconciled: Grant[] = current.device.grants.map((grant) => {
            const obs = observed.get(grant.database);
            /* remove_member sets renew_until_ms <= now; record only active renewals (> now). */
            if (obs?.ok && obs.member && obs.member.renew_until_ms != null && obs.member.renew_until_ms > obs.now) {
              return {
                ...grant,
                renew_until_ms: Math.ceil(Math.max(grant.renew_until_ms, obs.member.renew_until_ms)),
                role: strongerRole(grant.role, obs.member.role),
              };
            }
            return grant;
          });
          const differs = reconciled.some(
            (g, i) => g.renew_until_ms !== current.device.grants[i].renew_until_ms || g.role !== current.device.grants[i].role,
          );
          if (!differs) break;
          try {
            const write = await db.write({
              database: home,
              mutations: [{
                schema: SCHEMA,
                op: 'replace',
                key: { hash: device.node_key },
                revision: current.revision,
                record: { ...current.device, grants: reconciled } as never,
              }],
            });
            if (write.status === 'applied') break;
            break;
          } catch (writeError) {
            if (isWriteConflict(writeError) && attempt < 3) continue;
            break;
          }
        }
      } catch {
        /* never mask the original error */
      }
      throw error;
    }
    if (!committed) throw new Error('the device list did not take the change');
    const renew_until_ms = Math.min(...committed.grants.map((g) => g.renew_until_ms));
    if (flags['--json']) console.log(JSON.stringify({ device: committed, renew_until_ms }));
    else console.log(`${committed.name} is connected. Its access is renewed until ${new Date(renew_until_ms).toISOString()}.`);
    return;
  }

  if (command === 'grant') {
    const { device, revision } = await named(db, home, rest[0]);
    if (needsConfirm(device)) throw new Refusal(`${device.name} has not connected yet; confirm it before you add databases`);
    const targets = await wanted(db, flags['--database'], home);
    const { grants, links } = await give(db, device.node_key, targets, { renewDays: renewDays(flags) });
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
    const devices = (await sweep(db, home, await all(db, home))).map((row) => ({ ...row.device, state: needsConfirm(row.device) ? 'waiting' : 'connected' }));
    if (flags['--json']) console.log(JSON.stringify({ devices }));
    else if (devices.length === 0) console.log('No devices.');
    else {
      for (const device of devices) {
        const what = device.grants.map((g) => `${g.database_name || g.database.slice(0, 8)}:${g.role}`).join(', ') || 'nothing';
        console.log(`${device.name}  ${device.kind}  ${device.node_key.slice(0, 12)}  ${what}${device.state === 'waiting' ? '  (waiting for the device)' : ''}`);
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
    const key = { hash: device.node_key };
    const removedIds = new Set<string>();
    try {
      for (const grant of going) {
        await take(db, grant.database, device.node_key);
        removedIds.add(grant.database);
      }
    } catch (error) {
      if (removedIds.size > 0) {
        const partial: Device = { ...device, grants: device.grants.filter((g) => !removedIds.has(g.database)) };
        await db.write({
          database: home,
          mutations: [{ schema: SCHEMA, op: 'replace', key, revision, record: partial as never }],
        }).catch(() => {});
      }
      throw error;
    }
    const write = only
      ? await db.write({
          database: home,
          mutations: [{ schema: SCHEMA, op: 'replace', key, revision, record: { ...device, grants: device.grants.filter((g) => !going.includes(g)) } as never }],
        })
      : await db.write({ database: home, mutations: [{ schema: SCHEMA, op: 'delete', key, revision }] });
    if (write.status !== 'applied') throw new Error(`the device list did not take the change: ${write.status}`);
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
