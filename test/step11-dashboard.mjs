// Step 11: the developer dashboard (wallet sign-in, supporters, settings). Runs offline (no Solana,
// no USDC): wallets are made and sign right here, like a wallet app would. Checks:
//   A. The page: own scripts only (CSP), no framing, not open to other sites
//   B. Sign-in: Sign In With Solana message with this site's domain, a one-time nonce and an expiry;
//      secure session cookie (HttpOnly, Secure, SameSite=Strict, __Host-)
//   C. Replays, other domains, other wallets, edited text and expired nonces are refused
//   D. Cross-site requests are refused (Origin + JSON only), no CORS
//   E. A wallet sees only the apps it gets paid for
//   F. Supporters home: active count, USDC in the last 30 days, the list
//   G-I. Swap key, change payout wallet, delete app: each needs a fresh signature (a cookie alone can't)
//   J. Sign-out ends the session on the server
//   K. Limits on sign-in tries and bad signatures; no emails or keys in logs
//   P. Each Backd address signs in with its own name; new token per sign-in; sign out everywhere; security log
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backd-dash-'));
process.env.BACKD_DB = path.join(dir, 'db.json');
process.env.BACKD_SECRET = 'test-secret-' + Math.random();
delete process.env.RESEND_API_KEY; delete process.env.BACKD_EMAIL; delete process.env.VERCEL; delete process.env.RAILWAY_ENVIRONMENT;

const { getAddressDecoder } = await import('@solana/kit');
const { chain } = await import('../src/matching.mjs');
const { _resetCounts, _travel } = await import('../src/store.mjs');
const { snapshot, plant, allText } = await import('./_records.mjs');
const S = await import('../src/server.mjs');
const D = await import('../src/dash.mjs');
const { signInText } = await import('../src/dashboard/siws.mjs');
chain.accountOwner = async () => null;
chain.signaturesFor = async () => [];

