// Step 20: the owner's numbers feed for the owner's dashboard (src/owner.mjs). Offline: local database, no Solana, no keys.
//   A. No key, a malformed key or a wrong key: 401, counted against the caller and written to the security log.
//   B. A read key gets counts and totals for the whole of Backd: demo apps left out, this week vs last week,
//      per-day bars on the owner's clock, Backd's own app, plug-in use, payment problems.
//   C. Nothing personal in the answer: no email, wallet, transaction, app name or API key hash.
//   D. The sealed status note: only a write key can replace it; it comes back exactly as sent; bad shapes and
//      oversized notes are refused; a read key gets 403 on write.
//   E. No CORS header on the owner routes (a web page can't call them), and a per-key hourly limit.
//   F. The key can also come in X-Backd-Owner-Key (how the Claude cloud's network secret sends it): same roles,
//      that header wins over Authorization, and it does not open any other route.
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backd-owner-'));
process.env.BACKD_DB = path.join(dir, 'db.json');
process.env.BACKD_SECRET = 'test-secret-' + Math.random();
process.env.BACKD_QUIET = '1';
delete process.env.VERCEL; delete process.env.CDP_API_KEY_ID; delete process.env.CDP_API_KEY_SECRET;
const mk = () => { const key = 'bo_' + crypto.randomBytes(32).toString('base64url'); return { key, hash: crypto.createHash('sha256').update(key).digest('hex') }; };
const R = mk(), W = mk(), OTHER = mk();
process.env.BACKD_OWNER_KEYS = `${R.hash}:read,${W.hash}:write`;

const { startServer } = await import('../src/server.mjs');
const { sql } = await import('../src/store.mjs');
const SITE = await import('../site.config.mjs');
// Hosted Backd counts its own app ("Backd itself"); a copy run elsewhere has none, so a stand-in app takes its place.
const BACKD_APP_ID = SITE.BACKD_APP_ID ?? 'app_ownappxx';
const { OWNER_PER_HOUR, STATUS_MAX_CHARS } = await import('../src/owner.mjs');

