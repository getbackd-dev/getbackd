// Step 19: Pay by Card rehearsal (src/card.mjs "rehearsal"). Offline, with step 17's stand-ins.
// A rehearsal stands in for ONE thing: Coinbase saying the card payment is done. It must be:
//   A. Refused on real money, outside the demo app, without the test wallet, with the switch off, and
//      when the screen didn't ask for it (no Coinbase order is ever turned into one, nothing changes for others)
//   B. Behind every check a real order passes (Coinbase sign-in of this email, confirmed mobile, Send usable)
//   C. The real path after it: no Coinbase order, no card; test USDC sent once, only to the supporter's own
//      wallet; the record, the sweep and the one reminder work as for a real order; Coinbase never asked
//   D. Unforgeable: an order id Backd didn't make is unknown; another link can't read it
//   E. Rate limited: per person, per hour, per day
//   F. Invisible unless asked: the demo page and the site don't mention it; only #backd-card-rehearsal in the demo
//      app turns it on in the widget; the card screen labels it; built scripts match their sources
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
process.env.BACKD_DB ??= 'db-step19.json';
process.env.BACKD_SECRET ??= 'test-secret-' + Math.random();
process.env.BACKD_QUIET = '1';
for (const k of ['RESEND_API_KEY', 'BACKD_EMAIL', 'VERCEL', 'CDP_API_KEY_ID', 'CDP_API_KEY_SECRET', 'BACKD_CARD_CHECKOUT', 'BACKD_CARD_TEST_FUNDER_KEY', 'BACKD_CARD_DOMAIN_FILE', 'BACKD_NETWORK', 'BACKD_DEMO_WALLET']) delete process.env[k];
process.env.BACKD_CDP_PROJECT_ID ??= '00000000-0000-4000-8000-000000000000'; // a stand-in Coinbase project id (copies run elsewhere have none in site.config.mjs)
fs.existsSync(process.env.BACKD_DB) && fs.unlinkSync(process.env.BACKD_DB);

const { chain, usdcAccountOf } = await import('../src/solana.mjs');
const { registerDeveloper } = await import('../src/access.mjs');
const { startServer } = await import('../src/server.mjs');
const { _resetCounts, _travel, _resetClock, sql } = await import('../src/store.mjs');
const card = await import('../src/card.mjs');
const { setFacilitator, X402_NETWORK } = await import('../src/x402.mjs');
const { _coverUp, coverAvailable, buildCoveredTx } = await import('../src/feecover.mjs');
const { generateKeyPairSigner } = await import('@solana/kit');

