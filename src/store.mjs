// Backd's storage.
//
// Records (apps, payment links, payments, supporters, codes...) live in Postgres, one row per record,
// the standard home for payment data: every change runs in a transaction (all or nothing), rows are
// locked while they change, and the database itself refuses what must never happen (a payment
// edited, a payment recorded twice). Tables and rules: src/schema.mjs.
//  - Live: DATABASE_URL (Neon's free plan, connected through the Vercel project's Storage tab).
//  - Tests and local runs without DATABASE_URL: PGlite, the same Postgres running inside Node, in memory.
// Short-lived things stay in Redis (Upstash, KV_REST_API_URL): rate-limit counters, one-at-a-time
// locks, dashboard sign-in nonces and sessions, the kept secret, and the daily backups.
import crypto from 'crypto';
import { SCHEMA, TABLES } from './schema.mjs';
import { NETWORK } from './solana.mjs';

// ---------- Postgres ----------
// Neon's address says sslmode=require; the driver already checks the certificate fully (verify-full)
// and warns that "require" will mean less in a later version, so ask for verify-full by name.
const strict = url => String(url || '').replace(/([?&]sslmode=)(prefer|require|verify-ca)\b/, '$1verify-full');
const baseUrl = () => strict(process.env.DATABASE_URL || process.env.POSTGRES_URL);
// Real money never shares records with test money. On mainnet Backd uses its own database next to the
// test one (same server, name + "_mainnet", made on first start), or BACKD_MAINNET_DATABASE_URL if set.
// So switching BACKD_NETWORK can never mix test payments, test supporters or test apps into real ones,
// and switching back finds the test records untouched.
export const mainnetDbName = db => `${db}_mainnet`;
const pgUrl = () => {
  if (NETWORK.id !== 'mainnet') return baseUrl();
  if (process.env.BACKD_MAINNET_DATABASE_URL) return strict(process.env.BACKD_MAINNET_DATABASE_URL);
  const b = baseUrl(); if (!b) return '';
  const u = new URL(b);
  u.pathname = '/' + mainnetDbName(decodeURIComponent(u.pathname.slice(1)) || 'postgres');
  return u.toString();
};
// The name of the database in use (never the address: it holds the password). Shown on /health.
export const databaseName = () => { const u = pgUrl(); try { return u ? decodeURIComponent(new URL(u).pathname.slice(1)) : null; } catch { return null; } };
// Makes the mainnet database on first start, through a direct (not pooled) connection when there is one.
async function ensureMainnetDb(pg) {
  if (NETWORK.id !== 'mainnet' || process.env.BACKD_MAINNET_DATABASE_URL) return;
  const name = databaseName();
  if (!/^[A-Za-z0-9_]{1,63}$/.test(name)) throw new Error('mainnet database name must be letters, digits and _ (set BACKD_MAINNET_DATABASE_URL instead)');
  const admin = new pg.Client({ connectionString: strict(process.env.DATABASE_URL_UNPOOLED || process.env.POSTGRES_URL_NON_POOLING || baseUrl()), connectionTimeoutMillis: 15000 });
  await admin.connect();
  try {
    if ((await admin.query('select 1 from pg_database where datname = $1', [name])).rows.length) return;
    await admin.query(`create database "${name}"`).catch(e => { if (e.code !== '42P04') throw e; }); // 42P04: made meanwhile
  } catch (e) {
    throw new Error(`could not make the real-money database "${name}" (${e.code || e.message}). Create it, or set BACKD_MAINNET_DATABASE_URL`);
  } finally { await admin.end().catch(() => {}); }
}
export const usingPostgres = () => !!pgUrl();
// On a host with no disk (Vercel) records can only be kept in the real database.
export const storageReady = () => usingPostgres() || !process.env.VERCEL;
let conn = null; // { query(text, params) -> rows, tx(fn) }