const out = []; const log = (...a) => { const s = a.join(' '); console.log(s); out.push(s); };
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { ok ? pass++ : fail++; log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`); };

const serverLog = [];
const srv = await S.startServer({ port: 0, watchEveryMs: 0, log: (...a) => serverLog.push(a.join(' ')) });
const host = `localhost:${srv.port}`, base = `http://${host}`, ORIGIN = base;

// A wallet: an ed25519 key pair, its Solana address, and a way to sign bytes.
function newWallet() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  return { address: getAddressDecoder().decode(raw), sign: bytes => crypto.sign(null, Buffer.from(bytes), privateKey) };
}
const b64 = b => Buffer.from(b).toString('base64');
async function raw(name, body = {}, { cookie, origin = ORIGIN, type = 'application/json' } = {}) {
  return fetch(`${base}/v1/dash/${name}`, { method: 'POST', body: JSON.stringify(body),
    headers: { ...(type ? { 'Content-Type': type } : {}), ...(origin ? { Origin: origin } : {}), ...(cookie ? { Cookie: cookie } : {}) } });
}
const call = async (name, body, opts) => { const r = await raw(name, body, opts); return { status: r.status, headers: r.headers, ...(await r.json()) }; };
const proof = (w, fields, edit = x => x) => {
  const text = edit(signInText({ ...fields, address: w.address }));
  return { nonce: fields.nonce, signedMessage: b64(Buffer.from(text)), signature: b64(w.sign(Buffer.from(text))) };
};
async function signIn(w) {
  const n = await call('nonce', { purpose: 'signin' });
  const r = await call('signin', { account: w.address, ...proof(w, n.fields) });
  const sc = r.headers.get('set-cookie') ?? '';
  return { r, cookie: sc.split(';')[0], setCookie: sc, fields: n.fields };
}
const register = async (name, wallet) => (await fetch(`${base}/v1/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ name, wallet }) })).json();

const alice = newWallet(), bob = newWallet(), carol = newWallet();
const app = await register('Acme Notes', alice.address);
const other = await register('Bob App', bob.address);

log('== A. The page');
const page = await fetch(`${base}/dashboard`);
const html = await page.text(), csp = page.headers.get('content-security-policy') ?? '';
check('GET /dashboard serves the page', page.status === 200 && /<div id="app"/.test(html) && /text\/html/.test(page.headers.get('content-type')));
check('page runs only Backd\'s own scripts (CSP script-src \'self\', no inline)', /script-src 'self'(;|$)/.test(csp) && !/<script>(?!<)/.test(html) && !/unsafe-inline/.test(csp));
check('page can\'t be framed, no <base> or plug-ins', page.headers.get('x-frame-options') === 'DENY' && /frame-ancestors 'none'/.test(csp) && /base-uri 'none'/.test(csp) && /object-src 'none'/.test(csp));
check('page and its API are not open to other sites (no CORS)', !page.headers.get('access-control-allow-origin'));
for (const f of ['dashboard.mjs', 'siws.mjs', 'dashboard.css', 'swirl.css', 'icon-people.svg', 'icon-coin.svg']) {
  const r = await fetch(`${base}/dashboard/${f}`); await r.text();
  check(`/dashboard/${f} is served`, r.status === 200 && r.headers.get('x-content-type-options') === 'nosniff');
}
check('nothing else is served from the folder', (await fetch(`${base}/dashboard/index.html`)).status === 404 && (await fetch(`${base}/dashboard/..%2Fdash.mjs`)).status === 404);
const client = fs.readFileSync(new URL('../src/dashboard/dashboard.mjs', import.meta.url), 'utf8');
check('the page never asks a wallet to sign a transaction', !/signTransaction|signAndSendTransaction/.test(client));
check('the page never writes server text as HTML', !/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(client));

log('== B. Sign in with a wallet');
const n0 = await call('nonce', { purpose: 'signin' });
const f = n0.fields;
check('nonce: names this site, no Chain ID (any wallet network works), a one-time nonce and a 5-minute expiry',
  f.domain === host && f.uri === `${base}/dashboard` && !('chainId' in f) && /^[0-9a-f]{32}$/.test(f.nonce)
  && Date.parse(f.expirationTime) - Date.parse(f.issuedAt) === 5 * 60e3);
check('the message says it is not a payment and can\'t move money', /not a payment and cannot move money/.test(f.statement));
const text = signInText({ ...f, address: alice.address });
check('message is the standard Sign In With Solana text', text.startsWith(`${host} wants you to sign in with your Solana account:\n${alice.address}\n\n`) && /\nNonce: [0-9a-f]{32}\nIssued At: /.test(text));
const s1 = await call('signin', { account: alice.address, ...proof(alice, f) });
const cookieHdr = s1.headers.get('set-cookie') ?? '';
check('a right signature signs in', s1.status === 200 && s1.wallet === alice.address);
check('session cookie: __Host-, HttpOnly, Secure, SameSite=Strict, Path=/, 7 days',
  /^__Host-backd_session=[A-Za-z0-9_-]{43};/.test(cookieHdr) && /HttpOnly/.test(cookieHdr) && /Secure/.test(cookieHdr)
  && /SameSite=Strict/.test(cookieHdr) && /Path=\//.test(cookieHdr) && /Max-Age=2592000/.test(cookieHdr));
const aliceCookie = cookieHdr.split(';')[0];
const me = await call('me', {}, { cookie: aliceCookie });
check('me: the wallet and its app, found on their own', me.status === 200 && me.wallet === alice.address && me.apps.length === 1 && me.apps[0].appId === app.appId);
check('the session token is not stored in the data', !(await allText()).includes(aliceCookie.split('=')[1]));
check('no cookie, no data', (await call('me', {})).status === 401);
check('made-up cookie, no data', (await call('me', {}, { cookie: '__Host-backd_session=' + 'A'.repeat(43) })).status === 401);

log('== C. What must not sign in');
check('the same signed message twice (replay) is refused', (await call('signin', { account: alice.address, ...proof(alice, f) })).status === 401);
let n = (await call('nonce', { purpose: 'signin' })).fields;
check('a message for another site (phishing copy) is refused', (await call('signin', { account: alice.address, ...proof(alice, { ...n, domain: 'evil.example' }) })).status === 401);
n = (await call('nonce', { purpose: 'signin' })).fields;
check('another wallet\'s signature is refused', (await call('signin', { account: alice.address, ...proof(alice, n), signature: b64(bob.sign(Buffer.from(signInText({ ...n, address: alice.address })))) })).status === 401);
n = (await call('nonce', { purpose: 'signin' })).fields;
check('edited text is refused', (await call('signin', { account: alice.address, ...proof(alice, n, t => t.replace('Sign in', 'Send money')) })).status === 401);
n = (await call('nonce', { purpose: 'signin' })).fields;
check('a made-up nonce is refused', (await call('signin', { account: alice.address, ...proof(alice, { ...n, nonce: 'ab'.repeat(16) }) })).status === 401);
n = (await call('nonce', { purpose: 'signin' })).fields;
_travel(6 * 60e3);
check('a nonce older than 5 minutes is refused', (await call('signin', { account: alice.address, ...proof(alice, n) })).status === 401);
_resetCounts();

log('== D. Cross-site requests');
check('no Origin: refused', (await call('me', {}, { cookie: aliceCookie, origin: null })).status === 403);
check('another site\'s Origin: refused', (await call('me', {}, { cookie: aliceCookie, origin: 'https://evil.example' })).status === 403);
check('a plain form post (not JSON): refused', (await call('me', {}, { cookie: aliceCookie, type: 'text/plain' })).status === 415);
const pre = await fetch(`${base}/v1/dash/me`, { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } });
check('no CORS: a browser on another site can\'t call it', !pre.headers.get('access-control-allow-origin'));
check('GET is refused (only POST)', (await fetch(`${base}/v1/dash/me`)).status === 405);

log('== E. Only your own apps');
const bobIn = await signIn(bob);
const bobMe = await call('me', {}, { cookie: bobIn.cookie });
check('each wallet sees only apps paid into it', bobMe.apps.length === 1 && bobMe.apps[0].appId === other.appId);
check('someone else\'s app: not found', (await call('app', { appId: app.appId }, { cookie: bobIn.cookie })).status === 404);
check('someone else\'s minimum: can\'t change it', (await call('minimum', { appId: app.appId, minAmount: '9' }, { cookie: bobIn.cookie })).status === 404);
check('someone else\'s key: can\'t ask to swap it', (await call('nonce', { purpose: 'rotate-key', appId: app.appId }, { cookie: bobIn.cookie })).status === 404);
check('odd app ids find nothing', (await call('app', { appId: '__proto__' }, { cookie: aliceCookie })).status === 404);

log('== F. Supporters home');
const day = 864e5, t = Date.now() + 6 * 60e3;
await plant((d => {
  const add = (email, amt, ago, appId = app.appId) => {
    const sig = 'sig' + crypto.randomBytes(8).toString('hex');
    d.payments[sig] = { signature: sig, reference: 'ref-' + sig, email, app: appId, amountUsdc: amt, paidAt: t - ago * day };
    d.supporters[`${appId}:${email}`] = { email, app: appId, developer: 'W', activeUntil: t - ago * day + 30 * day, lastPayment: sig };
  };
  add('maya@example.com', 20, 1); add('jon@example.com', 5, 2); add('lee@example.org', 10.5, 10); add('old@example.com', 7, 45);
  add('bob-fan@example.com', 99, 1, other.appId);
  return d;
})({ payments: {}, supporters: {} }));
const home = await call('app', { appId: app.appId }, { cookie: aliceCookie });
check('active supporters: 3', home.activeSupporters === 3, String(home.activeSupporters));
check('USDC sent in the last 30 days: 35.5 (the 45-day-old one is left out)', home.usdcLast30Days === 35.5, String(home.usdcLast30Days));
check('list: active first, with email, last amount and access date; ended ones marked', home.supporters.length === 4 && home.supporters[0].email === 'maya@example.com'
  && home.supporters[0].lastAmount === 20 && home.supporters.at(-1).email === 'old@example.com' && home.supporters.at(-1).active === false);
check('another app\'s supporters never show', !JSON.stringify(home).includes('bob-fan'));
// the graph: the same payments as the card, as [time, USDC] summed per 15 minutes; no emails or wallets in it
const graph = home.paidLast30Days ?? [];
check('graph: 30-day payments add up to the card (35.5), oldest first, 15-minute slots', graph.length === 3 && graph.reduce((n, [, u]) => n + u, 0) === 35.5
  && graph.every(([at], i) => at % 900000 === 0 && (i === 0 || at > graph[i - 1][0])), JSON.stringify(graph));
check('graph: only times and amounts (no emails, no wallets)', graph.every(p => p.length === 2 && p.every(x => typeof x === 'number')));
const minR = await call('minimum', { appId: app.appId, minAmount: '2.5' }, { cookie: aliceCookie });
check('minimum amount can be changed (no signature needed)', minR.status === 200 && minR.minAmount === 2.5);
check('a silly minimum is refused', (await call('minimum', { appId: app.appId, minAmount: '-1' }, { cookie: aliceCookie })).status === 400);
check('the widget sees the new minimum', (await (await fetch(`${base}/v1/app-info`, { method: 'POST', body: JSON.stringify({ appId: app.appId }), headers: { 'Content-Type': 'application/json' } })).json()).minAmount === 2.5);
// accent colour (dashboard look only)
check('accent starts as rainbow', (await call('app', { appId: app.appId }, { cookie: aliceCookie })).accent === 'rainbow');
const accR = await call('accent', { appId: app.appId, accent: 'navy' }, { cookie: aliceCookie });
check('accent can be changed to a preset', accR.status === 200 && accR.accent === 'navy' && (await call('app', { appId: app.appId }, { cookie: aliceCookie })).accent === 'navy');
check('an accent outside the list is refused', (await call('accent', { appId: app.appId, accent: 'red;}body{' }, { cookie: aliceCookie })).status === 400);
check('someone else\'s accent: can\'t change it', (await call('accent', { appId: app.appId, accent: 'pink' }, { cookie: bobIn.cookie })).status === 404);
check('accent needs a session', (await call('accent', { appId: app.appId, accent: 'pink' })).status === 401);

log('== G. Swap the secret key');
check('a cookie alone can\'t swap it', (await call('rotate-key', { appId: app.appId }, { cookie: aliceCookie })).status === 401);
const rk = (await call('nonce', { purpose: 'rotate-key', appId: app.appId }, { cookie: aliceCookie })).fields;
check('the message says which app and what happens', rk.statement.includes('Acme Notes') && rk.statement.includes(app.appId) && /secret key/.test(rk.statement));
const delN = (await call('nonce', { purpose: 'delete', appId: app.appId }, { cookie: aliceCookie })).fields;
check('a signature made for "delete" can\'t swap the key', (await call('rotate-key', { appId: app.appId, proof: proof(alice, delN) }, { cookie: aliceCookie })).status === 401);
const rk2 = (await call('nonce', { purpose: 'rotate-key', appId: app.appId }, { cookie: aliceCookie })).fields;
check('a signature by another wallet can\'t swap it', (await call('rotate-key', { appId: app.appId, proof: { ...proof(alice, rk2), signature: b64(bob.sign(Buffer.from(signInText({ ...rk2, address: alice.address })))) } }, { cookie: aliceCookie })).status === 401);
const rot = await call('rotate-key', { appId: app.appId, proof: proof(alice, rk) }, { cookie: aliceCookie });
check('signed by the payout wallet: a new key, shown once', rot.status === 200 && /^sk_test_[a-f0-9]{48}$/.test(rot.apiKey));
const chk = async key => (await fetch(`${base}/v1/app-check`, { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` } })).status;
check('the old key stops working, the new one works', await chk(app.apiKey) === 401 && await chk(rot.apiKey) === 200);
check('the new key is stored only as a hash', !(await allText()).includes(rot.apiKey));
check('the same signature can\'t be used twice', (await call('rotate-key', { appId: app.appId, proof: proof(alice, rk) }, { cookie: aliceCookie })).status === 401);
_resetCounts();

