// Getting records in and out of the database whole:
//  - importOldRedisData: the one-time move from the old single Redis document into the tables. Runs on
//    the first request after the database is connected. The old document is left in Redis untouched,
//    as a copy of how things were before the move.
//  - dailyBackup: once a day (with the sweep) a copy of every table goes to Redis, a different provider
//    from the database, kept 8 days. On top of that the database itself can rewind up to 6 hours
//    (Neon's free plan). tools/backup.mjs saves a copy to a file, and restores one.
import { sql, tx, now, usingRedis, redis, PREFIX } from './store.mjs';
import { toMicro } from './records.mjs';

const IMPORTED = 'imported_redis_db';
export const BACKUP_KEEP_DAYS = 8;
// Copied in backups and restores. Not copied: limit_hits (short-lived counters) and kept_secrets.
export const BACKUP_TABLES = ['apps', 'pay_links', 'payments', 'supporters', 'rejected', 'codes', 'x402_pending', 'x402_lost',
  'security_events', 'data_changes', 'meta', 'newsletter', 'renew_reminders'];

// ---------- the move from the old single document ----------
const obj = x => (x && typeof x === 'object' ? x : null);
export async function importDocument(q, d) {
  const n = {};
  const put = async (table, row) => {
    const cols = Object.keys(row).filter(k => row[k] !== undefined);
    const vals = cols.map(k => (row[k] !== null && typeof row[k] === 'object' ? JSON.stringify(row[k]) : row[k]));
    const done = await q(`insert into ${table} (${cols.join(', ')}) values (${cols.map((_, i) => `$${i + 1}`).join(', ')}) on conflict do nothing returning 1`, vals);
    n[table] = (n[table] ?? 0) + done.length;
  };
  for (const x of Object.values(d.developers ?? {}).map(obj).filter(Boolean)) await put('apps', {
    app_id: x.appId, name: x.name, wallet: x.wallet, min_micro: toMicro(x.minUsdc ?? 1), api_key_hash: x.apiKeyHash,
    accent: x.accent ?? null, demo: !!x.demo, wallet_proven: !!x.walletProven, created_at: x.createdAt ?? now(),
    key_rotated_at: x.keyRotatedAt ?? null, wallet_changed_at: x.walletChangedAt ?? null });
  for (const r of Object.values(d.requests ?? {}).map(obj).filter(Boolean)) await put('pay_links', {
    reference: r.reference, email: r.email, recipient: r.recipient, mint: r.mint, app: r.app ?? null,
    status: ['pending', 'paid', 'expired'].includes(r.status) ? r.status : 'expired', created_at: r.createdAt ?? now(), expires_at: r.expiresAt ?? 0,
    amount_asked_micro: r.amountAsked != null ? toMicro(r.amountAsked) : null, min_micro: r.minUsdc != null ? toMicro(r.minUsdc) : null,
    claim_hash: r.claimHash ?? null, signature: r.signature ?? null });
  // oldest first, so the log's order (seq) follows the order the payments were made in
  const pays = Object.values(d.payments ?? {}).map(obj).filter(p => p && toMicro(p.amountUsdc) > 0).sort((a, b) => (a.paidAt ?? 0) - (b.paidAt ?? 0));
  for (const p of pays) await put('payments', {
    signature: p.signature, reference: p.reference ?? '', email: p.email ?? null, app: p.app ?? null, via: p.via ?? null,
    amount_micro: toMicro(p.amountUsdc), payer: p.payer ?? null, paid_at: p.paidAt ?? 0, recorded_at: p.paidAt ?? now() });
  for (const [k, s] of Object.entries(d.supporters ?? {})) {
    if (!obj(s) || !s.email) continue;
    const scope = k.endsWith(`:${s.email}`) ? k.slice(0, -(s.email.length + 1)) : (s.app ?? s.developer);
    await put('supporters', { scope, email: s.email, app: s.app ?? null, developer: s.developer ?? '', active_until: s.activeUntil ?? 0, last_payment: s.lastPayment ?? null });
  }
  for (const [sig, r] of Object.entries(d.rejected ?? {})) if (obj(r))
    await put('rejected', { signature: sig, reference: r.reference ?? null, email: r.email ?? null, why: r.why ?? null, at: r.at ?? now() });
  for (const [key, c] of Object.entries(d.codes ?? {})) if (obj(c))
    await put('codes', { key, code_hash: c.codeHash ?? null, expires_at: c.expiresAt ?? null, attempts: c.attempts ?? 0, used: !!c.used, sends: c.sends ?? [], wrong: c.wrong ?? [] });
  for (const [key, list] of Object.entries(d.limits ?? {})) for (const at of Array.isArray(list) ? list : []) await put('limit_hits', { key, at });
  for (const [signature, p] of Object.entries(d.x402pending ?? {})) if (obj(p))
    await put('x402_pending', { signature, app: p.app, email: p.email, micro: String(p.micro), at: p.at ?? now(), bind: p.bind ?? [] });
  for (const [key, o] of Object.entries(d.x402lost ?? {})) if (obj(o))
    await put('x402_lost', { key, app: o.app, email: o.email, micro: String(o.micro), at: o.at ?? now() });
  return n;
}

