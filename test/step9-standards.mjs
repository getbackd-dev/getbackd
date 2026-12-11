// Step 9: fixes from the standards audit (OWASP API Top 10 2023, ASVS 5.0 L2, MCP security best
// practices). Runs offline (no Solana, no USDC). Checks:
//   A. Security headers on API answers, widget files and the demo page (nosniff, no-store, no framing)
//   B. Every browser route has a per-IP limit (API4); pay-tx has a tighter one
//   C. Wrong secret keys count against the caller's IP; right keys from a shared cloud IP are not capped
//   D. A developer can swap a leaked API key; the old one stops working at once
//   E. Vercel serves the static website with the same headers and installs from the lockfile
import fs from 'fs';
import os from 'os';
import path from 'path';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backd-std-'));
process.env.BACKD_DB = path.join(dir, 'db.json');
process.env.BACKD_SECRET = 'test-secret-' + Math.random();
process.env.BACKD_QUIET = '1';
delete process.env.RESEND_API_KEY; delete process.env.BACKD_EMAIL; delete process.env.VERCEL; delete process.env.RAILWAY_ENVIRONMENT;

const { chain } = await import('../src/matching.mjs');
const newWallet = async () => (await (await import('@solana/kit')).generateKeyPairSigner()).address;
const { _resetCounts } = await import('../src/store.mjs');
const S = await import('../src/server.mjs');
chain.accountOwner = async () => null;
chain.signaturesFor = async () => [];
chain.solBalance = async () => 0n;
chain.tokenBalance = async () => 0n;

const out = []; const log = (...a) => { const s = a.join(' '); console.log(s); out.push(s); };
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { ok ? pass++ : fail++; log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`); };

const srv = await S.startServer({ port: 0, watchEveryMs: 0, log: () => {} });
const base = `http://localhost:${srv.port}`;
async function raw(p, body, key) {
  return fetch(base + p, { method: 'POST', body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) } });
}
const call = async (p, body, key) => { const r = await raw(p, body, key); return { status: r.status, ...(await r.json()) }; };
const app = await call('/v1/register', { name: 'Std App', wallet: await newWallet() });

log('== A. Security headers');
const r1 = await raw('/v1/app-info', { appId: app.appId });
check('API answers: nosniff', r1.headers.get('x-content-type-options') === 'nosniff');
check('API answers: no-store (they can carry tokens and keys)', r1.headers.get('cache-control') === 'no-store');
check('API answers: referrer policy', !!r1.headers.get('referrer-policy'));
check('API answers: still open to the widget on any site (CORS *)', r1.headers.get('access-control-allow-origin') === '*');
check('API answers: browsers still can\'t send a secret key cross-site (only Content-Type allowed)', r1.headers.get('access-control-allow-headers') === 'Content-Type');
const w = await fetch(base + '/widget/backd-widget.mjs');
check('widget file: nosniff + loadable from any site', w.headers.get('x-content-type-options') === 'nosniff' && w.headers.get('cross-origin-resource-policy') === 'cross-origin' && w.headers.get('access-control-allow-origin') === '*');
check('widget file: no page-only headers', !w.headers.get('x-frame-options'));
const demo = await fetch(base + '/demo');
check('demo page: can\'t be framed by another site', demo.headers.get('x-frame-options') === 'DENY' && /frame-ancestors 'none'/.test(demo.headers.get('content-security-policy') ?? ''));
check('demo page: no plug-ins, no <base> tricks', /object-src 'none'/.test(demo.headers.get('content-security-policy')) && /base-uri 'self'/.test(demo.headers.get('content-security-policy')));
const nf = await fetch(base + '/nope'); await nf.text();
check('404s carry the headers too', nf.headers.get('x-content-type-options') === 'nosniff');

