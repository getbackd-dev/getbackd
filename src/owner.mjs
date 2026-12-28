// The owner's numbers: one locked feed with counts and totals for the whole of this Backd, for the person
// who runs it, read by their own tools (hosted Backd's: a private dashboard on the owner's own computer, and a
// morning brief with the weekly numbers).
//
// What it answers: how many apps, supporters and payments there are, how much USDC came in (this week,
// last week, all time, per day for the last two weeks), Backd's own app, plug-in use, and payment problems.
// Counts and totals ONLY: never an email, wallet, key, transaction, app name or amount of one payment.
// Demo apps (the made-up "Acme" on /demo) are left out of every number.
//
// The status note: a small box the owner's own tools write (launch progress, what waits on them, the
// latest brief). It is sealed on the writer's side to the owner's public key (X25519 + AES-256-GCM), so this
// server only ever keeps ciphertext it cannot read; the owner's dashboard opens it on their own computer. Kept 30 days.
//
// Keys: owner keys are random (bo_ + 43 characters) and only their SHA-256 is written here, in
// site.config.mjs OWNER_KEYS ({ '<sha256 hex>': 'read' | 'write' }), so no secret lives in the code or on
// the host. 'read' sees the numbers and the sealed note; 'write' can also replace the note. Wrong keys
// count against the caller like any other secret-key route (same limit, same security log).
import crypto from 'crypto';
import * as SITE from '../site.config.mjs';
import { NETWORK } from './solana.mjs';
import { sql, now, kvGet, kvSet, overLimit } from './store.mjs';
import { AccessError } from './access.mjs';

export const OWNER_ROUTES = new Set(['POST /v1/owner/summary', 'POST /v1/owner/status']);
export const OWNER_PER_HOUR = 120;           // per key: a dashboard asks every few minutes at most
export const SUMMARY_CACHE_SEC = 120;        // numbers kept 2 minutes, so a page left open can't keep the database awake
export const STATUS_KEEP_SEC = 30 * 86400;
export const STATUS_MAX_CHARS = 200_000;     // the sealed note (latest brief + a week of briefs fits easily)
const STATUS_KEY = 'owner:status';
const SUMMARY_KEY = 'owner:summary';

// site.config.mjs OWNER_KEYS, plus BACKD_OWNER_KEYS ("<sha256 hex>:read,<sha256 hex>:write") for copies run elsewhere.
const ownerKeys = () => {
  const k = SITE.OWNER_KEYS && typeof SITE.OWNER_KEYS === 'object' ? { ...SITE.OWNER_KEYS } : {};
  for (const part of String(process.env.BACKD_OWNER_KEYS ?? '').split(',')) {
    const [hex, role] = part.trim().split(':');
    if (hex && role) k[hex.toLowerCase()] = role;
  }
  return k;
};
const sha = s => crypto.createHash('sha256').update(s).digest();
// Where the key arrives: "Authorization: Bearer bo_..." (a dashboard on the owner's computer) or
// "X-Backd-Owner-Key: bo_..." (the Claude cloud environment, where a network secret adds the header outside the
// session, so no session can read the key; it is added to every cloud request to this host, and only these two
// routes look at it). When X-Backd-Owner-Key is present it is the one checked. A "Bearer " in front is tolerated.
export const OWNER_HEADER = 'x-backd-owner-key';
export function ownerKeyFrom(headers) {
  const h = headers ?? {};
  if (h[OWNER_HEADER] === undefined) return String(h.authorization ?? '').trim().replace(/^Bearer\s+/i, '').trim();
  // The cloud's secret form wraps the key (its required Prefix box, maybe a pasted label or quotes): take the
  // bo_ key out of it. Only a whole key counts (nothing key-like right before or after it).
  const v = String(h[OWNER_HEADER]).trim().replace(/^Bearer\s*/i, '');
  const m = /(?:^|[^A-Za-z0-9_-])(bo_[A-Za-z0-9_-]{43})(?![A-Za-z0-9_-])/.exec(v);
  return m ? m[1] : v.trim();
}
// The role of a presented key, or null. Compared in constant time against every listed hash.
export function ownerRoleForKey(key) {
  const m = /^(bo_[A-Za-z0-9_-]{43})$/.exec(String(key ?? ''));
  if (!m) return null;
  const got = sha(m[1]);
  let role = null;
  for (const [hex, r] of Object.entries(ownerKeys())) {
    if (!/^[0-9a-f]{64}$/.test(hex) || (r !== 'read' && r !== 'write')) continue;
    if (crypto.timingSafeEqual(got, Buffer.from(hex, 'hex'))) role = r;
  }
  return role;
}
// Kept for callers that pass the Authorization header itself.
export const ownerRole = authHeader => {
  const m = /^Bearer (.+)$/.exec(String(authHeader ?? ''));
  return m ? ownerRoleForKey(m[1]) : null;
};
export const newOwnerKey = () => {
  const key = 'bo_' + crypto.randomBytes(32).toString('base64url');
  return { key, hash: sha(key).toString('hex') };
};