async function connect() {
  if (pgUrl()) {
    const { default: pg } = await import('pg');
    pg.types.setTypeParser(20, v => Number(v));   // bigint (times in ms, micro-USDC): safe as numbers
    await ensureMainnetDb(pg);
    // Limits on waiting, so a database that hangs gives an error instead of holding a request until Vercel stops it (30 s).
    const pool = new pg.Pool({ connectionString: pgUrl(), max: 4, idleTimeoutMillis: 5000, connectionTimeoutMillis: 8000, query_timeout: 10_000 });
    pool.on('error', () => {}); // an idle connection dropped by the server: the next query opens a new one
    // ...and one dropped while it is in use: the query itself fails, and that is handled where it was asked. Without a
    // listener here Node would stop the whole server, and every other request in it.
    pool.on('connect', c => c.on('error', () => {}));
    return {
      query: async (text, params) => (await pool.query(text, params)).rows,
      exec: async text => { await pool.query(text); },
      tx: async fn => {
        const c = await pool.connect(); let bad = false;
        try {
          await c.query('BEGIN');
          const r = await fn(async (text, params) => (await c.query(text, params)).rows);
          await c.query('COMMIT');
          return r;
        } catch (e) {
          // A connection that can't even roll back (cut off, or still busy with a query that hangs) is thrown away, which
          // rolls back by itself; kept, the next request would get a stuck one.
          let t; bad = await Promise.race([c.query('ROLLBACK').then(() => false, () => true), new Promise(r => { t = setTimeout(r, 1000, true); })]);
          clearTimeout(t); throw e;
        } finally { c.release(bad); }
      },
      end: () => pool.end(),
    };
  }
  if (process.env.VERCEL) throw Object.assign(new Error('no database: connect Neon in the Vercel project (Storage tab)'), { noDatabase: true });
  // PGlite has one connection: queue everything so two transactions never interleave.
  const local = '@electric-sql/pglite'; // a dev-only package: named in a variable so hosts don't bundle it
  const { PGlite } = await import(local);
  const dir = process.env.BACKD_PGLITE_DIR ? process.env.BACKD_PGLITE_DIR + (NETWORK.id === 'mainnet' ? '-mainnet' : '') : undefined;
  const lite = new PGlite(dir);
  let line = Promise.resolve();
  const queued = f => { const p = line.then(f, f); line = p.catch(() => {}); return p; };
  return {
    query: (text, params) => queued(async () => (await lite.query(text, params)).rows),
    exec: text => queued(() => lite.exec(text)),
    tx: fn => queued(() => lite.transaction(t => fn(async (text, params) => (await t.query(text, params)).rows))),
    end: () => lite.close(),
  };
}
let schemaDone = null;
async function base() {
  conn ??= connect().catch(e => { conn = null; throw e; });
  const c = await conn;
  schemaDone ??= c.exec(SCHEMA).catch(e => { schemaDone = null; throw e; });
  await schemaDone;
  return c;
}
// One query outside a transaction. Rows come back as plain objects (snake_case columns).
export async function sql(text, params = []) { return (await base()).query(text, params); }
// All-or-nothing: fn(q) runs inside one transaction; q(text, params) -> rows. Retried when Postgres
// picks this transaction to give way to another (deadlock / serialization), so fn may run again:
// keep it free of side effects outside the database (no emails, no chain calls inside).
// Inside fn, use q only (never sql/tx: with PGlite that would wait on itself).
export async function tx(fn) {
  const c = await base();
  for (let i = 0; ; i++) {
    try { return await c.tx(fn); }
    catch (e) {
      if (i < 5 && (e.code === '40001' || e.code === '40P01')) { await new Promise(r => setTimeout(r, 20 + Math.random() * 80)); continue; }
      throw e;
    }
  }
}
// Lets this transaction remove payment rows (the privacy promise and "delete my app"). Every other
// path is refused by the database itself: payments are add-only. Each removal is noted in data_changes.
export async function allowErase(q, reason, counts) {
  await q("select set_config('backd.erase', 'on', true)");
  for (const [tbl, n] of Object.entries(counts ?? {})) if (n) await q('insert into data_changes (at, action, tbl, count, reason) values ($1, $2, $3, $4, $5)', [now(), 'delete', tbl, n, reason]);
}
export async function noteChange(q, action, tbl, count, reason) {
  if (count) await q('insert into data_changes (at, action, tbl, count, reason) values ($1, $2, $3, $4, $5)', [now(), action, tbl, count, reason]);
}

