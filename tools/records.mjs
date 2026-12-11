// Looking after Backd's records by hand. Point it at the live database with the Vercel project's settings:
//   DATABASE_URL=...                          (Neon, for everything)
//   KV_REST_API_URL=... KV_REST_API_TOKEN=... (Upstash, for the daily backups)
//
//   node tools/records.mjs counts                  how many rows each table holds
//   node tools/records.mjs security [days]         security events of the last N days (default 7), grouped
//   node tools/records.mjs changes [days]          removals of records (privacy, retention, deleted apps)
//   node tools/records.mjs backups                 the daily backups kept in Redis
//   node tools/records.mjs save <file> [key]       copy the database (or a daily backup) into a file
//   node tools/records.mjs restore <file>          put a saved copy back (only into an empty database)
//
// Rewinding the live database to a moment in the last 6 hours is done in Neon's console (Restore),
// not here. The files this writes hold emails: keep them private and delete them when done.
import fs from 'fs';
import { sql, now, usingPostgres, _closeDb } from '../src/store.mjs';
import { TABLES } from '../src/schema.mjs';
import { exportAll, restoreAll, listBackups, readBackup } from '../src/backup.mjs';

const [cmd, arg, arg2] = process.argv.slice(2);
console.error(`database: ${usingPostgres() ? 'Postgres (DATABASE_URL)' : 'local, in memory'}`);
const since = days => now() - Number(days || 7) * 864e5;
if (cmd === 'counts') {
  for (const t of TABLES) console.log(t.padEnd(16), (await sql(`select count(*)::int as n from ${t}`))[0].n);
} else if (cmd === 'security') {
  const rows = await sql(`select kind, detail, count(*)::int as n, count(distinct source)::int as sources, max(at) as last
    from security_events where at > $1 group by kind, detail order by n desc`, [since(arg)]);
  for (const r of rows) console.log(`${r.kind.padEnd(14)} ${String(r.detail ?? '').padEnd(28)} ${String(r.n).padStart(5)} times from ${r.sources} source(s), last ${new Date(r.last).toISOString()}`);
  if (!rows.length) console.log('nothing noted');
} else if (cmd === 'changes') {
  for (const r of await sql('select * from data_changes where at > $1 order by seq', [since(arg)]))
    console.log(`${new Date(r.at).toISOString()}  ${r.action} ${r.count} from ${r.tbl}: ${r.reason}`);
} else if (cmd === 'backups') {
  for (const k of await listBackups()) console.log(k);
} else if (cmd === 'save' && arg) {
  const copy = arg2 ? await readBackup(arg2) : await exportAll();
  if (!copy) throw new Error('no such backup');
  fs.writeFileSync(arg, JSON.stringify(copy), { mode: 0o600 });
  console.log(`saved ${Object.values(copy.tables).reduce((a, r) => a + r.length, 0)} rows to ${arg}`);
} else if (cmd === 'restore' && arg) {
  console.log(JSON.stringify(await restoreAll(JSON.parse(fs.readFileSync(arg, 'utf8')))));
} else {
  console.log('usage: node tools/records.mjs counts | security [days] | changes [days] | backups | save <file> [backup key] | restore <file>');
}
await _closeDb();