const micro = n => Number(n ?? 0) / 1e6;
const usdc = n => Math.round(micro(n) * 100) / 100;
// The numbers. tzMinutes: the owner's offset from UTC, so "today" and the daily bars follow their clock.
export async function ownerNumbers({ tzMinutes = 0 } = {}) {
  const t = now(), day = 864e5, wk = t - 7 * day, wk2 = t - 14 * day, d30 = t - 30 * day;
  const off = Math.max(-14 * 60, Math.min(14 * 60, Math.round(Number(tzMinutes) || 0))) * 60e3;
  const realPay = `from payments p where not exists (select 1 from apps d where d.demo and d.app_id = p.app)`;
  const realSup = `from supporters s where not exists (select 1 from apps d where d.demo and d.app_id = s.app)`;
  const [r] = await sql(`select
      (select count(*)::int from apps where not demo) as apps,
      (select count(*)::int from apps where not demo and created_at > $1) as apps_wk,
      (select count(*)::int from apps where not demo and created_at > $2 and created_at <= $1) as apps_prev,
      (select count(distinct app)::int ${realPay} and p.app is not null) as apps_paid,
      (select count(*)::int ${realPay}) as pays,
      (select count(*)::int ${realPay} and p.paid_at > $1) as pays_wk,
      (select count(*)::int ${realPay} and p.paid_at > $2 and p.paid_at <= $1) as pays_prev,
      (select count(*)::int ${realPay} and p.via = 'x402') as pays_agents,
      (select count(*)::int ${realPay} and p.via = 'x402' and p.paid_at > $1) as pays_agents_wk,
      (select coalesce(sum(amount_micro), 0) ${realPay}) as micro,
      (select coalesce(sum(amount_micro), 0) ${realPay} and p.paid_at > $1) as micro_wk,
      (select coalesce(sum(amount_micro), 0) ${realPay} and p.paid_at > $2 and p.paid_at <= $1) as micro_prev,
      (select coalesce(sum(amount_micro), 0) ${realPay} and p.paid_at > $4) as micro_30,
      (select count(*)::int ${realSup} and s.active_until > $3) as sup_active,
      (select count(*)::int ${realSup}) as sup_ever,
      (select count(distinct email)::int ${realSup} and s.active_until > $3) as people_active,
      (select count(*)::int from pay_links l where l.created_at > $1 and not exists (select 1 from apps d where d.demo and d.app_id = l.app)) as links_wk,
      (select count(*)::int from pay_links l where l.created_at > $1 and l.status = 'paid' and not exists (select 1 from apps d where d.demo and d.app_id = l.app)) as links_paid_wk,
      (select count(*)::int from tool_calls where at > $1) as tools_wk,
      (select count(*)::int from tool_calls where at > $2 and at <= $1) as tools_prev,
      (select count(*)::int from tool_calls where at > $1 and outcome <> 'ok') as tools_failed_wk,
      (select count(*)::int from tool_calls where at > $1 and tool = 'backd_register_app' and outcome = 'ok') as setups_wk,
      (select count(*)::int from rejected where at > $5) as rejected_24h,
      (select count(*)::int from x402_pending where at < $6) + (select count(*)::int from x402_lost where at < $6 and not failed) as unfinished`,
    [wk, wk2, t, d30, t - day, t - 15 * 60e3]);
  // USDC in and payments per day, last 14 days on the owner's clock (oldest first, today last)
  const todayStart = Math.floor((t + off) / day) * day - off;
  const from = todayStart - 13 * day;
  const rows = await sql(`select floor((p.paid_at + $2)::numeric / $3)::bigint as d, count(*)::int as n, coalesce(sum(amount_micro), 0) as m
    ${realPay} and p.paid_at >= $1 group by 1`, [from, off, day]);
  const byDay = new Map(rows.map(x => [Number(x.d), x]));
  const days = Array.from({ length: 14 }, (_, i) => {
    const start = from + i * day, k = Math.floor((start + off) / day), x = byDay.get(k);
    return { date: new Date(start + off).toISOString().slice(0, 10), payments: x ? x.n : 0, usdc: x ? usdc(x.m) : 0 };
  });
  const tools = await sql(`select tool, count(*)::int as n from tool_calls where at > $1 group by tool order by n desc limit 12`, [wk]);
  const own = SITE.BACKD_APP_ID ? (await sql(`select
      (select count(*)::int from supporters where app = $1 and active_until > $2) as active,
      (select count(*)::int from payments where app = $1) as pays,
      (select coalesce(sum(amount_micro), 0) from payments where app = $1) as micro`, [SITE.BACKD_APP_ID, t]))[0] : null;
  return {
    apps: { total: r.apps, thisWeek: r.apps_wk, lastWeek: r.apps_prev, withPayments: r.apps_paid },
    supporters: { active: r.sup_active, activePeople: r.people_active, ever: r.sup_ever },
    payments: { total: r.pays, thisWeek: r.pays_wk, lastWeek: r.pays_prev, byAgents: r.pays_agents, byAgentsThisWeek: r.pays_agents_wk },
    usdcIn: { total: usdc(r.micro), thisWeek: usdc(r.micro_wk), lastWeek: usdc(r.micro_prev), last30Days: usdc(r.micro_30) },
    payLinks: { thisWeek: r.links_wk, paidThisWeek: r.links_paid_wk },
    plugin: { callsThisWeek: r.tools_wk, callsLastWeek: r.tools_prev, failedThisWeek: r.tools_failed_wk, setupsThisWeek: r.setups_wk,
      byTool: tools.map(x => ({ tool: x.tool, calls: x.n })) },
    backdItself: own ? { activeSupporters: own.active, payments: own.pays, usdcIn: usdc(own.micro) } : null,
    problems: { rejected24h: r.rejected_24h, unfinished: r.unfinished },
    days,
  };
}