log('== H. Change the payout wallet');
const ask = await call('nonce', { purpose: 'wallet', appId: app.appId, newWallet: carol.address }, { cookie: aliceCookie });
check('two messages: one for the current wallet, one for the new one', ask.current.statement.includes(carol.address) && /Receive the payouts/.test(ask.next.statement));
check('not a Solana address: refused', (await call('nonce', { purpose: 'wallet', appId: app.appId, newWallet: 'nope' }, { cookie: aliceCookie })).status === 400);
check('the current wallet alone can\'t move payouts (new wallet must prove it\'s theirs)',
  (await call('wallet', { appId: app.appId, newWallet: carol.address, current: proof(alice, ask.current), next: proof(alice, ask.next) }, { cookie: aliceCookie })).status === 401);
const ask2 = await call('nonce', { purpose: 'wallet', appId: app.appId, newWallet: carol.address }, { cookie: aliceCookie });
check('the new wallet alone can\'t take payouts', (await call('wallet', { appId: app.appId, newWallet: carol.address, current: proof(carol, ask2.current), next: proof(carol, ask2.next) }, { cookie: aliceCookie })).status === 401);
const ask3 = await call('nonce', { purpose: 'wallet', appId: app.appId, newWallet: carol.address }, { cookie: aliceCookie });
const evil = newWallet();
check('signatures made for one new wallet can\'t be pointed at another', (await call('wallet', { appId: app.appId, newWallet: evil.address, current: proof(alice, ask3.current), next: proof(carol, ask3.next) }, { cookie: aliceCookie })).status === 401);
const ask4 = await call('nonce', { purpose: 'wallet', appId: app.appId, newWallet: carol.address }, { cookie: aliceCookie });
const moved = await call('wallet', { appId: app.appId, newWallet: carol.address, current: proof(alice, ask4.current), next: proof(carol, ask4.next) }, { cookie: aliceCookie });
check('both wallets signed: payouts move', moved.status === 200 && moved.wallet === carol.address);
check('the app leaves the old wallet\'s dashboard', (await call('me', {}, { cookie: aliceCookie })).apps.length === 0);
const carolIn = await signIn(carol);
check('and shows up for the new wallet, supporters kept', (await call('app', { appId: app.appId }, { cookie: carolIn.cookie })).activeSupporters === 3);
_resetCounts();

