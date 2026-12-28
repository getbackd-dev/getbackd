// Step 22: the supporter page (/me). Runs offline. Checks:
//   A. The page: own scripts only (CSP), no framing, its files served
//   B. Asking for a code: same answer for any email; the email says it is for the supporter page
//   C. Code checks: wrong code refused, right code starts a secure session (__Host-, HttpOnly, Secure, SameSite=Strict); a code works once
//   D. Cross-site requests are refused (Origin + JSON only), no CORS
//   E. The list shows only the signed-in email's apps, with access, totals, payments and Solana links
//   F. Export holds only that email
//   G. Removing yourself from one app: needs a recent sign-in, removes only that email + app, leaves others alone
//   H. A supporter-page code can't unlock an app, and an app's code can't sign in to the supporter page
//   I. Sign-out ends the session on the server; no emails or codes in logs
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backd-me-'));
process.env.BACKD_DB = path.join(dir, 'db.json');
process.env.BACKD_SECRET = 'test-secret-' + Math.random();
delete process.env.RESEND_API_KEY; delete process.env.BACKD_EMAIL; delete process.env.VERCEL; delete process.env.RAILWAY_ENVIRONMENT;
process.env.BACKD_QUIET = '1';

const { chain } = await import('../src/matching.mjs');
const { _resetCounts, _travel, sql } = await import('../src/store.mjs');
const { snapshot, plant } = await import('./_records.mjs');
const { outbox } = await import('../src/email.mjs');
const { finishUnlock, startUnlock } = await import('../src/access.mjs');
const S = await import('../src/server.mjs');
const M = await import('../src/supporter.mjs');
chain.accountOwner = async () => null;
chain.signaturesFor = async () => [];

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { ok ? pass++ : fail++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`); };
const serverLog = [];
const srv = await S.startServer({ port: 0, watchEveryMs: 0, log: (...a) => serverLog.push(a.join(' ')) });
const base = `http://localhost:${srv.port}`, ORIGIN = base;
async function raw(name, body = {}, { cookie, origin = ORIGIN, type = 'application/json' } = {}) {
  return fetch(`${base}/v1/me/${name}`, { method: 'POST', body: JSON.stringify(body),
    headers: { ...(type ? { 'Content-Type': type } : {}), ...(origin ? { Origin: origin } : {}), ...(cookie ? { Cookie: cookie } : {}) } });
}
const call = async (name, body, opts) => { const r = await raw(name, body, opts); return { status: r.status, headers: r.headers, ...(await r.json()) }; };
const lastCode = email => [...outbox].reverse().find(m => m.email === email && m.code)?.code;
async function signIn(email) {
  await call('start', { email });
  const r = await call('verify', { email, code: lastCode(email) });
  const sc = r.headers.get('set-cookie') ?? '';
  return { r, sc, cookie: (/(__Host-backd_supporter=[^;]+)/.exec(sc) ?? [])[1] };
}
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const realSig = () => Array.from(crypto.randomBytes(87), b => B58[b % 58]).join('');

// ---------- data: alice backs Acme (two payments, one old one saved without an app id) and Zed (ended); bob backs Acme ----------
const DAY = 864e5, t = Date.now();
const sigA1 = realSig(), sigA2 = realSig(), sigZ = realSig(), sigB = realSig();
await plant({
  developers: {
    app_acme: { appId: 'app_acme', name: 'Acme Notes', wallet: 'Wallet111', apiKeyHash: 'h1' },
    app_zed: { appId: 'app_zed', name: 'Zed <Maps>', wallet: 'Wallet222', apiKeyHash: 'h2' },
  },
  payments: {
    [sigA1]: { signature: sigA1, reference: 'r1', email: 'alice@example.com', app: 'app_acme', amountUsdc: 10, paidAt: t - 12 * DAY },
    [sigA2]: { signature: sigA2, reference: 'r2', email: 'alice@example.com', amountUsdc: 5, paidAt: t - 50 * DAY }, // old: no app id
    [sigZ]: { signature: sigZ, reference: 'r3', email: 'alice@example.com', app: 'app_zed', via: 'x402', amountUsdc: 2.5, paidAt: t - 41 * DAY },
    [sigB]: { signature: sigB, reference: 'r4', email: 'bob@example.com', app: 'app_acme', amountUsdc: 20, paidAt: t - 3 * DAY },
    'x402:abc': { signature: 'x402:abc', reference: 'r5', email: 'alice@example.com', app: 'app_acme', amountUsdc: 1, paidAt: t - 13 * DAY },
  },
  supporters: {
    'app_acme:alice@example.com': { email: 'alice@example.com', app: 'app_acme', developer: 'Wallet111', activeUntil: t + 18 * DAY, lastPayment: sigA2 },
    'app_zed:alice@example.com': { email: 'alice@example.com', app: 'app_zed', developer: 'Wallet222', activeUntil: t - 11 * DAY, lastPayment: sigZ },
    'app_acme:bob@example.com': { email: 'bob@example.com', app: 'app_acme', developer: 'Wallet111', activeUntil: t + 27 * DAY, lastPayment: sigB },
  },
});

// ---------- A. the page ----------
{
  const r = await fetch(`${base}/me`);
  const csp = r.headers.get('content-security-policy') ?? '';
  const html = await r.text();
  check('GET /me serves the page', r.status === 200 && /Apps you back/.test(html));
  check('page: scripts only from Backd itself, no framing', /script-src 'self'/.test(csp) && !/script-src[^;]*unsafe/.test(csp) && /frame-ancestors 'none'/.test(csp) && r.headers.get('x-frame-options') === 'DENY');
  check('page: noindex, dark only', /name="robots" content="noindex"/.test(html) && /name="color-scheme" content="dark"/.test(html));
  for (const f of ['portal.mjs', 'water.mjs', 'portal.css', 'geist.woff2', 'swirl.css']) {
    const rf = await fetch(`${base}/me/${f}`);
    check(`serves /me/${f}`, rf.status === 200);
  }
  check('other files under /me are not served', (await fetch(`${base}/me/../server.mjs`)).status !== 200 && (await fetch(`${base}/me/index.html`)).status === 404);
}

// ---------- B. asking for a code ----------
{
  const a = await call('start', { email: 'Alice@Example.com ' });
  const n = await call('start', { email: 'nobody@example.com' });
  check('asking for a code answers the same for a supporter and for an unknown email', a.status === 200 && n.status === 200 && a.sent === n.sent && a.expiresInMin === n.expiresInMin);
  const m = [...outbox].reverse().find(x => x.email === 'alice@example.com');
  check('the code goes to the email (trimmed, lower case) and says it is for the supporter page', !!m && /^\d{6}$/.test(m.code) && m.purpose === 'portal');
  check('a bad email is refused', (await call('start', { email: 'not-an-email' })).error === 'bad_email');
  check('asking again within a minute waits', (await call('start', { email: 'alice@example.com' })).error === 'too_soon');
}

// ---------- C. code checks and the session ----------
let alice;
{
  const code = lastCode('alice@example.com');
  const wrong = String((Number(code) + 1) % 1e6).padStart(6, '0');
  const w = await call('verify', { email: 'alice@example.com', code: wrong });
  check('a wrong code is refused and sets no cookie', w.status === 400 && w.error === 'wrong_code' && !w.headers.get('set-cookie'));
  const r = await call('verify', { email: 'alice@example.com', code });
  const sc = r.headers.get('set-cookie') ?? '';
  check('the right code starts a session', r.status === 200 && r.email === 'alice@example.com');
  check('session cookie: __Host-, HttpOnly, Secure, SameSite=Strict, 7 days', /^__Host-backd_supporter=[A-Za-z0-9_-]{43};/.test(sc) && /HttpOnly/.test(sc) && /Secure/.test(sc) && /SameSite=Strict/.test(sc) && /Max-Age=604800/.test(sc) && /Path=\//.test(sc));
  alice = (/(__Host-backd_supporter=[^;]+)/.exec(sc) ?? [])[1];
  check('a code works once', (await call('verify', { email: 'alice@example.com', code })).error === 'no_code');
  const store = JSON.stringify(await sql("select * from codes where key like 'portal:%'"));
  check('the code is not stored in plain form', !store.includes(`"${code}"`));
  check('no session without the cookie', (await call('list', {})).status === 401);
  check('a made-up cookie is refused', (await call('list', {}, { cookie: '__Host-backd_supporter=' + 'A'.repeat(43) })).status === 401);
}

// ---------- D. cross-site ----------
{
  const other = await raw('list', {}, { cookie: alice, origin: 'https://evil.example' });
  check('another site is refused, with no CORS header', other.status === 403 && !other.headers.get('access-control-allow-origin'));
  check('no Origin is refused', (await raw('list', {}, { cookie: alice, origin: null })).status === 403);
  check('a form post (not JSON) is refused', (await raw('list', {}, { cookie: alice, type: 'application/x-www-form-urlencoded' })).status === 415);
  check('GET is refused', (await fetch(`${base}/v1/me/list`, { headers: { Origin: ORIGIN, Cookie: alice } })).status === 405);
  check('an unknown route is 404', (await call('nope', {}, { cookie: alice })).status === 404);
}

// ---------- E. the list ----------
{
  const r = await call('list', {}, { cookie: alice });
  const acme = r.apps?.find(a => a.appId === 'app_acme'), zed = r.apps?.find(a => a.appId === 'app_zed');
  check('the list shows alice\'s two apps and nothing of bob\'s', r.status === 200 && r.apps.length === 2 && !JSON.stringify(r).includes('bob@') && !JSON.stringify(r).includes(sigB));
  check('active app: until, days left, total of all its payments (old one without an app id included)', acme.active === true && acme.daysLeft === 18 && acme.totalUsdc === 16 && acme.payments.length === 3);
  check('payments newest first, with a devnet Solana link only for real signatures', acme.payments[0].link === `https://explorer.solana.com/tx/${sigA1}?cluster=devnet` && acme.payments.find(p => p.usdc === 1).link === null);
  check('ended app shows as ended with 0 days; an agent payment is marked', zed.active === false && zed.daysLeft === 0 && zed.payments[0].byAgent === true && zed.totalUsdc === 2.5);
  check('names come back as plain data (the page escapes them)', zed.name === 'Zed <Maps>');
  check('the list says it is test money and the session is fresh', r.testMoney === true && r.fresh === true);
  check('no wallet addresses or developer data in the list', !/Wallet111|Wallet222|apiKey|"h1"/.test(JSON.stringify(r)));
}

// ---------- F. export ----------
{
  const ex = await call('export', {}, { cookie: alice });
  const s = JSON.stringify(ex);
  check('export holds alice\'s records and none of bob\'s', ex.status === 200 && ex.email === 'alice@example.com' && ex.payments.length === 4 && !s.includes('bob@example.com'));
}

// ---------- H. scopes don't mix ----------
{
  await call('start', { email: 'carol@example.com' });
  const pc = lastCode('carol@example.com');
  let refused = false;
  try { await finishUnlock('app_acme', 'carol@example.com', pc); } catch (e) { refused = e.code === 'no_code'; }
  check('a supporter-page code can\'t unlock an app', refused);
  _resetCounts();
  await startUnlock('app_acme', 'dave@example.com');
  const uc = lastCode('dave@example.com');
  check('an app\'s unlock code can\'t sign in to the supporter page', (await call('verify', { email: 'dave@example.com', code: uc })).error === 'no_code');
}

// ---------- G. remove yourself from one app ----------
{
  _travel(16 * 60e3);
  const stale = await call('remove', { appId: 'app_acme' }, { cookie: alice });
  check('removing needs a recent sign-in (over 15 minutes is refused)', stale.status === 401 && stale.error === 'not_fresh');
  check('the stale session still lists', (await call('list', {}, { cookie: alice })).fresh === false);
  _resetCounts();
  const { cookie: fresh, sc } = await signIn('alice@example.com');
  check('signing in again replaces the session', !!fresh && fresh !== alice && /HttpOnly/.test(sc));
  check('a remove for an app alice doesn\'t back is refused', (await call('remove', { appId: 'app_none' }, { cookie: fresh })).error === 'unknown_app');
  check('a malformed app id is refused', (await call('remove', { appId: "app_acme' or 1=1" }, { cookie: fresh })).error === 'unknown_app');
  const r = await call('remove', { appId: 'app_acme' }, { cookie: fresh });
  check('remove: alice is gone from Acme', r.status === 200 && r.removed === 'app_acme' && r.supporters === 1 && r.payments === 3);
  const d = await snapshot();
  check('remove: alice\'s Acme payments and supporter record are deleted, her Zed records kept',
    !d.supporters['app_acme:alice@example.com'] && !d.payments[sigA1] && !d.payments[sigA2] && !!d.payments[sigZ] && !!d.supporters['app_zed:alice@example.com']);
  check('remove: bob is untouched', !!d.supporters['app_acme:bob@example.com'] && !!d.payments[sigB]);
  const log = await sql("select * from data_changes where reason = 'supporter removed themselves from an app'");
  check('remove: counted in the change log without the email', log.length >= 2 && !JSON.stringify(log).includes('alice'));
  const after = await call('list', {}, { cookie: fresh });
  check('the list now shows only Zed', after.apps.length === 1 && after.apps[0].appId === 'app_zed');

  // ---------- I. sign-out ----------
  const out = await call('signout', {}, { cookie: fresh });
  check('sign-out clears the cookie', /Max-Age=0/.test(out.headers.get('set-cookie') ?? ''));
  check('sign-out ends the session on the server', (await call('list', {}, { cookie: fresh })).status === 401);
}
{
  const ev = JSON.stringify(await sql('select * from security_events'));
  check('sign-ins and removals are in the security log, without emails', /supporter_signin/.test(ev) && /supporter_removed_self/.test(ev) && !/@example\.com/.test(ev));
  check('no emails or codes in the server log', !serverLog.some(l => /@example\.com|\b\d{6}\b/.test(l)), serverLog.slice(0, 3).join(' | '));
}
{
  _resetCounts();
  let limited = false;
  for (let i = 0; i < M.ME_PER_HOUR + 5 && !limited; i++) limited = (await raw('list', {})).status === 429;
  check('calls from one place are limited per hour', limited);
}

await srv.close();
const { _closeDb } = await import('../src/store.mjs');
await _closeDb().catch(() => {});
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
