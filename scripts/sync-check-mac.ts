/* The Mac's side of sync-check.sh: an app on the Mac that uses the shared database.
   prepare | put {"key":"text"} | delete <key> | list */
import { connectApp } from '@lastdb/app-sdk';
import manifest from '../lastdb-app.json';

const schema = 'devices/Device';
const socketPath = process.env.LASTDB_SOCKET_PATH;
if (!socketPath) throw new Error('run it with: lastdb dev exec --as-app devices owner');
const db = connectApp({ appId: 'devices', socketPath });
const database = (await db.databasesListAction({ action: 'list' })).databases.find((d) => d.name === 'notes')!.id;

type Row = { hash: string; name: string; revision: string };

async function rows(): Promise<Row[]> {
  const found: Row[] = [];
  let cursor: string | undefined;
  do {
    const { results: [page] } = await db.read({
      reads: [{ kind: 'key_list', database, schema, limit: 64, ...(cursor ? { cursor } : {}) }],
    });
    if (page?.kind !== 'keys') throw new Error(`expected a page of keys, got ${page?.kind}`);
    if (page.keys.length > 0) {
      const { results } = await db.read({
        reads: page.keys.map((key) => ({ kind: 'key' as const, database, schema, key: { hash: String(key.hash) } })),
      });
      for (const result of results) {
        if (result.kind !== 'records') throw new Error(`expected a record, got ${result.kind}`);
        for (const row of result.records) {
          const record = row.record as { node_key: string; name: string };
          found.push({ hash: record.node_key, name: record.name, revision: row.revision });
        }
      }
    }
    cursor = page.next_cursor ?? undefined;
  } while (cursor);
  return found;
}

async function write(mutations: unknown[]): Promise<void> {
  for (let i = 0; i < mutations.length; i += 50) {
    const reply = await db.write({ database, mutations: mutations.slice(i, i + 50) as never });
    if (reply.status !== 'applied') throw new Error(`the write was not applied: ${reply.status}`);
  }
}

const [command, value = ''] = process.argv.slice(2);
if (command === 'prepare') {
  await db.databasesDeclareSchemaAction({ action: 'declare_schema', database, schema: manifest.schemas[0] as never });
} else if (command === 'list') {
  console.log(JSON.stringify(Object.fromEntries((await rows()).map((row) => [row.hash, row.name]))));
} else if (command === 'put' || command === 'delete') {
  const held = new Map((await rows()).map((row) => [row.hash, row.revision]));
  if (command === 'delete') {
    await write([{ schema, op: 'delete', key: { hash: value }, revision: held.get(value) }]);
  } else {
    await write(Object.entries(JSON.parse(value) as Record<string, string>).map(([hash, name]) => {
      const record = { node_key: hash, name, kind: 'mac', created_at_ms: 1, grants: [] };
      const revision = held.get(hash);
      return { schema, key: { hash }, record, ...(revision ? { op: 'replace', revision } : { op: 'create' }) };
    }));
  }
} else {
  throw new Error(`unknown command: ${command}`);
}