// Rate limits kept in Postgres, for the ones that must hold exactly (codes, sign-ups, pay links).
// Call inside tx(): counts one use of `key` and throws tooMany() when `max` uses already happened in
// `windowMs`. A per-key lock makes two requests at the same moment count one after the other.
export async function hit(q, key, max, windowMs, tooMany) {
  const t = now();
  await q('select pg_advisory_xact_lock(hashtext($1))', [`limit:${key}`]);
  const [{ n }] = await q('select count(*)::int as n from limit_hits where key = $1 and at > $2', [key, t - windowMs]);
  if (n >= max) throw tooMany();
  await q('insert into limit_hits (key, at) values ($1, $2)', [key, t]);
}
export async function hits(qOrSql, key, windowMs) {
  const [{ n }] = await qOrSql('select count(*)::int as n from limit_hits where key = $1 and at > $2', [key, now() - windowMs]);
  return n;
}

// Tests only: empty every table (keeps the schema).
export async function _resetDb() {
  await base();
  await tx(async q => { await q("select set_config('backd.erase', 'on', true)"); await q(`truncate ${TABLES.join(', ')} restart identity`); });
}
export async function _closeDb() { if (conn) { const c = await conn; conn = null; schemaDone = null; await c.end(); } }

// Security events (OWASP logging): wrong keys, rate-limit hits, bad sign-ins. Never an email, code,
// key or raw IP: the caller's IP is kept only as a short keyed hash, enough to see "same source".
// At most 5 notes per kind and source an hour (one Redis counter), so a flood can't fill the table.
export const SECURITY_EVENTS_KEEP_DAYS = 90;
export async function securityEvent(kind, ip, detail = null) {
  try {
    const source = ip ? crypto.createHmac('sha256', process.env.BACKD_SECRET || await keptSecret('backd-secret')).update(`ip:${ip}`).digest('hex').slice(0, 16) : null;
    if (await overLimit(`seclog:${kind}:${source}`, 5, 3600)) return;
    await sql('insert into security_events (at, kind, source, detail) values ($1, $2, $3, $4)', [now(), String(kind).slice(0, 40), source, detail == null ? null : String(detail).slice(0, 80)]);
  } catch { /* logging must never break the request */ }
}

// Plug-in usage log (one row per MCP tool call): see tool_calls in schema.mjs. The caller passes only
// fixed values (a known tool name, an outcome word, a public app id); anything else is dropped here too.
export const TOOL_CALLS_KEEP_DAYS = 30;
export async function toolCall(tool, outcome, ms, app = null) {
  try {
    const t = /^[a-z_]{1,40}$/.test(tool) ? tool : 'unknown', o = /^[a-z_]{1,20}$/.test(outcome) ? outcome : 'unknown';
    const a = /^app_[a-f0-9]{16}$/.test(app ?? '') ? app : null, d = Math.max(0, Math.min(2e9, Math.round(Number(ms) || 0)));
    if (!process.env.BACKD_QUIET) console.log(`mcp tool call: ${t} ${o} ${d}ms${a ? ' ' + a : ''}`);
    await sql('insert into tool_calls (at, tool, outcome, ms, app) values ($1, $2, $3, $4, $5)', [now(), t, o, d, a]);
  } catch { /* logging must never break the request */ }
}