const out = []; const log = (...a) => { const s = a.join(' '); console.log(s); out.push(s); };
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { ok ? pass++ : fail++; log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`); };
const shots = process.env.SHOTS_DIR;

// ---- stand-ins: the chain's USDC balances, Coinbase's API, the devnet test wallet ----
const balances = new Map(); // owner -> units
const realBalance = chain.tokenBalance;
const ataOwner = new Map();
chain.tokenBalance = async ata => balances.get(ataOwner.get(String(ata))) ?? 0n;
const fund = async (owner, units) => { ataOwner.set(String(await usdcAccountOf(owner)), owner); balances.set(owner, units); };
const DEV = '9vq69Wbkwx1t3apaCvpCAe1vhfXLyP38iX3A57ojSZNa';      // the app's payout wallet
const SUP = '2cZm31HMBKWMr6MiM6G4px3ooPkR9uMnXh1aHyuEXu58';      // the supporter's Coinbase wallet
const EVIL = '3sHuuPmGQ5tPDoqd6DfJKjUJHx6hrYQSkzrXr5pXbiKA';     // an address a forged request would like
await fund(SUP, 0n);
// The fee-free service (x402 facilitator) that "Send" relies on, and the chain questions around it, stood in:
// up and usable unless a test says otherwise.
const FEE_PAYER = String((await generateKeyPairSigner()).address);
let facUp = true, devHasUsdcAccount = true;
const useFacilitator = () => { setFacilitator({
  getSupported: async () => { if (!facUp) throw new Error('connect ECONNREFUSED'); return { kinds: [{ x402Version: 2, scheme: 'exact', network: X402_NETWORK, extra: { feePayer: FEE_PAYER } }], extensions: [], signers: {} }; },
  verify: async () => ({ isValid: false, invalidReason: 'stand-in' }), settle: async () => ({ success: false, errorReason: 'stand-in', transaction: '' }),
}); _coverUp(); };
useFacilitator();
chain.accountOwner = async () => devHasUsdcAccount ? 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' : null;
chain.solBalance = async () => 0n; // a Coinbase wallet holds no SOL
chain.recentPriorityFees = async () => [];
chain.latestBlockhash = async () => ({ blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 1n });
const calls = []; let users = {}, orderState = 'ONRAMP_ORDER_STATUS_PROCESSING', orderN = 0;
const coinbaseStandIn = async (method, p, body) => {
  calls.push({ method, path: p, body });
  if (p === '/platform/v2/end-users/auth/validate-token') {
    const u = users[body.accessToken];
    return u ? { status: 200, body: u } : { status: 401, body: { errorType: 'unauthorized', errorMessage: 'bad token' } };
  }
  if (p === '/platform/v2/onramp/verifications') return { status: 201, body: { verificationId: `onramp_verification_00000000-0000-4000-8000-${String(body.destination).replace(/\D/g, '').slice(-12).padStart(12, '0')}`, otpExpiresAt: new Date(Date.now() + 600e3).toISOString() } };
  if (/\/verifications\/onramp_verification_[^/]+\/submit$/.test(p)) return body.otpCode === '000000'
    ? { status: 200, body: { verificationId: p.split('/').at(-2), verificationExpiresAt: new Date(Date.now() + 60 * 864e5).toISOString() } }
    : { status: 400, body: { errorType: 'otp_verification_code_invalid', errorMessage: 'OTP verification failed' } };
  if (p === '/platform/v2/onramp/orders' && method === 'POST') {
    const id = `ord-${++orderN}-0000`;
    return { status: 201, body: { order: { orderId: id, status: 'ONRAMP_ORDER_STATUS_PENDING_PAYMENT', destinationAddress: body.destinationAddress },
      paymentLink: { url: `https://pay.coinbase.com/v2/api-onramp/apple-pay?sessionToken=x${id}`, paymentLinkType: 'PAYMENT_LINK_TYPE_APPLE_PAY_BUTTON' } } };
  }
  if (p.startsWith('/platform/v2/onramp/orders/')) return { status: 200, body: { order: { orderId: p.split('/').pop(), status: orderState } } };
  return { status: 404, body: { errorType: 'not_found' } };
};
card._setCoinbase(coinbaseStandIn);
const sent = [];
card._setTestUsdc(async (to, units) => { sent.push({ to, units }); return 'sig' + sent.length; });
const user = (email, wallet = SUP, id = 'user-1') => ({ userId: id, authenticationMethods: [{ type: 'email', email }], solanaAccounts: [wallet], solanaAccountObjects: [{ address: wallet }], createdAt: '2026-12-09T00:00:00Z' });
users = { 'tok-sam-000000000000000': user('sam@example.com'), 'tok-sam2-0000000000000000': user('sam@example.com', SUP, 'user-9'), 'tok-other-00000000000000': user('other@example.com', SUP, 'user-2'),
  'tok-devwallet-000000000000': user('sam@example.com', DEV, 'user-3') };

const logged = [];
const origLog = console.log;
console.log = (...a) => { logged.push(a.join(' ')); origLog(...a); };