log('== I. Delete the app');
await plant({ x402pending: { sigDel: { app: app.appId, email: 'agent@example.com', micro: '5000000', at: Date.now(), bind: [] },
  sigOther: { app: other.appId, email: 'agent@example.com', micro: '5000000', at: Date.now(), bind: [] } },
  x402lost: { keyDel: { app: app.appId, email: 'agent@example.com', micro: '5000000', at: Date.now() } } });
check('a cookie alone can\'t delete it', (await call('delete', { appId: app.appId }, { cookie: carolIn.cookie })).status === 401);
const dn = (await call('nonce', { purpose: 'delete', appId: app.appId }, { cookie: carolIn.cookie })).fields;
const del = await call('delete', { appId: app.appId, proof: proof(carol, dn) }, { cookie: carolIn.cookie });
check('signed: deleted', del.status === 200 && del.deleted === app.appId);
const after = await snapshot();
check('its supporters and payments are deleted too', !after.developers[app.appId] && !Object.values(after.supporters).some(s => s.app === app.appId)
  && !Object.values(after.payments).some(p => p.app === app.appId));
check('its unfinished agent (x402) payment claims, which hold emails, are deleted too', !after.x402pending.sigDel && !after.x402lost.keyDel && !!after.x402pending.sigOther);
await plant({ x402pending: { sigOrphan: { app: 'app_0000000000000000', email: 'old@example.com', micro: '5000000', at: Date.now(), bind: [] } } });
await (await import('../src/x402.mjs')).sweepPending().catch(() => {});
check('the daily sweep drops agent claims whose app no longer exists', !(await snapshot()).x402pending.sigOrphan);
check('the other app is untouched', !!after.developers[other.appId] && Object.values(after.supporters).some(s => s.app === other.appId));
check('its Support button stops working', (await fetch(`${base}/v1/app-info`, { method: 'POST', body: JSON.stringify({ appId: app.appId }), headers: { 'Content-Type': 'application/json' } })).status === 404);
const meNow = await call('me', {}, { cookie: carolIn.cookie });
check('no apps left: the first-visit screen gets the setup prompt with this wallet in it', meNow.apps.length === 0 && meNow.setupPrompt.includes(carol.address) && /\/setup\./.test(meNow.setupPrompt));

log('== J. Sign out');
const so = await call('signout', {}, { cookie: bobIn.cookie });
check('sign-out clears the cookie', so.status === 200 && /Max-Age=0/.test(so.headers.get('set-cookie') ?? ''));
check('and ends the session on the server (the old cookie no longer works)', (await call('me', {}, { cookie: bobIn.cookie })).status === 401);

log('== K. Limits and logs');
_resetCounts();
let last;
for (let i = 0; i <= D.NONCES_PER_HOUR; i++) last = await call('nonce', { purpose: 'signin' });
check(`sign-in tries: ${D.NONCES_PER_HOUR} an hour from one place, then wait`, last.status === 429);
_resetCounts();
for (let i = 0; i < D.BAD_SIGNS_PER_HOUR; i++) { const nn = (await call('nonce', { purpose: 'signin' })).fields; await call('signin', { account: alice.address, ...proof(bob, nn) }); }
const nn = (await call('nonce', { purpose: 'signin' })).fields;
check(`after ${D.BAD_SIGNS_PER_HOUR} bad signatures that place waits, even with a right one`, (await call('signin', { account: alice.address, ...proof(alice, nn) })).status === 429);
_resetCounts();
let lastD;
for (let i = 0; i <= D.DASH_PER_HOUR; i++) { lastD = await raw('me', {}, { cookie: carolIn.cookie }); await lastD.arrayBuffer(); if (lastD.status === 429) break; }
check(`every dashboard call is limited per place (${D.DASH_PER_HOUR} an hour)`, lastD.status === 429);
check('no emails, keys or session tokens in the server log', !serverLog.some(l => /@|sk_test_|backd_session/.test(l)), serverLog.join(' | '));
const vj = JSON.parse(fs.readFileSync(new URL('../vercel.json', import.meta.url)));
check('Vercel ships the dashboard files with the engine', /src\/dashboard\/\*/.test(vj.functions['api/index.mjs'].includeFiles));