export async function importOldRedisData() {
  if (!usingRedis()) return null;
  if ((await sql('select 1 from meta where k = $1', [IMPORTED])).length) return null;
  const raw = await redis('GET', `${PREFIX()}:db`);
  return tx(async q => {
    await q('select pg_advisory_xact_lock(727002)'); // one server copy does it; the others wait, then see it done
    if ((await q('select 1 from meta where k = $1', [IMPORTED])).length) return null;
    const counts = raw ? await importDocument(q, JSON.parse(raw)) : {};
    await q('insert into meta (k, v) values ($1, $2)', [IMPORTED, JSON.stringify({ at: now(), counts })]);
    if (Object.keys(counts).length) console.log('moved the old records into the database:', JSON.stringify(counts));
    return counts;
  });
}

// ---------- whole copies ----------
export async function exportAll() {
  const tables = {};
  for (const t of BACKUP_TABLES) tables[t] = await sql(`select * from ${t}`);
  return { format: 'backd-backup-1', at: now(), tables };
}
// Into an empty database only (tools/backup.mjs empties it first when asked to replace).
export async function restoreAll(backup) {
  if (backup?.format !== 'backd-backup-1') throw new Error('not a Backd backup');
  return tx(async q => {
    if ((await q('select 1 from apps where not demo limit 1')).length || (await q('select 1 from payments limit 1')).length) throw new Error('the database is not empty');
    await q('delete from apps where demo'); // Backd makes its demo app at the first visit: the copy's own comes back instead
    const n = {};
    for (const t of BACKUP_TABLES) for (const row of backup.tables[t] ?? []) {
      const cols = Object.keys(row);
      const vals = cols.map(k => (row[k] !== null && typeof row[k] === 'object' ? JSON.stringify(row[k]) : row[k]));
      await q(`insert into ${t} (${cols.join(', ')}) values (${cols.map((_, i) => `$${i + 1}`).join(', ')}) on conflict do nothing`, vals);
      n[t] = (n[t] ?? 0) + 1;
    }
    for (const t of ['payments', 'security_events', 'data_changes'])
      await q(`select setval(pg_get_serial_sequence('${t}', 'seq'), greatest(1, (select coalesce(max(seq), 0) from ${t})))`);
    return n;
  });
}

// Once a day, from the sweep: a copy of every table in Redis, kept BACKUP_KEEP_DAYS days.
export async function dailyBackup() {
  if (!usingRedis()) return null;
  const day = new Date(now()).toISOString().slice(0, 10), key = `${PREFIX()}:backup:${day}`;
  const body = JSON.stringify(await exportAll());
  if (body.length > 9e6) { console.log('backup skipped: too big for one Redis value'); return null; } // Upstash takes up to 10 MB a request
  await redis('SET', key, body, 'EX', String(BACKUP_KEEP_DAYS * 864e2));
  await sql("insert into meta (k, v) values ('last_backup', $1) on conflict (k) do update set v = excluded.v", [String(now())]);
  return { key, bytes: body.length };
}
// When the last daily copy was made (for /health), or null.
export async function lastBackup() { const [r] = await sql("select v from meta where k = 'last_backup'"); return r ? new Date(Number(r.v)).toISOString() : null; }
export async function listBackups() {
  if (!usingRedis()) return [];
  return (await redis('KEYS', `${PREFIX()}:backup:*`)).sort();
}
export async function readBackup(key) { const raw = await redis('GET', key); return raw ? JSON.parse(raw) : null; }