// ---------- Redis over HTTPS (Upstash REST API) ----------
const redisUrl = () => (process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/$/, '');
const redisToken = () => process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
export const usingRedis = () => !!(redisUrl() && redisToken());
// Real money keeps its own Redis keys too (sessions, limits, locks, backups): "<prefix>:mainnet".
export const PREFIX = () => (process.env.BACKD_REDIS_PREFIX || 'backd') + (NETWORK.id === 'mainnet' ? ':mainnet' : '');
// Never waited on for long: REDIS_WAIT_MS (more for a big value, the daily backup). After it didn't answer at all it is
// left alone for a few seconds, so one request that asks several things doesn't wait for each.
export const REDIS_WAIT_MS = 3000, REDIS_REST_MS = 10_000;
let restUntil = 0;
export async function redis(...cmd) {
  if (Date.now() < restUntil) throw new Error('redis: not answering');
  const body = JSON.stringify(cmd), slow = body.length > 1e5 || String(cmd[1]).includes(':backup:');
  let r;
  try { r = await fetch(redisUrl(), { method: 'POST', headers: { Authorization: `Bearer ${redisToken()}` }, body, signal: AbortSignal.timeout(slow ? 15_000 : REDIS_WAIT_MS) }); }
  catch (e) { restUntil = Date.now() + REDIS_REST_MS; throw new Error(`redis: not answering (${e.name})`); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new Error(`redis: ${j.error || r.status}`);
  return j.result;
}

// A random secret made once and kept (Redis live; the local database otherwise).
const memSecrets = new Map();
// Live there is a second, sealed copy in the database: a server that starts while Redis is down, or after Redis lost the
// value, reads that one. Without it every supporter's pass would stop working. Sealed with the Redis token (a setting only
// the server has), so a leaked copy of the database doesn't give the secret away.
const sealKey = () => crypto.hkdfSync('sha256', redisToken(), '', 'backd-kept-secret', 32);
const seal = v => { const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', Buffer.from(sealKey()), iv); const b = Buffer.concat([c.update(v, 'utf8'), c.final()]); return Buffer.concat([iv, c.getAuthTag(), b]).toString('base64'); };
const unseal = s => { try { const b = Buffer.from(s, 'base64'), d = crypto.createDecipheriv('aes-256-gcm', Buffer.from(sealKey()), b.subarray(0, 12)); d.setAuthTag(b.subarray(12, 28)); return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8'); } catch { return null; } };
export async function keptSecret(name) {
  if (memSecrets.has(name)) return memSecrets.get(name);
  const fresh = crypto.randomBytes(48).toString('hex');
  let v;
  if (usingRedis()) {
    const row = `${name}:sealed`, saved = async () => unseal((await sql('select value from kept_secrets where name = $1', [row]))[0]?.value ?? '');
    v = await saved();
    if (!v) { // the first time, or the Redis token changed: from Redis (an error there stops here: never a second secret)
      await redis('SET', `${PREFIX()}:${name}`, fresh, 'NX');
      v = (await redis('GET', `${PREFIX()}:${name}`)) ?? fresh;
      await sql('insert into kept_secrets (name, value) values ($1, $2) on conflict (name) do nothing', [row, seal(v)]);
      const first = await saved(); // two servers starting at once: both use the one that was saved
      if (first) v = first; else await sql('update kept_secrets set value = $2 where name = $1', [row, seal(v)]); // sealed with an old token
    }
  } else {
    await sql('insert into kept_secrets (name, value) values ($1, $2) on conflict (name) do nothing', [name, fresh]);
    v = (await sql('select value from kept_secrets where name = $1', [name]))[0].value;
  }
  memSecrets.set(name, v);
  return v;
}
export const _forgetSecrets = () => memSecrets.clear();
// A value handed to Backd once that must be kept the same way (e.g. Coinbase's webhook secret): written once, never
// overwritten (a second write is ignored), no expiry. JSON.
export async function keepValue(name, value) {
  const v = JSON.stringify(value);
  if (usingRedis()) await redis('SET', `${PREFIX()}:${name}`, v, 'NX');
  else await sql('insert into kept_secrets (name, value) values ($1, $2) on conflict (name) do nothing', [name, v]);
  memSecrets.delete(name);
}
export async function keptValue(name) {
  const v = usingRedis() ? await redis('GET', `${PREFIX()}:${name}`) : (await sql('select value from kept_secrets where name = $1', [name]))[0]?.value;
  return v == null ? null : JSON.parse(v);
}

// A cheap counter for limits that are hit often (every plug-in request): one Redis INCR, not a
// rewrite of the whole data document. Counts per fixed window. True when over `max` in this window.
const memCounts = new Map();
// Redis down (or its free monthly allowance used up): this server counts for itself meanwhile. A limit must never be the
// reason a supporter who paid is turned away. The limits that must hold exactly are in Postgres (hit, above).
const countHere = k => { const n = (memCounts.get(k) ?? 0) + 1; memCounts.set(k, n); if (memCounts.size > 5000) memCounts.clear(); return n; };
export async function overLimit(key, max, windowSec) {
  const bucket = Math.floor(now() / 1e3 / windowSec), k = `${PREFIX()}:rl:${key}:${bucket}`;
  if (!usingRedis()) return countHere(k) > max;
  let n;
  try { n = Number(await redis('INCR', k)); } catch { return countHere(k) > max; }
  if (n === 1) await redis('EXPIRE', k, String(windowSec * 2)).catch(() => {});
  return n > max;
}
// Same window as overLimit, without counting this call: true when `key` is already over `max`.
export async function peekLimit(key, max, windowSec) {
  const bucket = Math.floor(now() / 1e3 / windowSec), k = `${PREFIX()}:rl:${key}:${bucket}`;
  const here = memCounts.get(k) ?? 0, n = usingRedis() ? await redis('GET', k).then(v => Number(v ?? 0), () => here) : here;
  return n >= max;
}
// A count per calendar month (UTC), e.g. payments sent through Coinbase's facilitator, whose free
// allowance is per month. add = 0 only reads it.
export async function monthCount(key, add = 1) {
  const k = `${PREFIX()}:month:${key}:${new Date(now()).toISOString().slice(0, 7)}`;
  if (!usingRedis()) { const n = (memCounts.get(k) ?? 0) + add; memCounts.set(k, n); return n; }
  if (!add) return Number(await redis('GET', k) ?? 0);
  const n = Number(await redis('INCRBY', k, String(add)));
  if (n === add) await redis('EXPIRE', k, String(40 * 86400));
  return n;
}
export const _resetCounts = () => { memCounts.clear(); memLocks.clear(); restUntil = 0; };
// A short lock shared by every server copy (Redis SET NX EX): true for the first caller only, until it
// is released or `ttlSec` passes. Used so one signed payment is never being settled twice at once.
const memLocks = new Map();
export async function lockOnce(key, ttlSec) {
  const k = `${PREFIX()}:lock:${key}`;
  if (!usingRedis()) {
    const until = memLocks.get(k);
    if (until && until > now()) return false;
    memLocks.set(k, now() + ttlSec * 1e3); return true;
  }
  return (await redis('SET', k, '1', 'NX', 'EX', String(ttlSec))) === 'OK';
}
export async function unlock(key) {
  const k = `${PREFIX()}:lock:${key}`;
  if (!usingRedis()) { memLocks.delete(k); return; }
  await redis('DEL', k);
}

// One clock for the whole app, so tests can move time forward (e.g. "31 days later").
let offsetMs = 0;
export const now = () => Date.now() + offsetMs;
export const _travel = ms => { offsetMs += ms; };
export const _resetClock = () => { offsetMs = 0; };

// Small short-lived records outside the main document (one Redis key each, with an expiry):
// dashboard sign-in nonces and sessions. take() reads and deletes in one step (GETDEL), so a
// nonce can be used once only, even when two requests arrive at the same moment.
const memKv = new Map();
const memGet = k => { const e = memKv.get(k); if (!e) return null; if (e.until <= Date.now()) { memKv.delete(k); return null; } return e.v; };
export async function kvSet(key, value, ttlSec) {
  const k = `${PREFIX()}:kv:${key}`, v = JSON.stringify(value);
  if (!usingRedis()) { memKv.set(k, { v, until: Date.now() + ttlSec * 1e3 }); if (memKv.size > 20000) memKv.clear(); return; }
  await redis('SET', k, v, 'EX', String(ttlSec));
}
export async function kvGet(key) {
  const k = `${PREFIX()}:kv:${key}`;
  const v = usingRedis() ? await redis('GET', k) : memGet(k);
  return v == null ? null : JSON.parse(v);
}
export async function kvTake(key) {
  const k = `${PREFIX()}:kv:${key}`;
  let v;
  if (usingRedis()) v = await redis('GETDEL', k);
  else { v = memGet(k); memKv.delete(k); }
  return v == null ? null : JSON.parse(v);
}
export async function kvDel(key) {
  const k = `${PREFIX()}:kv:${key}`;
  if (usingRedis()) await redis('DEL', k); else memKv.delete(k);
}
// The Support button's app info (name, supporter count, minimum) is kept in Redis for a few minutes, so a
// page view doesn't wake the database (Neon's free plan has 100 compute hours a month; a database kept
// awake around the clock would use them up and pause Backd until the next month). Anything that changes
// that info forgets it at once: a new or renewed supporter, a new minimum, a renamed or deleted app.
export const APP_INFO_CACHE_SEC = 600;
export const appInfoKey = appId => /^app_[A-Za-z0-9]{1,32}$/.test(String(appId ?? '')) ? `appinfo:${appId}` : null;
export const forgetAppInfo = appId => appInfoKey(appId) ? kvDel(appInfoKey(appId)).catch(() => {}) : Promise.resolve();