// L. Phones: no wallet in a phone browser, so the page offers the wallets' own "open in app" links
const pageJs = fs.readFileSync(new URL('../src/dashboard/dashboard.mjs', import.meta.url), 'utf8');
const pageCss = fs.readFileSync(new URL('../src/dashboard/dashboard.css', import.meta.url), 'utf8');
check('phone sign-in (no wallet in the browser) asks Backd for the wallet apps\' sign-in links, as real links', /if \(!ws\.length && isPhone\(\)\) return phoneWallets/.test(pageJs) && /api\('phone-start', \{ oneStep:/.test(pageJs) && /h\('a', \{ class: 'btn', href: links\[id\]/.test(pageJs));
check('back from the wallet app: the answer is cleared from the address bar', /history\.replaceState\(null, '', location\.pathname\)/.test(pageJs));
check('sign-in glow uses the site\'s small strip, not a full-size blurred conic (hard box on iPhone)', !/@property --a|background: inherit; filter: blur/.test(pageCss));

// M. The graph: our own SVG (no chart library), every style set through the CSSOM (the CSP allows no style attributes)
check('graph is drawn by the page itself (no chart library, no inline style attributes)', /function paidChart/.test(pageJs) && !/['"]style['"]\s*:|setAttribute\(['"]style/.test(pageJs) && !/from ['"](?!\/)/.test(pageJs));
check('graph draws in once and stays still under reduced motion', /@keyframes chart-draw/.test(pageCss) && /prefers-reduced-motion: reduce\)\s*{\s*\*, \*::before, \*::after { animation: none !important/.test(pageCss));
check('graph: a finger reads it without scrolling the page (touch-action none, pointer captured)', /\.chart \.plot \{[^}]*touch-action: none/.test(pageCss) && /setPointerCapture/.test(pageJs));
check('graph: colour from the glow colours, or the picked accent', /--c1: var\(--g1\)/.test(pageCss) && /:root:not\(\[data-accent="rainbow"\]\) \.trend/.test(pageCss));
check('dashboard is dark only, like the site', !/prefers-color-scheme|data-theme|color-scheme: light/.test(pageCss) && /:root \{[^}]*color-scheme: dark;[^}]*--bg: #09090A;/.test(pageCss)
  && /<meta name="color-scheme" content="dark">/.test(fs.readFileSync(new URL('../src/dashboard/index.html', import.meta.url), 'utf8')));
check('sample dashboard has graph data that adds up to its card', /paidLast30Days: live\.map/.test(pageJs));
check('first visit: "Backd" in the title drawn as the logo, word kept as text (like the site\'s Get started title)', /h\('h1', \{\}, 'Add ', inlineLogo\(\), ' to your app'\)/.test(pageJs) && /h\('span', \{ class: 'inline-logo' \}, 'Backd', svg\)/.test(pageJs) && /\.inline-logo \{[^}]*color: transparent/.test(pageCss));

// N. Several addresses (KNOWN_HOSTS): live, the signed message names whichever of this copy's own
// addresses the page was opened on; any other host falls back to the public address.
{
  const { siteOf } = await import('../src/dash.mjs');
  const was = process.env.VERCEL; process.env.VERCEL = '1';
  const at = h => siteOf({ headers: { host: h } });
  const { KNOWN_HOSTS, SITE_HOST } = await import('../site.config.mjs');
  for (const h of KNOWN_HOSTS) check(`live sign-in on ${h} names ${h}`, at(h).domain === h && at(h).origin === `https://${h}`);
  check('any other host (forged or preview) gets the public address, never its own', at('evil.example').domain === SITE_HOST && at('backd-git-x.vercel.app').domain === SITE_HOST);
  if (was === undefined) delete process.env.VERCEL; else process.env.VERCEL = was;
}

// O. Sign in from a phone's own browser (2026-12-07): the wallet app's documented connect + signMessage
// links (Phantom, Solflare), the pending sign-in kept on the server and tied to the browser that started it.
// Here the test plays the wallet app: it reads Backd's link, answers encrypted, and signs like the app would.
{
  log('== O. Sign in from a phone browser (wallet app links)');
  const nacl = (await import('tweetnacl')).default;
  const { getBase58Encoder, getBase58Decoder } = await import('@solana/kit');
  const enc58 = b => getBase58Decoder().decode(Uint8Array.from(b)), dec58 = s => Uint8Array.from(getBase58Encoder().encode(s));
  _resetCounts();
  const cookiesOf = r => r.headers.getSetCookie();
  const jar = r => cookiesOf(r).map(c => c.split(';')[0]).filter(c => !/=$/.test(c)).join('; ');
  async function startPhone(cookie, body = {}) {
    const r = await raw('phone-start', body, { cookie }); const j = await r.json();
    return { j, r, cookie: jar(r), set: cookiesOf(r) };
  }
  // the wallet app: open Backd's connect link, approve, send back the encrypted address + its own session
  function walletConnect(link, w, id = 'phantom') {
    const u = new URL(link), keys = nacl.box.keyPair();
    const dappPub = dec58(u.searchParams.get('dapp_encryption_public_key'));
    const shared = nacl.box.before(dappPub, keys.secretKey), nonce = nacl.randomBytes(24);
    const data = nacl.box.after(Buffer.from(JSON.stringify({ public_key: w.address, session: 'wallet-session-xyz' })), nonce, shared);
    return { shared, u, body: { [`${id}_encryption_public_key`]: enc58(keys.publicKey), nonce: enc58(nonce), data: enc58(data) } };
  }
  // the wallet app: open Backd's signMessage link, read the text, sign it with this wallet
  function walletSign(link, shared, w, edit = x => x) {
    const u = new URL(link);
    const req = JSON.parse(Buffer.from(nacl.box.open.after(dec58(u.searchParams.get('payload')), dec58(u.searchParams.get('nonce')), shared)).toString('utf8'));
    const text = Buffer.from(dec58(req.message)).toString('utf8');
    const nonce = nacl.randomBytes(24);
    const data = nacl.box.after(Buffer.from(JSON.stringify({ signature: enc58(w.sign(Buffer.from(edit(text)))) })), nonce, shared);
    return { req, text, u, body: { nonce: enc58(nonce), data: enc58(data) } };
  }

  const s1 = await startPhone();
  const pl = new URL(s1.j.links.phantom), sl = new URL(s1.j.links.solflare);
  check('start: Phantom gets its one-step signIn link, Solflare its documented connect link', pl.origin + pl.pathname === 'https://phantom.com/ul/v1/signIn' && sl.origin + sl.pathname === 'https://solflare.com/ul/v1/connect');
  check('connect link holds only what the protocol needs (this site, a public key, the way back)',
    [...sl.searchParams.keys()].sort().join() === 'app_url,dapp_encryption_public_key,redirect_link' && sl.searchParams.get('app_url') === ORIGIN
    && sl.searchParams.get('redirect_link') === `${ORIGIN}/dashboard?wallet_step=connect` && dec58(sl.searchParams.get('dapp_encryption_public_key')).length === 32);
  {
    const f = JSON.parse(Buffer.from(dec58(pl.searchParams.get('payload'))).toString('utf8'));
    check('Phantom signIn link: the same plus the sign-in text\'s fields (this site, one-time nonce, expiry, no Chain ID, nothing secret)',
      [...pl.searchParams.keys()].sort().join() === 'app_url,dapp_encryption_public_key,payload,redirect_link' && f.domain === host && f.uri === `${ORIGIN}/dashboard`
      && /^[0-9a-f]{32}$/.test(f.nonce) && !!f.expirationTime && !('chainId' in f) && !('address' in f));
    check('with one-step turned off (after a wallet error on that phone), Phantom gets the connect link', new URL((await startPhone(undefined, { oneStep: false })).j.links.phantom).pathname === '/ul/v1/connect');
  }
  const pc = s1.set.find(c => c.startsWith('__Host-backd_phone=')) ?? '';
  check('pending sign-in tied to this browser: __Host- cookie, HttpOnly, Secure, SameSite=Lax, 10 minutes', /HttpOnly/.test(pc) && /Secure/.test(pc) && /SameSite=Lax/.test(pc) && /Max-Age=600/.test(pc) && /Path=\//.test(pc));
  check('the cookie\'s token is not in any link', !JSON.stringify(s1.j).includes(pc.split(';')[0].split('=')[1]));

  const c1 = walletConnect(s1.j.links.phantom, alice);
  check('back from the wallet in ANOTHER browser (no cookie): refused, nothing signed in', (await call('phone-connect', c1.body)).error === 'no_phone_signin');
  const r1 = await raw('phone-connect', c1.body, { cookie: s1.cookie }); const j1 = await r1.json();
  check('back from the wallet: Backd answers with the wallet\'s signMessage link', r1.status === 200 && j1.wallet === 'Phantom' && j1.address === alice.address
    && new URL(j1.link).origin + new URL(j1.link).pathname === 'https://phantom.com/ul/v1/signMessage');
  check('no session cookie yet (only an address was shared)', !cookiesOf(r1).some(c => c.startsWith('__Host-backd_session=')));
  const ml = new URL(j1.link);
  check('signMessage link holds only what the protocol needs (public key, nonce, way back, encrypted request)',
    [...ml.searchParams.keys()].sort().join() === 'dapp_encryption_public_key,nonce,payload,redirect_link' && ml.searchParams.get('redirect_link') === `${ORIGIN}/dashboard?wallet_step=sign`
    && !j1.link.includes(alice.address));
  const sg = walletSign(j1.link, c1.shared, alice);
  check('the wallet is asked to sign the usual sign-in text: this site, a one-time nonce, an expiry, no Chain ID',
    sg.text.startsWith(`${host} wants you to sign in with your Solana account:\n${alice.address}`) && /\nNonce: [0-9a-f]{32}\n/.test(sg.text) && /Expiration Time: /.test(sg.text) && !/Chain ID/.test(sg.text)
    && sg.req.session === 'wallet-session-xyz' && sg.req.display === 'utf8');
  const sCookie = jar(r1) || s1.cookie;
  check('the signature can\'t finish in another browser', (await call('phone-finish', sg.body)).error === 'no_phone_signin');
  const f1 = await raw('phone-finish', sg.body, { cookie: sCookie }); const fj = await f1.json();
  const sess = cookiesOf(f1).find(c => c.startsWith('__Host-backd_session=')) ?? '';
  check('signed: a session starts for that wallet (same secure cookie as a computer sign-in)', f1.status === 200 && fj.wallet === alice.address && /HttpOnly/.test(sess) && /SameSite=Strict/.test(sess));
  check('and the pending sign-in is ended (its cookie cleared)', cookiesOf(f1).some(c => /^__Host-backd_phone=;/.test(c) && /Max-Age=0/.test(c)));
  const me = await call('me', {}, { cookie: sess.split(';')[0] });
  check('signed in from the phone browser: the dashboard knows the wallet', me.wallet === alice.address && Array.isArray(me.apps));
  check('the same signature can\'t be used twice', (await call('phone-finish', sg.body, { cookie: sCookie })).status === 409);
  check('the same connect answer can\'t be used twice', (await call('phone-connect', c1.body, { cookie: s1.cookie })).status === 409);

  // Remembered wallet (2026-12-07): after a signed sign-in the phone remembers the wallet, so the next
  // sign-in is one trip (signMessage only, no connect).
  const wc = cookiesOf(f1).find(c => c.startsWith('__Host-backd_wallet=')) ?? '';
  check('signed in on a phone: the wallet is remembered (__Host- cookie, HttpOnly, Secure, SameSite=Lax, 90 days)',
    /^__Host-backd_wallet=[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43};/.test(wc) && /HttpOnly/.test(wc) && /Secure/.test(wc) && /SameSite=Lax/.test(wc) && /Max-Age=7776000/.test(wc));
  const walletCookie = wc.split(';')[0];
  {
    const { kvGet } = await import('../src/store.mjs');
    const rid = walletCookie.split('=')[1].split('.')[0];
    const stored = JSON.stringify(await kvGet(`dlink:${crypto.createHash('sha256').update(rid).digest('hex')}`));
    check('what is remembered is stored encrypted (no address, wallet session or key readable on the server)',
      stored.length > 50 && !stored.includes(alice.address) && !stored.includes('wallet-session-xyz') && !stored.includes(Buffer.from(c1.shared).toString('base64')));
  }
  check('the remembered-wallet cookie alone signs nobody in', (await call('me', {}, { cookie: walletCookie })).status === 401);
  const s2 = await startPhone(walletCookie);
  check('next sign-in on that phone: Backd offers the remembered wallet, straight to signMessage (one trip)',
    s2.j.remembered?.wallet === 'Phantom' && s2.j.remembered?.address === alice.address && s2.j.remembered.link.startsWith('https://phantom.com/ul/v1/signMessage?') && !!s2.j.links.phantom);
  const q2 = walletSign(s2.j.remembered.link, c1.shared, alice);
  check('it asks for the usual sign-in text, with the wallet\'s existing session', q2.text.startsWith(`${host} wants you to sign in with your Solana account:\n${alice.address}`) && q2.req.session === 'wallet-session-xyz');
  check('the one-trip signature can\'t finish in another browser', (await call('phone-finish', q2.body, { cookie: walletCookie })).error === 'no_phone_signin');
  const f2 = await raw('phone-finish', q2.body, { cookie: `${s2.cookie}; ${walletCookie}` }); const f2j = await f2.json();
  check('one trip: signed in', f2.status === 200 && f2j.wallet === alice.address && cookiesOf(f2).some(c => c.startsWith('__Host-backd_session=')));
  check('the remembered wallet is kept (same cookie, 90 days again)', cookiesOf(f2).some(c => c.startsWith(walletCookie + ';') && /Max-Age=7776000/.test(c)));
  {
    const s = await startPhone(walletCookie), bad = walletSign(s.j.remembered.link, c1.shared, bob);
    check('one trip: a different wallet\'s signature is refused', (await call('phone-finish', bad.body, { cookie: `${s.cookie}; ${walletCookie}` })).status === 401);
  }
  {
    const [name, val] = walletCookie.split('='), [rid] = val.split('.');
    const s = await startPhone(`${name}=${rid}.${'A'.repeat(43)}`);
    check('a remembered-wallet cookie with the wrong key: nothing offered, cookie dropped', s.j.remembered === null && s.set.some(c => /^__Host-backd_wallet=;/.test(c)));
  }
  {
    const s = await startPhone(walletCookie);
    await call('phone-finish', { errorCode: '4001', errorMessage: 'User rejected the request.' }, { cookie: `${s.cookie}; ${walletCookie}` });
    check('cancelled in the wallet: the wallet stays remembered', !!(await startPhone(walletCookie)).j.remembered);
    const s3 = await startPhone(walletCookie);
    await call('phone-finish', { errorCode: '-32603', errorMessage: 'Invalid session' }, { cookie: `${s3.cookie}; ${walletCookie}` });
    check('the wallet refuses the old connect: it is forgotten, the next sign-in connects again', (await startPhone(walletCookie)).j.remembered === null);
  }
  {
    const s = await startPhone(), c = walletConnect(s.j.links.phantom, alice);
    const r = await raw('phone-connect', c.body, { cookie: s.cookie }); const j = await r.json();
    await call('phone-connect', c.body, { cookie: s.cookie }); // replayed while waiting for the signature
    check('a replayed step ends the pending sign-in (the real signature is refused after it)', (await call('phone-finish', walletSign(j.link, c.shared, alice).body, { cookie: s.cookie })).error === 'no_phone_signin');
  }

  // someone else's wallet signs, or the text is changed, or the answer is tampered with
  {
    const s = await startPhone(), c = walletConnect(s.j.links.phantom, alice);
    const r = await raw('phone-connect', c.body, { cookie: s.cookie }); const j = await r.json(); const ck = jar(r) || s.cookie;
    const bad = walletSign(j.link, c.shared, bob);
    check('a signature from a different wallet is refused', (await call('phone-finish', bad.body, { cookie: ck })).status === 401);
  }
  {
    const s = await startPhone(), c = walletConnect(s.j.links.phantom, alice);
    const r = await raw('phone-connect', c.body, { cookie: s.cookie }); const j = await r.json(); const ck = jar(r) || s.cookie;
    const bad = walletSign(j.link, c.shared, alice, t => t.replace(host, 'evil.example'));
    check('a signature over changed text (another domain) is refused', (await call('phone-finish', bad.body, { cookie: ck })).status === 401);
  }
  {
    const s = await startPhone(), c = walletConnect(s.j.links.phantom, alice);
    const tampered = { ...c.body, data: enc58(dec58(c.body.data).map((x, i) => i === 3 ? x ^ 1 : x)) };
    check('a tampered wallet answer is refused', (await call('phone-connect', tampered, { cookie: s.cookie })).status === 401);
  }
  {
    const s = await startPhone();
    check('cancelled in the wallet: Backd says so and the pending sign-in ends',
      (await call('phone-connect', { errorCode: '4001', errorMessage: 'User rejected the request.' }, { cookie: s.cookie })).error === 'cancelled'
      && (await call('phone-connect', walletConnect(s.j.links.phantom, alice).body, { cookie: s.cookie })).error === 'no_phone_signin');
  }
  {
    const s = await startPhone(), c = walletConnect(s.j.links.solflare, carol, 'solflare');
    const r = await raw('phone-connect', c.body, { cookie: s.cookie }); const j = await r.json(); const ck = jar(r) || s.cookie;
    check('Solflare: same scheme, its own signMessage address', j.wallet === 'Solflare' && j.link.startsWith('https://solflare.com/ul/v1/signMessage?'));
    const sgn = walletSign(j.link, c.shared, carol);
    check('Solflare: signed in', (await call('phone-finish', sgn.body, { cookie: ck })).wallet === carol.address);
  }
  {
    const s = await startPhone(), c = walletConnect(s.j.links.phantom, alice);
    _travel(11 * 60e3);
    check('a sign-in left for more than 10 minutes can\'t be finished', (await call('phone-connect', c.body, { cookie: s.cookie })).error === 'no_phone_signin');
  }
  check('phone sign-in calls come only from Backd\'s own page (Origin checked)', (await raw('phone-start', {}, { origin: 'https://evil.example' })).status === 403);
  check('no wallet session tokens in the server log', !serverLog.some(l => /wallet-session-xyz/.test(l)));

  // Phantom's one-step signIn (2026-12-07): connect + sign in one trip, signature checked over Backd's exact text.
  // The test plays Phantom: it builds the Sign In With Solana text from the link's fields, signs it, and answers encrypted.
  function walletSignIn(link, w, { edit = x => x, signer = w } = {}) {
    const u = new URL(link), keys = nacl.box.keyPair();
    const shared = nacl.box.before(dec58(u.searchParams.get('dapp_encryption_public_key')), keys.secretKey);
    const f = JSON.parse(Buffer.from(dec58(u.searchParams.get('payload'))).toString('utf8'));
    const text = Buffer.from(edit(signInText({ ...f, address: w.address })));
    const nonce = nacl.randomBytes(24);
    const data = nacl.box.after(Buffer.from(JSON.stringify({ address: w.address, session: 'wallet-session-xyz',
      signedMessage: enc58(text), signature: enc58(signer.sign(text)) })), nonce, shared);
    return { shared, body: { phantom_encryption_public_key: enc58(keys.publicKey), nonce: enc58(nonce), data: enc58(data) } };
  }
  _resetCounts();
  {
    const s = await startPhone(), a = walletSignIn(s.j.links.phantom, carol);
    const r = await raw('phone-connect', a.body, { cookie: s.cookie }); const j = await r.json();
    const sc = cookiesOf(r).find(c => c.startsWith('__Host-backd_session=')) ?? '';
    check('Phantom one-step: signed in after ONE trip (same secure session cookie)', r.status === 200 && j.signedIn === true && j.wallet === carol.address && /HttpOnly/.test(sc) && /SameSite=Strict/.test(sc));
    check('Phantom one-step: the wallet is remembered for next time', cookiesOf(r).some(c => /^__Host-backd_wallet=[A-Za-z0-9_-]{22}\./.test(c)));
    check('Phantom one-step: the dashboard knows the wallet', (await call('me', {}, { cookie: sc.split(';')[0] })).wallet === carol.address);
    check('Phantom one-step: the same answer can\'t be used twice', (await call('phone-connect', a.body, { cookie: s.cookie })).status === 409);
  }
  {
    const s = await startPhone(), a = walletSignIn(s.j.links.phantom, carol, { edit: t => t.replace('\nNonce:', '\nChain ID: solana:mainnet\nNonce:') });
    const j = await call('phone-connect', a.body, { cookie: s.cookie });
    check('Phantom one-step: a signature over different text is not accepted; it goes on to the second trip instead',
      !j.signedIn && j.link?.startsWith('https://phantom.com/ul/v1/signMessage?') && !j.headers.get('set-cookie')?.includes('__Host-backd_session=A'));
    const sg = walletSign(j.link, a.shared, carol);
    check('... and the second trip signs in as before', (await call('phone-finish', sg.body, { cookie: s.cookie })).wallet === carol.address);
  }
  {
    const s = await startPhone(), a = walletSignIn(s.j.links.phantom, carol, { signer: bob });
    const j = await call('phone-connect', a.body, { cookie: s.cookie });
    check('Phantom one-step: another wallet\'s signature signs nobody in (falls back to the second trip)', !j.signedIn && !!j.link && j.status === 200);
  }
}

// P. Security review 2026-12-07: domain binding per address, a new token each sign-in, sign out everywhere,
// sign-ins and the big changes in the security log.
{
  log('== P. Sign-in hardening (security review 2026-12-07)');
  _resetCounts();
  const { sql } = await import('../src/store.mjs');
  // the same server under another of its addresses (127.0.0.1 here, like a new and an old address live)
  const other = `http://127.0.0.1:${srv.port}`;
  const callAt = async (name, body, cookie) => { const r = await fetch(`${other}/v1/dash/${name}`, { method: 'POST', body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', Origin: other, ...(cookie ? { Cookie: cookie } : {}) } }); return { status: r.status, headers: r.headers, ...(await r.json()) }; };
  const n1 = await call('nonce', { purpose: 'signin' });
  check('a sign-in signed for one Backd address can\'t be used on the other', (await callAt('signin', { account: alice.address, ...proof(alice, n1.fields) })).status === 401);
  const n2 = (await callAt('nonce', { purpose: 'signin' })).fields;
  check('each address signs in with its own name in the text', n2.domain === `127.0.0.1:${srv.port}` && (await callAt('signin', { account: alice.address, ...proof(alice, n2) })).wallet === alice.address);

  const a1 = await signIn(alice);
  const n3 = (await call('nonce', { purpose: 'signin' })).fields;
  const a2 = await call('signin', { account: alice.address, ...proof(alice, n3) }, { cookie: a1.cookie });
  const a2cookie = (a2.headers.get('set-cookie') ?? '').split(';')[0];
  check('signing in again gives a new token and ends the browser\'s old one', a2cookie && a2cookie !== a1.cookie
    && (await call('me', {}, { cookie: a1.cookie })).status === 401 && (await call('me', {}, { cookie: a2cookie })).status === 200);

  const phone = await signIn(alice), laptop = await signIn(alice), bobNow = await signIn(bob);
  const ev = await call('signout-everywhere', {}, { cookie: laptop.cookie });
  check('sign out everywhere: this browser\'s cookie is cleared', ev.status === 200 && /Max-Age=0/.test(ev.headers.get('set-cookie') ?? ''));
  check('sign out everywhere: every session of that wallet ends (other phone too)', (await call('me', {}, { cookie: phone.cookie })).status === 401
    && (await call('me', {}, { cookie: laptop.cookie })).status === 401 && (await call('me', {}, { cookie: a2cookie })).status === 401);
  check('sign out everywhere: other wallets stay signed in', (await call('me', {}, { cookie: bobNow.cookie })).status === 200);
  _travel(5);
  const back = await signIn(alice);
  check('sign out everywhere: signing in again afterwards works', (await call('me', {}, { cookie: back.cookie })).status === 200);
  check('sign out everywhere needs a session', (await call('signout-everywhere', {})).status === 401);
  check('the settings screen offers "Sign out everywhere"', /'Sign out everywhere'/.test(pageJs) && /api\('signout-everywhere'\)/.test(pageJs));

  const kinds = new Set((await sql('select kind from security_events')).map(r => r.kind));
  check('security log: sign-ins, key swaps, payout wallet changes, app deletes and sign out everywhere are recorded',
    ['signin', 'key_swapped', 'payout_wallet_changed', 'app_deleted', 'signout_everywhere'].every(k => kinds.has(k)), [...kinds].join(','));
  const details = (await sql('select detail from security_events')).map(r => r.detail ?? '').join(' ');
  check('security log keeps no full wallet addresses, emails or tokens', !details.includes(alice.address) && !details.includes(bob.address) && !/@/.test(details));
}

await srv.close();
log(`\n${pass} passed, ${fail} failed`);
fs.writeFileSync(new URL('./step11-dashboard-log.txt', import.meta.url), out.join('\n') + '\n');
process.exit(fail ? 1 : 0);