process.env.BACKD_DEMO_WALLET = DEV;
process.env.BACKD_TRUST_PROXY = '1'; // the limit tests below come from many addresses
const { ensureDemoApp, DEMO_APP_ID } = await import('../src/demo.mjs');
await ensureDemoApp(() => {});
const other = await registerDeveloper({ name: 'RealApp', wallet: EVIL, minUsdc: 1 });
const srv = await startServer({ port: 0, watchEveryMs: 0, log: () => {} });
const base = `http://localhost:${srv.port}`;
const post = async (p, body, { origin = base, headers = {}, appId = DEMO_APP_ID } = {}) => {
  const r = await fetch(base + p, { method: 'POST', body: JSON.stringify({ appId, ...body }), headers: { 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}), ...headers } });
  return { status: r.status, ...(await r.json().catch(() => ({}))) };
};
const unsent = await import('../src/cardunsent.mjs');
const { outbox } = await import('../src/email.mjs');
card._setTestUsdc(async (to, units) => { sent.push({ to, units }); await fund(to, (balances.get(to) ?? 0n) + units); return 'sig' + sent.length; });
let funderUsdc = 100_000_000n, funderSol = 50_000_000n; // the test wallet's holdings, stood in
card._setFunderHoldings(async () => ({ ok: true, usdc: funderUsdc, sol: funderSol }));
const SAM = 'tok-sam-000000000000000';
// A payment link of `appId`, signed in and mobile confirmed, then Pay by Card (with or without rehearsal).
const ready = async (appId = DEMO_APP_ID, token = SAM, email = 'sam@example.com', phone = '+10005550100') => {
  _resetCounts();
  const l = await post('/v1/pay-link', { email, amount: '5' }, { appId });
  const link = { reference: l.reference, claim: l.claim };
  const sms = await post('/v1/card/verify-sms', { ...link, phone, accessToken: token }, { appId });
  const ok = await post('/v1/card/verify-sms/submit', { ...link, verificationId: sms.verificationId, otpCode: '000000', phone, accessToken: token }, { appId });
  return { link, smsId: ok.verificationId, appId, token, phone };
};
const payCard = (r, extra = {}) => post('/v1/card/order', { ...r.link, accessToken: r.token, phone: r.phone || '+10005550100', smsVerificationId: r.smsId, ...extra }, { appId: r.appId });
const coinbaseOrders = () => calls.filter(c => c.path === '/platform/v2/onramp/orders' && c.method === 'POST').length;
const events = async kind => (await sql('select count(*)::int as n from security_events where kind = $1', [kind]).catch(() => [{ n: -1 }]))[0].n;

check('the demo app exists on test money', DEMO_APP_ID === 'app_demo' && !!(await sql("select 1 from apps where app_id = 'app_demo'")).length);

// ===== A. refused =====
log('\n-- A. refused --');
const off = await payCard({ link: (await post('/v1/pay-link', { email: 'sam@example.com', amount: '5' })), smsId: 'x', appId: DEMO_APP_ID, token: SAM }, { rehearsal: true });
check('card switch off: 404, like every card route', off.status === 404);
process.env.BACKD_CARD_CHECKOUT = 'on'; process.env.CDP_API_KEY_ID = 'test-key-id'; process.env.CDP_API_KEY_SECRET = 'test-key-secret';
let r = await ready();
calls.length = 0;
let o = await payCard(r, { rehearsal: true });
check('without Backd\'s test wallet set: refused (403), no Coinbase order', o.status === 403 && o.error === 'no_rehearsal' && coinbaseOrders() === 0, JSON.stringify(o));
process.env.BACKD_CARD_TEST_FUNDER_KEY = JSON.stringify([...new Uint8Array(64)]); // never used: the test wallet is stood in
check('rehearsalRefusal: demo app on test money with the switch and test wallet: allowed', card.rehearsalRefusal(DEMO_APP_ID) === null);
check('rehearsalRefusal: any other app: refused', /demo app only/.test(card.rehearsalRefusal(other.appId)));
r = await ready(other.appId);
calls.length = 0;
const refusedBefore = await events('card_rehearsal_refused');
o = await payCard(r, { rehearsal: true });
check('another app\'s popup (a real developer\'s app): refused (403), no Coinbase order, no USDC sent', o.status === 403 && o.error === 'no_rehearsal' && coinbaseOrders() === 0 && sent.length === 0, JSON.stringify(o));
check('the refusal goes to the security log', (await events('card_rehearsal_refused')) === refusedBefore + 1);
r = await ready();
calls.length = 0;
o = await payCard(r, { rehearsal: 'true' });
check('only a deliberate rehearsal: true counts (anything else is an ordinary sandbox order)', coinbaseOrders() === 1 && !String(o.orderId).startsWith('rehearsal-') && !!o.link, JSON.stringify(o).slice(0, 90));
r = await ready();
calls.length = 0;
o = await payCard(r);
check('without the flag: the ordinary Coinbase sandbox order, unchanged', coinbaseOrders() === 1 && /^ord-/.test(o.orderId) && /useApplePaySandbox=true/.test(o.link));
const env = { ...process.env, BACKD_NETWORK: 'mainnet', BACKD_CARD_CHECKOUT: 'on', BACKD_QUIET: '1', BACKD_DB: 'db-step19-mainnet.json' };
const main = execFileSync(process.execPath, ['-e', `Promise.all([import('./src/card.mjs'), import('./src/demo.mjs')]).then(async ([c, d]) => {
  const state = await c.rehearsalState('rehearsal-0123456789abcdef01234567').then(v => 'answered ' + v, e => 'threw');
  console.log(JSON.stringify({ refusal: c.rehearsalRefusal('app_demo'), on: c.cardStatus().on, demo: await d.ensureDemoApp(() => {}), state }));
})`], { env, encoding: 'utf8' }).trim().split('\n').pop();
const mj = JSON.parse(main);
check('real-money network: rehearsal refused, the card feature is off, the demo app doesn\'t exist, and a rehearsal order is never "done"', /real money/.test(mj.refusal) && mj.on === false && mj.demo === null && mj.state === 'threw', main);
fs.existsSync('db-step19-mainnet.json') && fs.unlinkSync('db-step19-mainnet.json');
const src = fs.readFileSync('src/card.mjs', 'utf8');
process.env.VERCEL = '1';
check('hosted without Redis (limits would be per instance): refused', /Redis/.test(card.rehearsalRefusal(DEMO_APP_ID)));
delete process.env.VERCEL;