log('== B. Per-IP limits on browser routes');
_resetCounts();
let last;
for (let i = 0; i < S.API_PER_HOUR; i++) { last = await raw('/v1/app-info', { appId: app.appId }); await last.arrayBuffer(); if (last.status !== 200) break; }
check(`${S.API_PER_HOUR} browser calls an hour from one place are fine`, last.status === 200, String(last.status));
const over = await call('/v1/app-info', { appId: app.appId });
check('the next one waits (429 slow_down)', over.status === 429 && over.error === 'slow_down');
const ra = await raw('/v1/pay-status', { appId: app.appId, reference: 'x', claim: 'y' }); await ra.arrayBuffer();
check('the limit covers every browser route and says when to retry', ra.status === 429 && ra.headers.get('retry-after') === '600');
_resetCounts();
const link = await call('/v1/pay-link', { appId: app.appId, email: 'tx@example.com', amount: '5' });
let tx;
for (let i = 0; i <= S.PAY_TX_PER_HOUR; i++) tx = await call('/v1/pay-tx', { appId: app.appId, reference: link.reference, claim: link.claim, account: await newWallet() });
check(`pay-tx (asks Solana 3 questions) stops after ${S.PAY_TX_PER_HOUR} an hour`, tx.status === 429, String(tx.status));

log('== C. Secret-key routes');
_resetCounts();
let right;
for (let i = 0; i < S.API_PER_HOUR + 50; i++) { right = await raw('/v1/app-check', {}, app.apiKey); await right.arrayBuffer(); if (right.status !== 200) break; }
check('a right key is not capped per IP (many apps share cloud IPs)', right.status === 200, String(right.status));
let wrong;
for (let i = 0; i < S.BAD_KEYS_PER_HOUR; i++) wrong = await call('/v1/access', { unlockToken: 'x' }, 'sk_test_' + 'ab'.repeat(24));
check('wrong keys get 401', wrong.status === 401);
const blocked = await call('/v1/supporter-status', { email: 'a@example.com' }, app.apiKey);
check(`after ${S.BAD_KEYS_PER_HOUR} wrong keys that place waits, even with a right key`, blocked.status === 429);
_resetCounts();

log('== D. Swapping a leaked API key');
const rot = await call('/v1/rotate-key', {}, app.apiKey);
check('rotate-key returns a new key for the same app', rot.status === 200 && rot.appId === app.appId && /^sk_test_[a-f0-9]{48}$/.test(rot.apiKey) && rot.apiKey !== app.apiKey);
check('the old key stops working at once', (await call('/v1/app-check', {}, app.apiKey)).status === 401);
const ok = await call('/v1/app-check', {}, rot.apiKey);
check('the new key works, same app, same settings', ok.status === 200 && ok.appId === app.appId && ok.minAmount === 1);
check('rotate-key needs the key', (await call('/v1/rotate-key', {})).status === 401);
const { allText } = await import('./_records.mjs');
check('the new key is stored only as a hash', !(await allText()).includes(rot.apiKey));

log('== E. Hosting config');
const vj = JSON.parse(fs.readFileSync(new URL('../vercel.json', import.meta.url)));
check('Vercel installs exactly the lockfile (npm ci)', vj.installCommand === 'npm ci');
const hdrFor = src => Object.fromEntries((vj.headers.find(h => h.source === src)?.headers ?? []).map(h => [h.key.toLowerCase(), h.value]));
// Hosted Backd's website/ (home, docs, privacy); a run-your-own copy's public/ pages (privacy, terms)
for (const src of fs.existsSync(new URL('../website/index.html', import.meta.url)) ? ['/', '/docs', '/privacy'] : ['/privacy', '/terms']) {
  const h = hdrFor(src);
  check(`website ${src}: nosniff, no framing, no plug-ins`, h['x-content-type-options'] === 'nosniff' && h['x-frame-options'] === 'DENY' && /frame-ancestors 'none'/.test(h['content-security-policy'] ?? ''));
}
check('website static files get the same headers', vj.headers.some(h => /html/.test(h.source) && /\(/.test(h.source)));
const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url)));
check('no vulnerable uuid (GHSA-w5hq-g745-h8pq): the old Solana library that pulled it in is gone', !fs.existsSync('node_modules/uuid') || pkg.overrides?.uuid === '^11.1.1');

await srv.close();
log(`\n${pass} passed, ${fail} failed`);
fs.writeFileSync(new URL('./step9-standards-log.txt', import.meta.url), out.join('\n') + '\n');
process.exit(fail ? 1 : 0);