// Says which of the three it was (no key arrived, not shaped like an owner key, not listed), so a setup
// mistake can be told apart from a wrong key. The shape is public (bo_ + 43 characters); keys are 256-bit.
const ownerError = key => new AccessError('bad_api_key', !key ? 'Missing owner key'
  : /^bo_[A-Za-z0-9_-]{43}$/.test(key) ? 'Wrong owner key'
  : `Malformed owner key (${key.includes('bo_') ? 'bo_ found, but not a whole bo_ key of 43 characters after it' : 'no bo_ key in it'})`, 401);
async function ownerGate(req, need) {
  const key = ownerKeyFrom(req.headers);
  const role = ownerRoleForKey(key);
  if (!role) throw ownerError(key);
  if (need === 'write' && role !== 'write') throw new AccessError('read_only_key', 'This owner key can read only', 403);
  const tag = crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);
  if (await overLimit(`owner:${tag}`, OWNER_PER_HOUR, 3600)) throw new AccessError('slow_down', 'Too many requests. Try again later', 429);
  return role;
}

export async function ownerSummary(body, req) {
  await ownerGate(req, 'read');
  const tz = Number.isFinite(Number(body?.tzMinutes)) ? Math.round(Number(body.tzMinutes)) : 0;
  const cacheKey = `${SUMMARY_KEY}:${tz}`;
  let numbers = await kvGet(cacheKey).catch(() => null);
  if (!numbers) { numbers = await ownerNumbers({ tzMinutes: tz }); await kvSet(cacheKey, numbers, SUMMARY_CACHE_SEC).catch(() => {}); }
  const status = await kvGet(STATUS_KEY).catch(() => null);
  return { ok: true, at: now(), network: NETWORK.label, testMoney: NETWORK.testMoney,
    money: NETWORK.testMoney ? 'TEST money (no value)' : 'REAL money', numbers, status };
}

// The sealed note: { v: 1, epk, nonce, box } (base64): the writer's one-time X25519 public key, the AES-GCM nonce
// and the ciphertext with its tag. Only the shape is checked here; the server has no key to open it.
const b64 = (s, min, max) => typeof s === 'string' && s.length >= min && s.length <= max && /^[A-Za-z0-9+/=]+$/.test(s);
export async function ownerStatus(body, req) {
  await ownerGate(req, 'write');
  const s = body?.sealed;
  if (!s || s.v !== 1 || !b64(s.epk, 40, 48) || !b64(s.nonce, 16, 36) || !b64(s.box, 24, STATUS_MAX_CHARS))
    throw new AccessError('bad_status', 'Send { sealed: { v: 1, epk, nonce, box } } (base64, sealed to the owner key)');
  const at = now();
  await kvSet(STATUS_KEY, { v: 1, epk: s.epk, nonce: s.nonce, box: s.box, at }, STATUS_KEEP_SEC);
  return { ok: true, at };
}