r = await ready();
funderUsdc = 9_900_000n; calls.length = 0; sent.length = 0;
o = await payCard(r, { rehearsal: true });
check(`test wallet under the rehearsal's $5 + a $${card.REHEARSAL_RESERVE_USD} reserve (kept for sandbox orders, e.g. a reviewer's): refused, nothing sent`, o.status === 503 && o.error === 'test_wallet_low' && sent.length === 0 && coinbaseOrders() === 0, JSON.stringify(o));
// A tester 2026-12-10 got stuck at $20 with 16.10 test USDC: the refusal says what still works, and never names a button
// the sheet doesn't have (it now shows one: Back)
check('...and says what still works: this amount can\'t be covered, $4 or less can, or pay from a wallet (Back)', /can't cover \$5 right now/.test(o.message) && /Tap Back to pick \$4 or less, or pay from a wallet/.test(o.message) && /Nothing was charged/.test(o.message), o.message);
funderUsdc = 6_500_000n;
const empty = await payCard(r, { rehearsal: true });
{ // stand-in tries from one address stay bounded (refused ones count too), in their own pool, not the card order limit's
  _resetCounts(); const st = [];
  for (let i = 0; i < card.REHEARSAL_TRIES_PER_IP_HOUR + 1; i++) st.push((await payCard(r, { rehearsal: true })).error);
  check(`stand-in tries from one address: at most ${card.REHEARSAL_TRIES_PER_IP_HOUR} an hour, refused ones included (well above the card order limit of ${card.ORDERS_PER_HOUR}: honest repeat tests work)`,
    st.at(-1) === 'slow_down' && st.slice(0, -1).every(e => e === 'test_wallet_low'), st.join(','));
  _resetCounts();
}
check('test wallet with less than the card minimum to spare: "paused, needs a top-up", Back to pay from a wallet', empty.error === 'test_wallet_low' && /paused/.test(empty.message) && /top-up/.test(empty.message) && /Tap Back to pay from a wallet/.test(empty.message), empty.message);
check('room helper: 16.10 test USDC covers up to $11 (keeps the $5 reserve), short of SOL covers nothing; low below the $20 test limit',
  card.rehearsalRoomUsd({ ok: true, usdc: 16_100_000n, sol: 50_000_000n }) === 11 && card.rehearsalRoomUsd({ ok: true, usdc: 100_000_000n, sol: 9_000_000n }) === 0 && card.rehearsalRoomUsd({ ok: false }) === 0
  && card.testWalletLow({ ok: true, usdc: 16_100_000n, sol: 50_000_000n }) && !card.testWalletLow({ ok: true, usdc: 36_100_000n, sol: 50_000_000n }) && card.testWalletLow({ ok: true, usdc: 100_000_000n, sol: 15_000_000n }) && card.testWalletLow({ ok: false }));
funderUsdc = 100_000_000n; funderSol = 9_000_000n;
const noSol = await payCard(r, { rehearsal: true });
check('test wallet short of SOL for its sends: refused, "needs a top-up"', noSol.error === 'test_wallet_low' && /top-up/.test(noSol.message), noSol.message);
funderSol = 50_000_000n;
card._setFunderHoldings(async () => { throw new Error('rpc down'); });
const unk = await payCard(r, { rehearsal: true });
check('test wallet balance unknown (Solana not answering): refused, and says what to do next (try again: the sheet keeps Confirm)', unk.error === 'test_wallet_unknown' && /Try again in a minute/.test(unk.message) && !/Tap Back/.test(unk.message), unk.message);
card._setFunderHoldings(async () => ({ ok: true, usdc: funderUsdc, sol: funderSol }));
// the real check: an unreadable key is named in the log and on /health without quoting the key
card._setFunderHoldings(card.testWalletState);
process.env.BACKD_CARD_TEST_FUNDER_KEY = '244,186,221 not json';
const bad = await card.testWalletState();
check('an unreadable test wallet key is said plainly, never quoted', bad.ok === false && /can't be read/.test(bad.why) && !/244/.test(bad.why), bad.why);
const h = await (await fetch(base + '/health')).json();
check('/health says why the test wallet can\'t be used, and flags it as low (covers no test payment)', /can't be read/.test(h.cardTestWallet ?? '') && !/244/.test(JSON.stringify(h)) && h.cardTestWalletLow === true && h.cardTestPaymentsUpTo === 0, JSON.stringify(h));
// the test wallet key as pasted into Vercel: Solana's [..] file, without brackets, quoted, across lines, or base58
const kit = await import('@solana/kit');
const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
const pk = new Uint8Array(await crypto.subtle.exportKey("pkcs8", kp.privateKey)).slice(-32), pubk = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
const bytes = [...pk, ...pubk], want = String((await kit.createKeyPairSignerFromBytes(Uint8Array.from(bytes))).address);
const forms = { file: JSON.stringify(bytes), bare: bytes.join(','), quoted: `"${JSON.stringify(bytes)}"`, lines: `[\n${bytes.join(',\n')}\n]`, spaced: bytes.join(', '), base58: kit.getBase58Decoder().decode(Uint8Array.from(bytes)) };
const okForms = [];
for (const [name, text] of Object.entries(forms)) { if (String((await kit.createKeyPairSignerFromBytes(card.funderKeyBytes(text))).address) === want) okForms.push(name); }
check('the test wallet key is read however it was pasted (file, bare numbers, quoted, lines, spaces, base58)', okForms.length === 6, okForms.join(','));
const shape = t => { try { card.funderKeyBytes(t); return 'read'; } catch (e) { return e.keyShape; } };
check('a wrong key is described without quoting it', /63 numbers/.test(shape(bytes.slice(1).join(','))) && /neither/.test(shape('9vq69Wbkwx1t3apaCvpCAe1vhfXLyP38iX3A57ojSZNa')) && !/\d{3}/.test(shape(bytes.slice(1).join(','))));
process.env.BACKD_CARD_TEST_FUNDER_KEY = JSON.stringify([...new Uint8Array(64)]);
card._setFunderHoldings(async () => ({ ok: true, usdc: funderUsdc, sol: funderSol }));

// ===== B. behind every check of a real order =====
log('\n-- B. same checks as a real order --');
r = await ready();
check('no Coinbase sign-in: refused', (await post('/v1/card/order', { ...r.link, phone: '+10005550100', smsVerificationId: r.smsId, rehearsal: true })).error === 'signed_out');
check('another email\'s sign-in: refused', (await payCard({ ...r, token: 'tok-other-00000000000000' }, { rehearsal: true })).error === 'other_email');
check('mobile not confirmed: refused', (await payCard({ ...r, smsId: 'onramp_verification_11111111-1111-4111-8111-111111111111' }, { rehearsal: true })).error === 'verify_phone');
facUp = false; useFacilitator();
check('Send can\'t work right now (fee-free service down): refused, as for a real order', (await payCard(r, { rehearsal: true })).error === 'card_unavailable');
facUp = true; useFacilitator();
check('the app\'s own payout wallet as the supporter: refused', (await payCard({ ...(await ready(DEMO_APP_ID, 'tok-devwallet-000000000000')) }, { rehearsal: true })).error === 'own_wallet');

// ===== C. the real path after it =====
log('\n-- C. after "paid" --');
r = await ready();
calls.length = 0; sent.length = 0;
const evBefore = await events('card_rehearsal');
o = await payCard(r, { rehearsal: true });
check('rehearsal order: answered as "paid" (the card screen waits as after Apple Pay), no Coinbase order, no card', o.status === 200 && o.paid === true && /^rehearsal-[0-9a-f]{24}$/.test(o.orderId) && coinbaseOrders() === 0, JSON.stringify(o));
check('each rehearsal goes to the security log', (await events('card_rehearsal')) === evBefore + 1);
let rec = (await sql('select * from card_unsent where order_id = $1', [o.orderId]))[0];
check('the "paid, not sent" record is made as for a real order (paid only once "done" is seen)', rec && rec.wallet === SUP && rec.app === DEMO_APP_ID && rec.paid_at == null);
let st = await post('/v1/card/order-status', { ...r.link, orderId: o.orderId });
check('order status: done -> the test USDC is sent, only to the supporter\'s own wallet, for the amount', st.status === 'arriving' && sent.length === 1 && sent[0].to === SUP && sent[0].units === 5_000_000n, JSON.stringify(st));
check('Coinbase is never asked about a rehearsal order', !calls.some(c => c.path.includes('rehearsal-')));
rec = (await sql('select * from card_unsent where order_id = $1', [o.orderId]))[0];
check('the record is now "paid"', rec && rec.paid_at != null);
st = await post('/v1/card/order-status', { ...r.link, orderId: o.orderId });
check('then "ready" (the card screen shows it in their wallet; Send to the app is their own tap); USDC sent once only', st.status === 'ready' && sent.length === 1);
const linkRow = (await sql('select status from pay_links where reference = $1', [r.link.reference]))[0];
const paidRows = await sql("select count(*)::int as n from pay_links where status <> 'pending' and app = $1", [DEMO_APP_ID]).catch(() => [{ n: -1 }]);
check('"done" grants nothing: the payment link stays open until real USDC reaches the app on chain (normal matching)', linkRow?.status === 'pending' && paidRows[0].n === 0, JSON.stringify({ linkRow, paid: paidRows[0].n }));
const again = await payCard(r, { rehearsal: true });
check('Pay by Card again with the USDC already there: straight to Send, no second rehearsal', again.ready === true && sent.length === 1);
// left before it was sent: the one reminder, as for a real order
outbox.length = 0;
_travel(31 * 60e3);
await card.cardSweep(() => {});
const rem = outbox.filter(m => m.reminder);
check('left early: the one reminder email goes to the supporter after 30 minutes, to /wallet', rem.length === 1 && rem[0].email === 'sam@example.com', JSON.stringify(rem.map(m => m.email)));
await card.cardSweep(() => {});
check('and only once', outbox.filter(m => m.reminder).length === 1);
const wt = await post('/v1/card/waiting', { accessToken: SAM }, { appId: null });
check('your-backd.example.com/wallet sees the waiting payment for the demo app', wt.record?.app === DEMO_APP_ID && wt.held === 5, JSON.stringify(wt));
_resetClock();
await fund(SUP, 0n);
// a rehearsal left before the screen ever asked: the sweep sees "done" and sends the test USDC
r = await ready();
sent.length = 0;
o = await payCard(r, { rehearsal: true });
_travel(6 * 60e3);
await card.cardSweep(() => {});
check('left right after Pay by Card: the sweep sees "done" and the test USDC still arrives (as for a real order)', sent.length === 1 && sent[0].to === SUP);
_resetClock();
await fund(SUP, 0n);

// ===== D. unforgeable =====
log('\n-- D. unforgeable --');
r = await ready();
const fake = await post('/v1/card/order-status', { ...r.link, orderId: 'rehearsal-0123456789abcdef01234567' });
check('a rehearsal id Backd didn\'t make: unknown order', fake.status === 404 && fake.error === 'unknown_order');
o = await payCard(r, { rehearsal: true });
const r2 = await ready();
check('another payment link can\'t read it', (await post('/v1/card/order-status', { ...r2.link, orderId: o.orderId })).error === 'unknown_order');
await sql("update apps set app_id = app_id where false"); // no-op: the record says which app made it
const { kvSet } = await import('../src/store.mjs');
await kvSet(`card:rehearsal:${o.orderId}`, { app: other.appId, at: Date.now() }, 60);
sent.length = 0;
check('a rehearsal record for any app but the demo is never "done"', (await post('/v1/card/order-status', { ...r.link, orderId: o.orderId })).status === 'waiting' && sent.length === 0);
await fund(SUP, 0n);

// ===== E. limits =====
log('\n-- E. limits --');
// start at the beginning of a day, so the hours below stay in one day
_resetClock(); _travel(86400e3 - (Date.now() % 86400e3) + 60e3);
// Supporters with their own Coinbase wallets, each with a confirmed mobile (reused across payment links)
const LU = [];
for (const [i, n] of ['p', 'q', 'r', 's', 't'].entries()) { const w = String((await generateKeyPairSigner()).address); users[`tok-${n}-0000000000000000000`] = user(`${n}@example.com`, w, `user-${n}`); await fund(w, 0n); LU.push({ ...(await ready(DEMO_APP_ID, `tok-${n}-0000000000000000000`, `${n}@example.com`, `+1000555030${i}`)), w, email: `${n}@example.com` }); }
// each from its own address, so the per-address limits on links and card orders (tested in step 17) stay out of the way
let ipN = 0; const ip = () => ({ 'x-forwarded-for': `10.9.${Math.floor(++ipN / 250)}.${ipN % 250}` });
const fresh = async u => { const l = await post('/v1/pay-link', { email: u.email, amount: '5' }, { headers: ip() }); await fund(u.w, 0n); return { ...u, link: { reference: l.reference, claim: l.claim } }; };
const why = [];
const rehearseAs = async u => { const x = await fresh(u), r0 = await post('/v1/card/order', { ...x.link, accessToken: x.token, phone: x.phone, smsVerificationId: x.smsId, rehearsal: true }, { headers: ip() }); if (r0.status !== 200) why.push(r0.error); return r0; };
_resetCounts();
const per = [], perAns = []; for (let i = 0; i < card.REHEARSALS_PER_PERSON_HOUR + 1; i++) { const a = await rehearseAs(LU[0]); per.push(a.status); perAns.push(a); }
check(`one Coinbase sign-in: at most ${card.REHEARSALS_PER_PERSON_HOUR} rehearsals an hour`, per.at(-1) === 429 && per.slice(0, -1).every(x => x === 200), per.join(','));
// A tester 2026-12-10: "Too many tries from here. Wait a little and try again" after testing a few times in a row
check('...the refusal says how long to wait (minutes to the next clock hour, when the count starts again) and the way forward', /Try again in \d+ minutes?, or pay from a wallet/.test(perAns.at(-1).message) && /Nothing was charged/.test(perAns.at(-1).message), perAns.at(-1).message);
check(`...a person's test-money stand-ins don't use up their card order limit (${card.ORDERS_PER_PERSON_HOUR} an hour): after ${per.length} tries a normal order still goes through`,
  (await (async () => { const x = await fresh(LU[0]); return post('/v1/card/order', { ...x.link, accessToken: x.token, phone: x.phone, smsVerificationId: x.smsId }, { headers: ip() }); })()).error !== 'slow_down');
const hour = []; for (const u of LU.slice(1)) for (let i = 0; i < 3; i++) hour.push((await rehearseAs(u)).status);
const okHour = hour.filter(x => x === 200).length;
check(`all supporters together: at most ${card.REHEARSALS_PER_HOUR} an hour (refusals used up nothing)`, okHour === card.REHEARSALS_PER_HOUR - card.REHEARSALS_PER_PERSON_HOUR && hour.at(-1) === 429, hour.join(','));
let day = card.REHEARSALS_PER_HOUR, dayHit = false;
for (let h = 1; h < 6 && !dayHit; h++) {
  _travel(3600e3);
  for (const u of LU) for (let i = 0; i < 3 && !dayHit; i++) { const x = await rehearseAs(u); if (x.status === 200) day++; else if (/today/.test(x.message)) dayHit = true; }
}
check(`at most ${card.REHEARSALS_PER_DAY} a day`, day === card.REHEARSALS_PER_DAY && dayHit, `${day}, day limit said: ${dayHit}`);
check('every refusal above was a limit (429), nothing else', why.every(e => e === 'slow_down'), [...new Set(why)].join(','));
{ // elsewhere, asking for the stand-in changes nothing: it counts like any order (then is refused)
  const o2 = await ready(other.appId); const st = [];
  for (let i = 0; i < card.ORDERS_PER_PERSON_HOUR + 1; i++) st.push((await payCard(o2, { rehearsal: true })).error);
  check('...in a real developer\'s app, "rehearsal" requests still count toward the order limit (no way around it)', st.at(-1) === 'slow_down' && st.slice(0, -1).every(e => e === 'no_rehearsal'), st.join(','));
}
_resetClock(); _resetCounts();

// ===== F. invisible unless asked =====
log('\n-- F. invisible unless asked --');
const pub = ['examples/demo.html', ...(fs.existsSync('website') ? fs.readdirSync('website') : []).filter(f => /\.(html|md|txt)$/.test(f)).map(f => 'website/' + f)]; // website/: hosted Backd's own site, not in copies
check('the demo page and the public site never mention the rehearsal', pub.every(f => !/rehears/i.test(fs.readFileSync(f, 'utf8'))));
const widget = fs.readFileSync('src/widget/backd-widget.mjs', 'utf8');
check('the widget asks for it only with #backd-card-rehearsal in the page address, and only in the demo app', /backd-card-rehearsal/.test(widget) && widget.includes('...(cardRehearsal() && this.appId === "app_demo" ? { rh: "1" } : cardTest() && this.appId === "app_demo" ? { ts: "1" } : {})'));
check('the test link (#backd-card-test) turns a remembered rehearsal off in that tab', /else if \(\/\(\?:\^#\|&\)backd-card-test\(\?:&\|\$\)\/\.test\(location\.hash\)\) sessionStorage\.removeItem\(CARD_REHEARSAL\)/.test(widget));
const frame = fs.readFileSync('src/card/frame-src.mjs', 'utf8');
check('the card screen labels it before Pay by Card and while waiting, and opens no Apple Pay tab', /REHEARSAL \|\| S\.rhNow \? REHEARSAL_LINE/.test(frame) && /Rehearsal: the card step is skipped/.test(frame) && /if \(!REHEARSAL && !S\.inPopup && !o\.sheet\) tab = window\.open/.test(frame) && /return !REHEARSAL && !WALLET && /.test(frame));
check('test link: its "Continue on test money" (the rehearsal stand-in) exists only in the demo app, never on your-backd.example.com/wallet, and only by the supporter\'s tap', /const TESTLINK = P\.ts === "1" && P\.a === "app_demo" && !WALLET;/.test(frame) && /if \(act === "rehearse" && TESTLINK && !S\.busy\)/.test(frame));
check('test link: the demo\'s test payment sheet runs the same guarded rehearsal, only on a tap of its Confirm, only on the test link, and never shows Apple\'s mark or words', /function openSheet\(\) \{\n  if \(!TESTLINK/.test(frame) && /async function testPay\(\) \{\n  if \(!TESTLINK/.test(frame) && /if \(b\.dataset\.sheet === "go"\) testPay\(\)/.test(frame) && !/APPLE_PAY_SVG|Apple Pay/.test(frame.slice(frame.indexOf('const sheetHTML'), frame.indexOf('function openSheet'))));
check('never on your-backd.example.com/wallet (the reminder\'s page)', /const REHEARSAL = P\.rh === "1" && !WALLET/.test(frame));
const { buildCard } = await import('../tools/build-card.mjs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'card-build-'));
await buildCard(tmp);
check('the built card scripts match their sources (npm run build:card)', ['frame.js', 'pay.js'].every(f => fs.readFileSync(path.join(tmp, f), 'utf8') === fs.readFileSync(`src/card/${f}`, 'utf8')));
check('the built card screen has the rehearsal label', /Rehearsal on test money: the card step is skipped/.test(fs.readFileSync('src/card/frame.js', 'utf8')));
const pay = fs.readFileSync('src/card/pay-src.mjs', 'utf8');
check('Apple Pay tab: a site check failure says so, with Coinbase\'s code on test money only', /validate_merchant_error/.test(pay) && /useApplePaySandbox/.test(pay) && /isn't confirmed for card payments/.test(fs.readFileSync('src/card/pay.js', 'utf8')));
const leaks = logged.filter(l => !/^(PASS|FAIL)  /.test(l) && /@example\.com|5550100/.test(l));
check('no log line holds an email or a phone number', !leaks.length, leaks[0]?.slice(0, 120));

console.log = origLog;
chain.tokenBalance = realBalance;
await srv.close();
log(`\n${pass}/${pass + fail} passed`);
fs.writeFileSync('test/step19-rehearsal-log.txt', out.join('\n') + '\n');
process.exit(fail ? 1 : 0);