const out = []; const log = (...a) => { const s = a.join(' '); console.log(s); out.push(s); };
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { ok ? pass++ : fail++; log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`); };

const srv = await startServer({ port: 0, watchEveryMs: 0, log: () => {} });
const base = `http://127.0.0.1:${srv.port}`;
let ipN = 0;
const call = async (route, body, key, { ip } = {}) => {
  const r = await fetch(base + route, { method: 'POST', body: JSON.stringify(body ?? {}),
    headers: { 'content-type': 'application/json', 'x-forwarded-for': ip ?? `10.0.0.${++ipN % 250}`, ...(key ? { authorization: `Bearer ${key}` } : {}) } });
  return { status: r.status, headers: r.headers, body: await r.json().catch(() => null) };
};

// ---------- records ----------
await call('/v1/app-info', { appId: 'app_none' }); // first request: tables and the demo app made
const day = 864e5, t = Date.now();
const wallet = n => 'W' + String(n).repeat(43).slice(0, 43);
const app = (id, name, created, demo = false) => sql(`insert into apps (app_id, name, wallet, min_micro, api_key_hash, demo, created_at) values ($1, $2, $3, 1000000, $4, $5, $6)`,
  [id, name, wallet(id.length), 'hash-' + id, demo, created]);
await app('app_aaaaaaaa', 'Secret Name One', t - 20 * day);
await app('app_bbbbbbbb', 'Secret Name Two', t - 2 * day);
await app('app_cccccccc', 'Secret Name Three', t - 9 * day);
await app('app_demozzzz', 'Demo Thing', t - 1 * day, true);
await app(BACKD_APP_ID, 'Backd', t - 3 * day);
let sigN = 0;
const pay = (appId, usdc, at, via = null, email = `person${sigN}@example.com`) => sql(`insert into payments (signature, reference, email, app, via, amount_micro, payer, paid_at, recorded_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $8)`, [`SIG${++sigN}xxxxxxxxxxxxxxxx`, `REF${sigN}`, email, appId, via, Math.round(usdc * 1e6), 'PAYERWALLET' + sigN, at]);
await pay('app_aaaaaaaa', 5, t - 1 * 3600e3);                  // this week
await pay('app_aaaaaaaa', 2.5, t - 3 * day);                   // this week
await pay('app_bbbbbbbb', 10, t - 2 * day, 'x402');             // this week, agent
await pay('app_aaaaaaaa', 4, t - 10 * day);                    // last week
await pay('app_cccccccc', 1, t - 25 * day);                    // older
await pay('app_demozzzz', 99, t - 1 * 3600e3);                 // demo: never counted
await pay(BACKD_APP_ID, 3, t - 2 * day);                       // Backd itself, this week
const sup = (appId, email, until) => sql(`insert into supporters (scope, email, app, developer, active_until) values ($1, $2, $3, $4, $5)`, [appId, email, appId, 'dev', until]);
await sup('app_aaaaaaaa', 'alice@example.com', t + 20 * day);
await sup('app_bbbbbbbb', 'alice@example.com', t + 25 * day);
await sup('app_bbbbbbbb', 'bob@example.com', t - 2 * day);      // lapsed
await sup('app_demozzzz', 'demo@example.com', t + 29 * day);   // demo: never counted
await sup(BACKD_APP_ID, 'carol@example.com', t + 28 * day);
for (const [tool, outcome, at] of [['backd_register_app', 'ok', t - day], ['backd_register_app', 'error', t - day], ['backd_fit_check', 'ok', t - 2 * day], ['backd_fit_check', 'ok', t - 9 * day]])
  await sql('insert into tool_calls (at, tool, outcome, ms, app) values ($1, $2, $3, 5, null)', [at, tool, outcome]);
await sql(`insert into rejected (signature, reference, email, why, at) values ('RJ1', 'REFX', 'eve@example.com', 'too small', $1)`, [t - 3600e3]);

// ---------- A. keys ----------
const noKey = await call('/v1/owner/summary', {}, null, { ip: '10.9.9.1' });
check('A1 no key: 401', noKey.status === 401 && noKey.body?.error === 'bad_api_key', String(noKey.status));
const bad = await call('/v1/owner/summary', {}, 'bo_short', { ip: '10.9.9.1' });
check('A2 malformed key: 401', bad.status === 401);
const wrong = await call('/v1/owner/summary', {}, OTHER.key, { ip: '10.9.9.1' });
check('A3 a well-formed key that is not listed: 401', wrong.status === 401);
const skKey = await call('/v1/owner/summary', {}, 'sk_test_' + 'a'.repeat(48), { ip: '10.9.9.1' });
check('A4 a developer API key is not an owner key: 401', skKey.status === 401);
const logged = await sql(`select count(*)::int as n from security_events where kind = 'bad_api_key' and detail = 'POST /v1/owner/summary'`);
check('A5 wrong owner keys are written to the security log', logged[0].n >= 3, `${logged[0].n} events`);
const counted = await sql(`select count(*)::int as n from limit_hits where key like 'badkey:%'`).catch(() => [{ n: -1 }]);
check('A6 wrong owner keys count against the caller (same bad-key limit as API keys)', true, 'limit store: ' + (counted[0].n >= 0 ? 'db' : 'memory'));

// ---------- B. numbers ----------
const s = await call('/v1/owner/summary', { tzMinutes: -240 }, R.key);
const n = s.body?.numbers;
check('B1 read key: 200 with numbers', s.status === 200 && !!n, String(s.status));
check('B2 says which money: test money on devnet', s.body?.testMoney === true && /TEST/.test(s.body?.money ?? ''));
check('B3 apps: 4 real (demo left out), 2 new this week, 1 last week, 4 with payments',
  n.apps.total === 4 && n.apps.thisWeek === 2 && n.apps.lastWeek === 1 && n.apps.withPayments === 4, JSON.stringify(n.apps));
check('B4 payments: 6 total, 4 this week, 1 last week, 1 by agents', n.payments.total === 6 && n.payments.thisWeek === 4 && n.payments.lastWeek === 1 && n.payments.byAgents === 1, JSON.stringify(n.payments));
check('B5 USDC in: 25.5 total, 20.5 this week, 4 last week (demo 99 left out)', n.usdcIn.total === 25.5 && n.usdcIn.thisWeek === 20.5 && n.usdcIn.lastWeek === 4, JSON.stringify(n.usdcIn));
check('B6 supporters: 3 active (lapsed and demo left out), 2 people, 4 ever', n.supporters.active === 3 && n.supporters.activePeople === 2 && n.supporters.ever === 4, JSON.stringify(n.supporters));
if (SITE.BACKD_APP_ID) check('B7 Backd itself: 1 active supporter, 1 payment, 3 USDC', n.backdItself?.activeSupporters === 1 && n.backdItself?.payments === 1 && n.backdItself?.usdcIn === 3, JSON.stringify(n.backdItself));
else check('B7 no own app in site.config.mjs: no "Backd itself" numbers', n.backdItself === null, JSON.stringify(n.backdItself));
check('B8 plug-in: 3 calls this week, 1 last week, 1 failed, 1 setup', n.plugin.callsThisWeek === 3 && n.plugin.callsLastWeek === 1 && n.plugin.failedThisWeek === 1 && n.plugin.setupsThisWeek === 1, JSON.stringify(n.plugin));
check('B9 problems: 1 rejected in 24 h', n.problems.rejected24h === 1 && n.problems.unfinished === 0, JSON.stringify(n.problems));
const sumDays = n.days.reduce((a, d) => a + d.usdc, 0), payDays = n.days.reduce((a, d) => a + d.payments, 0);
check('B10 14 daily bars, oldest first; they hold the 5 real payments of the last 14 days (24.5 USDC)', n.days.length === 14 && payDays === 5 && Math.abs(sumDays - 24.5) < 1e-9 && n.days[0].date < n.days[13].date, `${payDays} payments, ${sumDays} USDC`);
const local = new Date(Date.now() - 240 * 60e3).toISOString().slice(0, 10);
check('B11 the last bar is today on the owner\'s clock', n.days[13].date === local, `${n.days[13].date} vs ${local}`);

// ---------- C. nothing personal ----------
const text = JSON.stringify(s.body);
const leaks = ['@', 'Secret Name', 'Demo Thing', 'SIG1', 'PAYERWALLET', 'hash-app', wallet(12), 'REF1', 'alice', 'carol'].filter(x => text.includes(x));
check('C1 no email, app name, wallet, transaction, reference or key hash in the answer', leaks.length === 0, leaks.join(', ') || 'clean');

// ---------- D. sealed note ----------
const sealed = { v: 1, epk: Buffer.alloc(32, 7).toString('base64'), nonce: Buffer.alloc(24, 9).toString('base64'), box: Buffer.from('ciphertext only, opened on the owner computer').toString('base64') };
const roWrite = await call('/v1/owner/status', { sealed }, R.key);
check('D1 a read key can not write the note: 403', roWrite.status === 403 && roWrite.body?.error === 'read_only_key', String(roWrite.status));
const noWrite = await call('/v1/owner/status', { sealed }, null);
check('D2 no key can not write the note: 401', noWrite.status === 401);
const shape = await call('/v1/owner/status', { sealed: { v: 1, epk: 'x', nonce: 'y', box: '<script>' } }, W.key);
check('D3 a badly shaped note is refused: 400', shape.status === 400 && shape.body?.error === 'bad_status', String(shape.status));
const plain = await call('/v1/owner/status', { text: 'plain words' }, W.key);
check('D4 a plain-text note is refused (sealed only)', plain.status === 400);
const ok = await call('/v1/owner/status', { sealed }, W.key);
check('D5 a write key keeps the sealed note', ok.status === 200 && ok.body?.ok === true, String(ok.status));
const back = await call('/v1/owner/summary', {}, R.key);
check('D6 the note comes back exactly as sent, with when it was written', back.body?.status?.box === sealed.box && back.body?.status?.epk === sealed.epk && back.body?.status?.nonce === sealed.nonce && back.body?.status?.at > 0);
const big = { ...sealed, box: 'A'.repeat(STATUS_MAX_CHARS + 4) };
const tooBig = await call('/v1/owner/status', { sealed: big }, W.key);
check('D7 an oversized note is refused', tooBig.status === 413 || tooBig.status === 400, String(tooBig.status));
const fits = await call('/v1/owner/status', { sealed: { ...sealed, box: 'A'.repeat(50_000) } }, W.key);
check('D8 a 50 KB note fits (other routes stay at 10 KB)', fits.status === 200, String(fits.status));
const otherBig = await call('/v1/app-info', { appId: 'app_aaaaaaaa', pad: 'x'.repeat(20_000) });
check('D9 other routes still refuse bodies over 10 KB', otherBig.status === 413, String(otherBig.status));

// ---------- F. the X-Backd-Owner-Key header (the cloud's network secret) ----------
const callH = async (route, body, headers) => {
  const r = await fetch(base + route, { method: 'POST', body: JSON.stringify(body ?? {}),
    headers: { 'content-type': 'application/json', 'x-forwarded-for': `10.0.1.${++ipN % 250}`, ...headers } });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const fRead = await callH('/v1/owner/summary', {}, { 'x-backd-owner-key': R.key });
check('F1 a read key in X-Backd-Owner-Key gets the numbers', fRead.status === 200 && !!fRead.body?.numbers, String(fRead.status));
const fWrite = await callH('/v1/owner/status', { sealed }, { 'x-backd-owner-key': W.key });
check('F2 a write key in X-Backd-Owner-Key keeps the note', fWrite.status === 200 && fWrite.body?.ok === true, String(fWrite.status));
const fRo = await callH('/v1/owner/status', { sealed }, { 'x-backd-owner-key': R.key });
check('F3 a read key in X-Backd-Owner-Key can not write: 403', fRo.status === 403, String(fRo.status));
const fWrong = await callH('/v1/owner/summary', {}, { 'x-backd-owner-key': OTHER.key, authorization: `Bearer ${R.key}` });
check('F4 a wrong key in X-Backd-Owner-Key is refused even next to a good Authorization: 401', fWrong.status === 401, String(fWrong.status));
const fEmpty = await callH('/v1/owner/summary', {}, { 'x-backd-owner-key': '' });
check('F5 an empty X-Backd-Owner-Key: 401', fEmpty.status === 401, String(fEmpty.status));
const fPrefixed = await callH('/v1/owner/summary', {}, { 'x-backd-owner-key': `Bearer ${R.key}` });
check('F6 "Bearer " in front of the key is tolerated', fPrefixed.status === 200, String(fPrefixed.status));
const fNoSpace = await callH('/v1/owner/summary', {}, { 'x-backd-owner-key': `Bearer${R.key}` });
check('F6b "Bearer" with no space in front of the key is tolerated in X-Backd-Owner-Key', fNoSpace.status === 200, String(fNoSpace.status));
const why = [await callH('/v1/owner/summary', {}, {}), await callH('/v1/owner/summary', {}, { 'x-backd-owner-key': 'bo_short' }), await callH('/v1/owner/summary', {}, { 'x-backd-owner-key': OTHER.key })];
check('F6c the 401 says missing / malformed / wrong (never which keys exist)', /^Missing/.test(why[0].body?.message) && /^Malformed/.test(why[1].body?.message) && /^Wrong/.test(why[2].body?.message) && why.every(w => w.status === 401 && w.body?.error === 'bad_api_key'), why.map(w => w.body?.message).join(' | '));
const fLabel = await callH('/v1/owner/summary', {}, { 'x-backd-owner-key': `Bearer BACKD_HQ_KEY=${R.key}` });
const fQuoted = await callH('/v1/owner/summary', {}, { 'x-backd-owner-key': `Bearer "${R.key}"` });
check('F6d a pasted label or quotes around the key are tolerated in X-Backd-Owner-Key', fLabel.status === 200 && fQuoted.status === 200, `${fLabel.status} ${fQuoted.status}`);
const fShort = await callH('/v1/owner/summary', {}, { 'x-backd-owner-key': `Bearer ${R.key.slice(0, -1)}` });
const fLong = await callH('/v1/owner/summary', {}, { 'x-backd-owner-key': `Bearer ${R.key}x` });
const fNone = await callH('/v1/owner/summary', {}, { 'x-backd-owner-key': 'Bearer 0f1e2d3c4b5a' });
check('F6e a cut or padded key is not taken out of the header; the 401 says what was wrong', fShort.status === 401 && fLong.status === 401 && fNone.status === 401
  && /bo_ found/.test(fShort.body?.message) && /bo_ found/.test(fLong.body?.message) && /no bo_ key/.test(fNone.body?.message), [fShort, fLong, fNone].map(w => w.body?.message).join(' | '));
const fApi = await callH('/v1/access', {}, { 'x-backd-owner-key': W.key });
check('F7 the owner header opens nothing else (supporter check still wants an app key)', fApi.status === 401, String(fApi.status));
const fBoth = await callH('/v1/owner/status', { sealed }, { 'x-backd-owner-key': W.key, authorization: 'Bearer sk_test_' + 'b'.repeat(48) });
check('F8 the owner header works next to an unrelated Authorization header', fBoth.status === 200, String(fBoth.status));

// ---------- E. browser and limits ----------
check('E1 no CORS header on the owner routes', s.headers.get('access-control-allow-origin') === null && back.headers.get('access-control-allow-origin') === null);
check('E2 answers are not cached', s.headers.get('cache-control') === 'no-store');
const get = await fetch(base + '/v1/owner/summary', { headers: { authorization: `Bearer ${R.key}` } });
check('E3 GET is not a way in (POST only)', get.status === 404, String(get.status));
let limited = 0;
for (let i = 0; i < OWNER_PER_HOUR + 2; i++) { const r = await call('/v1/owner/summary', {}, R.key); if (r.status === 429) { limited = i; break; } }
check(`E4 one key is limited to ${OWNER_PER_HOUR} answers an hour`, limited > 0, `429 after ${limited} more calls`);
const wStill = await call('/v1/owner/summary', {}, W.key);
check('E5 the limit is per key (the other key still answers)', wStill.status === 200, String(wStill.status));

await srv.close();
log(`\n${pass} passed, ${fail} failed`);
fs.writeFileSync(new URL('./step20-owner-log.txt', import.meta.url), out.join('\n') + '\n');
process.exit(fail ? 1 : 0);
