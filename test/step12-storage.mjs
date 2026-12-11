// Step 12: record storage (Postgres, one row per record). Runs offline, spends no devnet USDC.
// Uses DATABASE_URL when set (a real Postgres: run it against an empty database), otherwise PGlite.
//   A. The payment log is add-only: the database itself refuses edits and removals without a reason
//   B. Things landing at the same moment: payments, the same payment twice, one payment claimed for
//      two people, rate limits, wrong-code guesses, sign-ups
//   C. The move from the old single Redis document: everything copied, done once only, old copy kept
//   D. Backups: a full copy restores to the same records
//   E. Security log: wrong keys and rate-limit hits are noted, without keys, emails or raw IPs, and capped
//   F. Removals (privacy requests, retention) are noted as counts, never the email
import crypto from 'crypto';
import http from 'http';
process.env.BACKD_SECRET = 'test-secret-' + Math.random();
process.env.BACKD_QUIET = '1';
delete process.env.RESEND_API_KEY; delete process.env.BACKD_EMAIL; delete process.env.VERCEL; delete process.env.RAILWAY_ENVIRONMENT;
delete process.env.KV_REST_API_URL; delete process.env.KV_REST_API_TOKEN; delete process.env.UPSTASH_REDIS_REST_URL;

const store = await import('../src/store.mjs');
const { sql, tx, hit, usingPostgres, _resetCounts } = store;
const { addPayment, giveAccess } = await import('../src/records.mjs');
const { recordPayment } = await import('../src/x402.mjs');
const { registerDeveloper, startUnlock, finishUnlock, developerByAppId, AccessError } = await import('../src/access.mjs');
const { forgetEmail } = await import('../src/privacy.mjs');
const { prune } = await import('../src/matching.mjs');
const backup = await import('../src/backup.mjs');
const { outbox } = await import('../src/email.mjs');
const { snapshot } = await import('./_records.mjs');

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { ok ? pass++ : fail++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`); };
const refused = async f => { try { await f(); return false; } catch { return true; } };
const sig = () => crypto.randomBytes(32).toString('hex');
const T = Date.now(), DAY = 864e5;
console.log(`database: ${usingPostgres() ? 'Postgres (DATABASE_URL)' : 'PGlite (in memory)'}`);
await store._resetDb();

console.log('== A. The payment log is add-only');
const dev = await developerByAppId((await registerDeveloper({ name: 'Log App', wallet: 'W1111111111111111111111111111111' })).appId);
const s1 = sig();
await tx(q => addPayment(q, { signature: s1, reference: 'r1', email: 'pat@example.com', app: dev.appId, amountUsdc: 2.5, payer: 'P1', paidAt: T }, T));
check('a payment is added', (await sql('select amount_micro from payments where signature = $1', [s1]))[0]?.amount_micro === 2500000);
check('changing a payment is refused by the database', await refused(() => sql('update payments set amount_micro = 1 where signature = $1', [s1])));
check('removing a payment without a privacy or retention reason is refused', await refused(() => sql('delete from payments where signature = $1', [s1])));
check('emptying the payment table is refused', await refused(() => sql('truncate payments')));
check('a zero or negative amount is refused', await refused(() => tx(q => addPayment(q, { signature: sig(), reference: 'r', amountUsdc: 0, paidAt: T }, T))));
const again = await tx(q => addPayment(q, { signature: s1, reference: 'r1', email: 'pat@example.com', app: dev.appId, amountUsdc: 2.5, paidAt: T }, T));
check('the same transaction can not be recorded twice', again === false && (await sql('select count(*)::int as n from payments where signature = $1', [s1]))[0].n === 1);
const seqs = [];
for (let i = 0; i < 3; i++) { const s = sig(); await tx(q => addPayment(q, { signature: s, reference: 'r', amountUsdc: 1, paidAt: T }, T)); seqs.push((await sql('select seq from payments where signature = $1', [s]))[0].seq); }
check('every payment gets the next number in the log', seqs[1] === seqs[0] + 1 && seqs[2] === seqs[1] + 1, seqs.join(','));

console.log('\n== B. At the same moment');
// 20 different payments for one supporter, all at once
const payDev = { appId: dev.appId, wallet: dev.wallet };
const sigs20 = Array.from({ length: 20 }, sig);
const res20 = await Promise.allSettled(sigs20.map((s, i) => recordPayment({ dev: payDev, email: 'rush@example.com', signature: s, micro: 1000000n + BigInt(i), blockTime: Math.floor(T / 1000) + i * 60, payer: 'P' })));
const n20 = (await sql('select count(*)::int as n from payments where signature = any($1)', [sigs20]))[0].n;
const sup = (await sql("select active_until from supporters where scope = $1 and email = 'rush@example.com'", [dev.appId]))[0];
check('20 payments at the same moment: all 20 kept', res20.every(r => r.status === 'fulfilled') && n20 === 20, `${n20} kept`);
check('and the supporter gets the latest end date, not whichever write came last', sup.active_until === (Math.floor(T / 1000) + 19 * 60) * 1000 + 30 * DAY);
// the same payment sent 10 times at once
const dup = sig();
await Promise.allSettled(Array.from({ length: 10 }, () => recordPayment({ dev: payDev, email: 'dup@example.com', signature: dup, micro: 5000000n, blockTime: Math.floor(T / 1000), payer: 'P' })));
check('one payment arriving 10 times at once is recorded once', (await sql('select count(*)::int as n from payments where signature = $1', [dup]))[0].n === 1);
// one payment claimed for two different people at once
const contested = sig();
const two = await Promise.allSettled(['first@example.com', 'second@example.com'].map(email => recordPayment({ dev: payDev, email, signature: contested, micro: 1000000n, blockTime: Math.floor(T / 1000), payer: 'P' })));
const winners = two.filter(r => r.status === 'fulfilled').length, used = two.filter(r => r.reason?.code === 'payment_used').length;
const owner = (await sql('select email from payments where signature = $1', [contested]))[0].email;
const access = (await sql("select email from supporters where scope = $1 and email in ('first@example.com', 'second@example.com')", [dev.appId])).map(r => r.email);
check('one payment claimed for two people at once: one gets it, the other is told it was used', winners === 1 && used === 1 && access.length === 1 && access[0] === owner);
// a rate limit of 5, hit 20 times at once
const tooMany = () => new AccessError('too_many', 'too many', 429);
const lim = await Promise.allSettled(Array.from({ length: 20 }, () => tx(q => hit(q, 'race-test', 5, 3600e3, tooMany))));
check('a limit of 5 hit 20 times at once lets exactly 5 through', lim.filter(r => r.status === 'fulfilled').length === 5, `${lim.filter(r => r.status === 'fulfilled').length} through`);
// 10 wrong guesses of one code at once: each one counts
await startUnlock(dev.appId, 'guess@example.com', '9.9.9.1');
const code = outbox.filter(m => m.email === 'guess@example.com').at(-1).code;
const wrong = String((Number(code) + 1) % 1e6).padStart(6, '0');
const guesses = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => finishUnlock(dev.appId, 'guess@example.com', wrong, `9.9.9.${10 + i}`)));
const rec = (await sql("select attempts from codes where key = $1", [`${dev.appId}:guess@example.com`]))[0];
check('10 wrong guesses at once: 5 counted, the rest told the code is locked', rec.attempts === 5 && guesses.filter(r => r.reason?.code === 'locked').length === 5, `attempts ${rec.attempts}`);
check('the right code no longer works after that', await refused(() => finishUnlock(dev.appId, 'guess@example.com', code, '9.9.9.99')));
// 30 sign-ups at once
const apps30 = await Promise.all(Array.from({ length: 30 }, (_, i) => registerDeveloper({ name: `Rush ${i}`, wallet: 'W2222222222222222222222222222222' })));
check('30 apps registered at the same moment: all 30 kept', (await sql("select count(*)::int as n from apps where wallet = 'W2222222222222222222222222222222'"))[0].n === 30 && new Set(apps30.map(a => a.appId)).size === 30);

console.log('\n== C. Moving the old single Redis document');
// A stand-in for Upstash's REST API
const kv = new Map();
const mock = http.createServer(async (req, res) => {
  let raw = ''; for await (const c of req) raw += c;
  const [cmd, ...a] = JSON.parse(raw); let result = null;
  if (cmd === 'GET') result = kv.get(a[0]) ?? null;
  else if (cmd === 'SET') { if (!(a.includes('NX') && kv.has(a[0]))) { kv.set(a[0], a[1]); result = 'OK'; } }
  else if (cmd === 'INCR') { result = Number(kv.get(a[0]) ?? 0) + 1; kv.set(a[0], String(result)); }
  else if (cmd === 'EXPIRE') result = 1;
  else if (cmd === 'KEYS') result = [...kv.keys()].filter(k => k.startsWith(a[0].replace('*', '')));
  else if (cmd === 'DEL') result = kv.delete(a[0]) ? 1 : 0;
  await new Promise(r => setTimeout(r, Math.random() * 10));
  res.end(JSON.stringify({ result }));
});
await new Promise(r => mock.listen(0, r));
await store._resetDb();
const old = {
  developers: { app_old1: { appId: 'app_old1', name: 'Old One', wallet: 'Wold', minUsdc: 2.5, apiKeyHash: 'h1', createdAt: T - 9 * DAY, accent: 'navy' },
    app_demo: { appId: 'app_demo', name: 'Acme', wallet: 'Wdemo', minUsdc: 1, apiKeyHash: 'h2', createdAt: T - 9 * DAY, demo: true } },
  requests: { ref1: { reference: 'ref1', email: 'amy@example.com', recipient: 'Wold', mint: 'M', createdAt: T, expiresAt: T + 1800e3, status: 'paid', amountAsked: 3, app: 'app_old1', minUsdc: 2.5, claimHash: 'c', signature: 'sigA' } },
  payments: { sigA: { signature: 'sigA', reference: 'ref1', email: 'amy@example.com', app: 'app_old1', amountUsdc: 3, payer: 'P', paidAt: T - DAY },
    sigB: { signature: 'sigB', reference: 'x402:abc', email: 'bot@example.com', app: 'app_old1', via: 'x402', amountUsdc: 0.000001, payer: 'P', paidAt: T - 2 * DAY } },
  supporters: { 'app_old1:amy@example.com': { email: 'amy@example.com', developer: 'Wold', app: 'app_old1', activeUntil: T + 29 * DAY, lastPayment: 'sigA' },
    'app_old1:bot@example.com': { email: 'bot@example.com', developer: 'Wold', app: 'app_old1', activeUntil: T + 28 * DAY, lastPayment: 'sigB' } },
  rejected: { sigR: { reference: 'ref1', email: 'amy@example.com', why: 'not USDC', at: T }, sigLegacy: true },
  codes: { 'app_old1:amy@example.com': { codeHash: 'ch', expiresAt: T, attempts: 1, used: false, sends: [T], wrong: [T] } },
  limits: { 'register:1.1.1.1': [T, T + 1], sweep: [T] },
  x402pending: { sigP: { app: 'app_old1', email: 'bot@example.com', micro: '1000000', at: T, bind: ['b1'] } },
  x402lost: { keyL: { app: 'app_old1', email: 'bot@example.com', micro: '2000000', at: T } },
};
kv.set('backd:db', JSON.stringify(old)); kv.set('backd:ver', '41');
process.env.KV_REST_API_URL = `http://localhost:${mock.address().port}`; process.env.KV_REST_API_TOKEN = 't';
const runs = await Promise.all(Array.from({ length: 5 }, () => backup.importOldRedisData()));
const moved = runs.filter(Boolean);
const snap = await snapshot();
check('five server copies starting at once: the move runs once', moved.length === 1, `${moved.length} runs`);
check('every app, link, payment, supporter, note, code and agent claim is copied',
  Object.keys(snap.developers).length === 2 && snap.requests.ref1?.amountAsked === 3 && Object.keys(snap.payments).length === 2
  && Object.keys(snap.supporters).length === 2 && snap.rejected.sigR?.why === 'not USDC' && snap.codes['app_old1:amy@example.com']?.attempts === 1
  && snap.limits['register:1.1.1.1']?.length === 2 && snap.x402pending.sigP?.bind?.[0] === 'b1' && snap.x402lost.keyL?.micro === 2000000);
check('amounts and settings come across exactly (micro-USDC, no rounding)', snap.payments.sigB.amountUsdc === 0.000001 && snap.payments.sigA.amountUsdc === 3
  && snap.developers.app_old1.minUsdc === 2.5 && snap.developers.app_old1.accent === 'navy' && snap.developers.app_demo.demo === true);
check('the log is in the order the payments were made', snap.payments.sigB.seq < snap.payments.sigA.seq);
check('a supporter still has access after the move', snap.supporters['app_old1:amy@example.com'].activeUntil === T + 29 * DAY);
check('the old document is left in Redis untouched, as a copy', kv.get('backd:db') === JSON.stringify(old));
check('a later start does not copy it again', (await backup.importOldRedisData()) === null && (await sql('select count(*)::int as n from payments'))[0].n === 2);

console.log('\n== D. Backups');
// same records, whatever order the rows come back in (rate-limit counters are not backed up)
const canon = x => Array.isArray(x) ? `[${x.map(canon).join(',')}]` : x && typeof x === 'object' ? `{${Object.keys(x).sort().map(k => `${JSON.stringify(k)}:${canon(x[k])}`).join(',')}}` : JSON.stringify(x);
const records = async () => { const d = await snapshot(); delete d.limits; return canon(d); };
const before = await records();
const day = await backup.dailyBackup();
check('the daily backup is kept in Redis for 8 days', !!day && kv.has(day.key) && /^backd:backup:\d{4}-\d\d-\d\d$/.test(day.key));
const saved = await backup.readBackup(day.key);
check('restoring into a non-empty database is refused', await refused(() => backup.restoreAll(saved)));
await store._resetDb();
await backup.restoreAll(saved);
check('a restored backup gives back exactly the same records', (await records()) === before);
const s2 = sig();
await tx(q => addPayment(q, { signature: s2, reference: 'r', amountUsdc: 1, paidAt: T }, T));
check('and the payment log carries on numbering after a restore', (await sql('select seq from payments where signature = $1', [s2]))[0].seq > snap.payments.sigA.seq);
delete process.env.KV_REST_API_URL; delete process.env.KV_REST_API_TOKEN;
mock.close();

console.log('\n== E. Security log');
_resetCounts();
await sql('delete from security_events');
const { startServer } = await import('../src/server.mjs');
const srv = await startServer({ port: 0, watchEveryMs: 0, log: () => {} });
const base = `http://localhost:${srv.port}`;
const badKey = 'sk_test_' + 'ab'.repeat(24);
for (let i = 0; i < 8; i++) await fetch(`${base}/v1/access`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${badKey}` }, body: JSON.stringify({ unlockToken: 'x' }) });
const ev = await sql('select * from security_events order by seq');
check('wrong API keys are noted', ev.some(e => e.kind === 'bad_api_key' && e.detail === 'POST /v1/access'));
check('at most 5 notes per kind and source an hour (a flood can not fill the table)', ev.filter(e => e.kind === 'bad_api_key').length === 5, `${ev.length} notes`);
const app2 = await registerDeveloper({ name: 'Sec App', wallet: 'W3333333333333333333333333333333' });
for (let i = 0; i < 25; i++) await fetch(`${base}/v1/pay-link`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ appId: app2.appId, email: 'flood@example.com' }) }).catch(() => {});
await finishUnlock(app2.appId, 'nobody@example.com', '000000', '127.0.0.1').catch(() => {});
await startUnlock(app2.appId, 'wrong@example.com', '127.0.0.1');
await finishUnlock(app2.appId, 'wrong@example.com', '000000', '127.0.0.1').catch(() => {});
const ev2 = await sql('select * from security_events order by seq');
check('rate-limit hits are noted', ev2.some(e => e.kind === 'rate_limited' && e.detail === 'POST /v1/pay-link'));
check('wrong email codes are noted', ev2.some(e => e.kind === 'wrong_code'));
const evText = JSON.stringify(ev2);
check('no key, email, code or raw IP in the security log', !evText.includes(badKey) && !evText.includes('@') && !/127\.0\.0\.1|::1|::ffff/.test(evText) && ev2.every(e => /^[0-9a-f]{16}$/.test(e.source)));
await srv.close();

console.log('\n== F. Removals are noted, without the email');
await sql('delete from data_changes');
await recordPayment({ dev: { appId: app2.appId, wallet: 'W3' }, email: 'gone@example.com', signature: sig(), micro: 1000000n, blockTime: Math.floor(T / 1000), payer: 'P' });
const n = await forgetEmail('gone@example.com');
const changes = await sql('select * from data_changes order by seq');
check('a privacy request may remove that person\'s payments', n.payments === 1 && n.supporters === 1);
check('and the removal is noted as counts with the reason', changes.some(c => c.tbl === 'payments' && c.count === 1 && c.reason === 'privacy request'));
check('the note never holds the email', !JSON.stringify(changes).includes('gone@example.com'));
store._travel(800 * DAY);
await prune();
store._resetClock();
check('retention removals (12 months after access ended) are noted too', (await sql("select count(*)::int as n from data_changes where reason like 'retention%'"))[0].n > 0
  && (await sql('select count(*)::int as n from payments'))[0].n === 0);

console.log(`\n${pass} passed, ${fail} failed`);
await store._closeDb();
process.exit(fail ? 1 : 0);
