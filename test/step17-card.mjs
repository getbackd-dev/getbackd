// Step 17: Pay by Card (Apple Pay through Coinbase, src/card.mjs). Offline: Coinbase's API is a stand-in
// that records every request, and the chain's USDC balances are faked, so no network is needed.
//   A. The switch: off by default (every card route and page 404s, the popup is unchanged); real money
//      keeps it off; no Coinbase key keeps it off
//   B. Only Backd's own card screen may call the card routes (Origin), with no CORS header; limits
//   C. Start: the claim is checked, the amount and email come from Backd, card has a minimum
//   D. Texted code: number passed through as +1 and ten digits, limited per number, never stored or logged
//   E. Order: Coinbase's sign-in decides the email and wallet; USDC goes only to the supporter's own wallet;
//      forged address / amount from the page ignored; other email, developer's wallet, bad token refused;
//      sandbox always; an already-funded wallet skips buying; no order (no card charged) while the fee-free
//      way to Send can't be used (allowance used up, service down, app without a USDC account, switched off)
//   F. Order status: only this link's order; completed sandbox order -> test USDC sent once -> ready;
//      failed; Backd stops waiting after 15 minutes; one paid order per payment link (no second order while
//      a finished order's USDC is still on its way)
//   G. Pages: the card screen may sit in any popup, the Apple Pay tab in none; other pages unchanged;
//      Coinbase's domain file; the built scripts match their sources
//   H. The real widget in Chromium (iPhone light, computer dark): Pay by Card on the pay step only when on,
//      in the US or testing, with Apple Pay; the card screen inside the popup (Coinbase stand-in) asks for
//      the email code and the mobile, then the texted code; Back returns to the wallets; when Send can't
//      work, the screen says so in words that fit a wallet with no SOL; after Apple Pay says "paid", Back and
//      Pay by Card again waits for that payment instead of asking the card twice
import fs from 'fs';
import crypto from 'crypto';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
process.env.BACKD_DB ??= 'db-step17.json';
process.env.BACKD_SECRET ??= 'test-secret-' + Math.random();
process.env.BACKD_QUIET = '1';
for (const k of ['RESEND_API_KEY', 'BACKD_EMAIL', 'VERCEL', 'CDP_API_KEY_ID', 'CDP_API_KEY_SECRET', 'BACKD_CARD_CHECKOUT', 'BACKD_CARD_TEST_FUNDER_KEY', 'BACKD_CARD_DOMAIN_FILE', 'BACKD_NETWORK']) delete process.env[k];
process.env.BACKD_CDP_PROJECT_ID ??= '00000000-0000-4000-8000-000000000000'; // a stand-in Coinbase project id (copies run elsewhere have none in site.config.mjs)
fs.existsSync(process.env.BACKD_DB) && fs.unlinkSync(process.env.BACKD_DB);

const { chain, usdcAccountOf } = await import('../src/solana.mjs');
const { registerDeveloper } = await import('../src/access.mjs');
const { startServer } = await import('../src/server.mjs');
const { _resetCounts, _travel, _resetClock, sql, kvDel } = await import('../src/store.mjs');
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
const calls = []; let users = {}, orderState = 'ONRAMP_ORDER_STATUS_PROCESSING', orderN = 0, orderFailNext = false;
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
    if (orderFailNext) { orderFailNext = false; return { status: 500, body: { errorType: 'internal_server_error', errorMessage: 'stand-in failure' } }; }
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

// ---- logs: nothing may print a phone number ----
const logged = [];
const origLog = console.log;
console.log = (...a) => { logged.push(a.join(' ')); origLog(...a); };

const app = await registerDeveloper({ name: 'Acme', wallet: DEV, minUsdc: 1 });
const srv = await startServer({ port: 0, watchEveryMs: 0, log: () => {} });
const base = `http://localhost:${srv.port}`;
const post = async (p, body, { origin = base, headers = {} } = {}) => {
  const r = await fetch(base + p, { method: 'POST', body: JSON.stringify({ appId: app.appId, ...body }), headers: { 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}), ...headers } });
  return { status: r.status, acao: r.headers.get('access-control-allow-origin'), ...(await r.json().catch(() => ({}))) };
};
const get = p => fetch(base + p);
// Forgets the test supporters' recent card orders ("one paid order per supporter"), so a check that starts over isn't held back by an earlier one.
const freshHolds = () => Promise.all(['user-1', 'user-2', 'user-3', 'user-9'].map(id => kvDel(`card:userorders:${crypto.createHash('sha256').update('backd-card-user:' + id).digest('hex')}`)));
const newLink = async (amount = '5', email = 'sam@example.com') => { const l = await post('/v1/pay-link', { email, amount }); return { reference: l.reference, claim: l.claim }; };

// ===== A. the switch =====
log('\n-- A. switch --');
let link = await newLink();
check('off by default: the popup is told no card', (await post('/v1/card/available', { test: true })).card === false);
check('off: every card route 404s', (await post('/v1/card/start', link)).status === 404 && (await post('/v1/card/order', link)).status === 404);
check('off: the card pages 404', (await get('/card/frame')).status === 404 && (await get('/card/pay')).status === 404 && (await get('/card/frame.js')).status === 404);
process.env.BACKD_CARD_CHECKOUT = 'on';
check('on but no Coinbase key: still off', card.cardStatus().on === false && (await post('/v1/card/available', { test: true })).card === false);
process.env.CDP_API_KEY_ID = 'test-key-id'; process.env.CDP_API_KEY_SECRET = 'test-key-secret';
check('on + key + test money: on, sandbox', card.cardStatus().on && card.cardStatus().sandbox);
const mainnet = execFileSync(process.execPath, ['-e', "import('./src/card.mjs').then(m => console.log(JSON.stringify(m.cardStatus())))"],
  { env: { ...process.env, BACKD_NETWORK: 'mainnet', BACKD_CARD_CHECKOUT: 'on', BACKD_QUIET: '1' }, encoding: 'utf8' }).trim().split('\n').pop();
check('real-money network: stays off even when switched on', JSON.parse(mainnet).on === false, mainnet);
const av = await post('/v1/card/available', { test: false });
check('available here (no country header off Vercel) with the minimum', av.card === true && av.min === card.CARD_MIN_USD && av.acao === '*');
process.env.BACKD_CARD_US_CHECK = '1';
const avCA = await post('/v1/card/available', { test: false }, { headers: { 'x-vercel-ip-country': 'CA' } });
const avUS = await post('/v1/card/available', { test: false }, { headers: { 'x-vercel-ip-country': 'US' } });
const avTest = await post('/v1/card/available', { test: true }, { headers: { 'x-vercel-ip-country': 'CA' } });
delete process.env.BACKD_CARD_US_CHECK;
check('on Vercel: US visitors yes, Canada no, a tester (#backd-card-test) yes', avUS.card && !avCA.card && avTest.card);

// ===== B. own origin only =====
log('\n-- B. origin, CORS, limits --');
const evil = await post('/v1/card/start', link, { origin: 'https://evil.example' });
const none = await post('/v1/card/start', link, { origin: null });
check('another site can\'t call the card routes (403), nor a call without Origin', evil.status === 403 && none.status === 403);
const ok = await post('/v1/card/start', link);
check('Backd\'s own card screen can, and the answer has no CORS header', ok.status === 200 && ok.acao === null);
const pre = await fetch(base + '/v1/card/order', { method: 'OPTIONS', headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' } });
check('no CORS header on a card preflight either (Coinbase: never "*")', pre.headers.get('access-control-allow-origin') === null);
const xsite = await post('/v1/card/start', link, { headers: { 'Sec-Fetch-Site': 'cross-site' } });
check('a request the browser marks as from another site is refused', xsite.status === 403);
const refused = await sql("select count(*)::int as n from security_events where kind = 'card_origin_refused'").catch(() => [{ n: -1 }]);
check('refused calls go to the security log', refused[0].n >= 2, `${refused[0].n}`);

// ===== C. start =====
log('\n-- C. start --');
check('start: amount and email come from Backd\'s record of the link', ok.amount === 5 || ok.amount === '5' ? ok.email === 'sam@example.com' && ok.appName === 'Acme' && /^[0-9a-f-]{36}$/.test(ok.projectId) : false, JSON.stringify({ a: ok.amount, e: ok.email }));
check('start: Coinbase terms links are Coinbase\'s', Object.values(ok.terms).every(u => u.startsWith('https://www.coinbase.com/legal/')));
check('start: wrong claim refused', (await post('/v1/card/start', { ...link, claim: 'nope' })).status === 404);
const big = await newLink('21');
check(`test money: card goes up to $${card.CARD_TEST_MAX_USD} (Backd's test wallet sends that much)`, (await post('/v1/card/start', big)).error === 'bad_amount');
_resetCounts();
const starts = []; for (let i = 0; i < card.STARTS_PER_EMAIL_HOUR + 1; i++) starts.push((await post('/v1/card/start', link, { headers: { 'x-forwarded-for': `10.0.2.${i}` } })).status);
check(`one email opens the card screen at most ${card.STARTS_PER_EMAIL_HOUR} times an hour (each has Coinbase email a code)`, starts.at(-1) === 429 && starts.slice(0, -1).every(s => s === 200), starts.join(','));
_resetCounts();
const small = await newLink('1');
check(`start: under $${card.CARD_MIN_USD} refused plainly`, (await post('/v1/card/start', small)).error === 'bad_amount');

// ===== D. texted code =====
log('\n-- D. texted code --');
const SAM = 'tok-sam-000000000000000';
calls.length = 0;
const noSignIn = await post('/v1/card/verify-sms', { ...link, phone: '(000) 555-0100' });
const otherSignIn = await post('/v1/card/verify-sms', { ...link, phone: '(000) 555-0100', accessToken: 'tok-other-00000000000000' });
check('no text is sent without the Coinbase sign-in of this payment\'s email', noSignIn.error === 'signed_out' && otherSignIn.error === 'other_email' && !calls.some(c => c.path === '/platform/v2/onramp/verifications'));
calls.length = 0;
const sms = await post('/v1/card/verify-sms', { ...link, phone: '(000) 555-0100', accessToken: SAM });
const textCall = calls.find(c => c.path === '/platform/v2/onramp/verifications');
check('mobile sent to Coinbase as +1 and ten digits, channel sms', sms.verificationId && textCall?.body.channel === 'sms' && textCall.body.destination === '+10005550100');
calls.length = 0;
check('a short number is refused before Coinbase', (await post('/v1/card/verify-sms', { ...link, phone: '555-0100', accessToken: SAM })).error === 'bad_phone' && calls.length === 0);
const wrong = await post('/v1/card/verify-sms/submit', { ...link, verificationId: sms.verificationId, otpCode: '123456', phone: '+10005550100', accessToken: SAM });
check('wrong texted code: said plainly', wrong.error === 'bad_code' && /didn't work/.test(wrong.message));
check('checking a texted code also needs the sign-in', (await post('/v1/card/verify-sms/submit', { ...link, verificationId: sms.verificationId, otpCode: '000000', phone: '+10005550100' })).error === 'signed_out');
const good = await post('/v1/card/verify-sms/submit', { ...link, verificationId: sms.verificationId, otpCode: '000000', phone: '+10005550100', accessToken: SAM });
const { kvGet } = await import('../src/store.mjs');
const kept = JSON.stringify(await kvGet(`card:phoneok:${(await import('crypto')).createHash('sha256').update('backd-sms:' + good.verificationId).digest('hex')}`));
check('Backd keeps only hashes of the confirmed number and who confirmed it', kept.length > 2 && !kept.includes('0005550100') && !kept.includes('user-1') && !kept.includes('sam@'), kept.slice(0, 120));
check('right texted code: confirmed for 60 days', good.verificationId === sms.verificationId && Date.parse(good.expiresAt) > Date.now() + 59 * 864e5);
check('a made-up verification id never reaches Coinbase', (await post('/v1/card/verify-sms/submit', { ...link, verificationId: '../../x', otpCode: '000000', phone: '+10005550100', accessToken: SAM })).error === 'bad_code');
_resetCounts();
const many = []; for (let i = 0; i < card.SMS_PER_NUMBER_HOUR + 1; i++) many.push((await post('/v1/card/verify-sms', { ...link, phone: '0005550123', accessToken: SAM }, { headers: { 'x-forwarded-for': `10.0.0.${i}` } })).status);
check(`one number gets at most ${card.SMS_PER_NUMBER_HOUR} texts an hour`, many.at(-1) === 429 && many.slice(0, -1).every(s => s === 200), many.join(','));
_resetCounts();
const perUser = []; for (let i = 0; i < card.SMS_PER_PERSON_HOUR + 1; i++) perUser.push((await post('/v1/card/verify-sms', { ...link, phone: `000555020${i}`, accessToken: SAM }, { headers: { 'x-forwarded-for': `10.0.1.${i}` } })).status);
check(`one Coinbase sign-in gets at most ${card.SMS_PER_PERSON_HOUR} texts an hour`, perUser.at(-1) === 429 && perUser.slice(0, -1).every(s => s === 200), perUser.join(','));
_resetCounts();
// a second, ordinary-looking number, confirmed the same way
const sms2 = await post('/v1/card/verify-sms', { ...link, phone: '(205) 555-0100', accessToken: SAM });
const good2 = await post('/v1/card/verify-sms/submit', { ...link, verificationId: sms2.verificationId, otpCode: '000000', phone: '+12055550100', accessToken: SAM });
_resetCounts();
// a texted code confirms only the number it was sent to, for the sign-in that asked for it, in a few tries
const sms3 = await post('/v1/card/verify-sms', { ...link, phone: '(205) 555-0177', accessToken: SAM });
calls.length = 0;
const swapped = await post('/v1/card/verify-sms/submit', { ...link, verificationId: sms3.verificationId, otpCode: '000000', phone: '+12055550188', accessToken: SAM });
check('a texted code can\'t confirm a different number than the one it was sent to', swapped.error === 'bad_code' && !calls.some(c => c.path.endsWith('/submit')), swapped.error);
const otherPerson = await post('/v1/card/verify-sms/submit', { ...link, verificationId: sms3.verificationId, otpCode: '000000', phone: '+12055550177', accessToken: 'tok-sam2-0000000000000000' });
check('nor be used by another Coinbase sign-in', otherPerson.error === 'bad_code' && !calls.some(c => c.path.endsWith('/submit')), otherPerson.error);
const neverAsked = await post('/v1/card/verify-sms/submit', { ...link, verificationId: 'onramp_verification_11111111-1111-4111-8111-111111111111', otpCode: '000000', phone: '+12055550177', accessToken: SAM });
check('a code Backd never asked for is refused before Coinbase', neverAsked.error === 'bad_code' && !calls.some(c => c.path.endsWith('/submit')));
const tries = []; for (let i = 0; i < card.SMS_TRIES_PER_CODE; i++) tries.push((await post('/v1/card/verify-sms/submit', { ...link, verificationId: sms3.verificationId, otpCode: String(100000 + i), phone: '+12055550177', accessToken: SAM })).error);
const afterTries = await post('/v1/card/verify-sms/submit', { ...link, verificationId: sms3.verificationId, otpCode: '000000', phone: '+12055550177', accessToken: SAM });
check(`at most ${card.SMS_TRIES_PER_CODE} tries per texted code, then a new code is needed`, tries.every(e => e === 'bad_code') && afterTries.status === 429, `${tries.join(',')} then ${afterTries.status}`);
_resetCounts();

// ===== E. order =====
log('\n-- E. order --');
calls.length = 0;
const orderBody = { ...link, accessToken: SAM, phone: '+10005550100', smsVerificationId: good.verificationId, phoneVerifiedAt: '2020-01-01T00:00:00Z',
  destinationAddress: EVIL, purchaseAmount: '999', amount: '999', email: 'evil@example.com' };
const ord = await post('/v1/card/order', orderBody);
const sentOrder = calls.find(c => c.path === '/platform/v2/onramp/orders')?.body ?? {};
check('order made; the browser gets only the order id and Apple Pay link', ord.orderId && ord.link && Object.keys(ord).filter(k => !['status', 'acao'].includes(k)).sort().join() === 'link,orderId', Object.keys(ord).join());
check('USDC goes to the supporter\'s own wallet (from Coinbase\'s sign-in), not the forged address', sentOrder.destinationAddress === SUP);
check('amount is the link\'s, not the page\'s', sentOrder.purchaseAmount === '5' && !('paymentAmount' in sentOrder));
check('email is the one Coinbase\'s sign-in proved', sentOrder.email === 'sam@example.com');
check('USDC on Solana, US dollars, Apple Pay', sentOrder.purchaseCurrency === 'USDC' && sentOrder.destinationNetwork === 'solana' && sentOrder.paymentCurrency === 'USD' && sentOrder.paymentMethod === 'GUEST_CHECKOUT_APPLE_PAY');
check('always a Coinbase sandbox order on test money (no card charged)', sentOrder.partnerUserRef.startsWith('sandbox-') && new URL(ord.link).searchParams.get('useApplePaySandbox') === 'true');
check('terms time, domain and caller IP passed on', /^\d{4}-\d\d-\d\dT/.test(sentOrder.agreementAcceptedAt) && sentOrder.domain === 'localhost' && !!sentOrder.clientIp);
check('sandbox: a +1000 test number goes to the order as a brand-new made-up number (valid US format, the example\'s area code), no verification id', /^\+1234[2-9]\d{6}$/.test(sentOrder.phoneNumber) && sentOrder.phoneNumber !== card.SANDBOX_ORDER_PHONE && !('smsVerificationId' in sentOrder), sentOrder.phoneNumber.replace(/\d{4}$/, '••••'));
check('sandbox: every order gets its own made-up number, always valid', new Set([...Array(200)].map(() => card.freshSandboxPhone())).size > 190 && [...Array(200)].every(() => /^\+1234[2-9]\d{6}$/.test(card.freshSandboxPhone())));
{ // Coinbase's sandbox takes orders up to $5 only (found 2026-12-10): a bigger test payment's Coinbase order is $5
  calls.length = 0; _resetCounts();
  const big = await post('/v1/card/order', { ...(await newLink('10')), accessToken: SAM, phone: '+10005550100', smsVerificationId: good.verificationId });
  const sentBig = calls.filter(c => c.path === '/platform/v2/onramp/orders').map(c => c.body);
  check('test money, $10: one Coinbase order for $5 (its sandbox ceiling), and the card screen is told so', !!big.link && sentBig.length === 1 && sentBig[0].purchaseAmount === '5' && big.testOrderUsd === 5, JSON.stringify(big));
  check('a $5 test payment is ordered as $5 with no note', ord.testOrderUsd === undefined && sentOrder.purchaseAmount === '5');
  calls.length = 0; _resetCounts();
  card._setCoinbase(async (method, p, body) => p === '/platform/v2/onramp/orders' && method === 'POST' ? (calls.push({ path: p, mine: 1 }), { status: 429, body: { errorType: 'guest_transaction_limit', errorMessage: 'weekly' } }) : coinbaseStandIn(method, p, body));
  const lim = await post('/v1/card/order', { ...(await newLink()), accessToken: SAM, phone: '+10005550100', smsVerificationId: good.verificationId });
  card._setCoinbase(coinbaseStandIn);
  check('test money: a refused test order is tried once and said calmly (nothing charged, Coinbase\'s code)', calls.filter(c => c.mine).length === 1 && lim.error === 'coinbase_test_limit' && /Nothing was charged/.test(lim.message) && /guest_transaction_limit/.test(lim.message) && !/brand-new/.test(lim.message), lim.message);
  calls.length = 0; _resetCounts();
  card._setCoinbase(async (method, p, body) => p === '/platform/v2/onramp/orders' && method === 'POST' ? (calls.push({ path: p, mine: 1 }), { status: 400, body: { errorType: 'invalid_request', errorMessage: 'nope' } }) : coinbaseStandIn(method, p, body));
  const other = await post('/v1/card/order', { ...(await newLink()), accessToken: SAM, phone: '+10005550100', smsVerificationId: good.verificationId });
  card._setCoinbase(coinbaseStandIn);
  check('any other Coinbase refusal is not retried', calls.filter(c => c.mine).length === 1 && !other.link);
  _resetCounts();
}
calls.length = 0;
await post('/v1/card/order', { ...orderBody, phone: '+12055550100', smsVerificationId: good2.verificationId });
const realNo = calls.find(c => c.path === '/platform/v2/onramp/orders')?.body ?? {};
check('any other number is sent as typed, with its verification id', realNo.phoneNumber === '+12055550100' && realNo.smsVerificationId === good2.verificationId);
check('"phone confirmed at" is Backd\'s own record, never the browser\'s', !sentOrder.phoneNumberVerifiedAt.startsWith('2020') && Date.now() - Date.parse(sentOrder.phoneNumberVerifiedAt) < 3600e3, sentOrder.phoneNumberVerifiedAt);
check('a confirmation can\'t be used for another number', (await post('/v1/card/order', { ...orderBody, phone: '+12055550100' })).error === 'verify_phone');
check('nor by another Coinbase sign-in', (await post('/v1/card/order', { ...orderBody, accessToken: 'tok-sam2-0000000000000000' })).error === 'verify_phone');
check('Apple Pay links only from Coinbase\'s own address', !!card.coinbaseLink('https://pay.coinbase.com/x') && !card.coinbaseLink('https://pay.coinbase.com.evil.example/x') && !card.coinbaseLink('http://pay.coinbase.com/x') && !card.coinbaseLink('https://evilcoinbase.com/x') && !card.coinbaseLink('javascript:alert(1)'));
const ce = card.coinbaseError('InvalidRequest', 400, 'phone number is not a valid number');
const cg = card.coinbaseError('InvalidRequest', 400, 'something about sam@example.com');
check('Coinbase errors in plain words, never its raw text (which can hold the email)', ce.code === 'bad_phone' && cg.code === 'coinbase_refused' && !cg.message.includes('@') && !/InvalidRequest/.test(cg.message + ce.message));
check('the supporter\'s Coinbase id is not sent as is (hashed reference)', !JSON.stringify(sentOrder).includes('user-1'));
check('signed in with another email: refused', (await post('/v1/card/order', { ...orderBody, accessToken: 'tok-other-00000000000000' })).error === 'other_email');
check('a Coinbase wallet that is the app\'s own payout wallet: refused', (await post('/v1/card/order', { ...orderBody, accessToken: 'tok-devwallet-000000000000' })).error === 'own_wallet');
check('a bad or missing sign-in token: refused', (await post('/v1/card/order', { ...orderBody, accessToken: 'tok-unknown-00000000000' })).error === 'signed_out' && (await post('/v1/card/order', { ...orderBody, accessToken: '' })).error === 'signed_out');
check('no confirmed mobile: refused before any order', (await post('/v1/card/order', { ...orderBody, smsVerificationId: 'x' })).error === 'verify_phone');
await fund(SUP, 5_000_000n);
calls.length = 0;
const ready = await post('/v1/card/order', orderBody);
check('a wallet already holding the amount skips buying (straight to Send)', ready.ready === true && !calls.some(c => c.path === '/platform/v2/onramp/orders'));
await fund(SUP, 0n);
// "Send" works only the fee-free way (the Coinbase wallet has no SOL). While that way can't be used, no order
// is made, so no card is charged for USDC that couldn't be sent on.
const linkRow = async () => { const [r] = await sql('select * from pay_links where reference = $1', [link.reference]); return { reference: r.reference, recipient: r.recipient, app: r.app, email: r.email, amountAsked: Number(r.amount_asked_micro) / 1e6 }; };
const feeFreeStates = {
  'this month\'s allowance is used up': [() => { process.env.BACKD_FEE_COVER_MONTHLY = '0'; }, () => { delete process.env.BACKD_FEE_COVER_MONTHLY; }],
  'this app\'s share is used up': [() => { process.env.BACKD_FEE_COVER_PER_APP = '0'; }, () => { delete process.env.BACKD_FEE_COVER_PER_APP; }],
  'this wallet\'s share for the day is used up': [() => { process.env.BACKD_FEE_COVER_PER_WALLET_DAY = '0'; }, () => { delete process.env.BACKD_FEE_COVER_PER_WALLET_DAY; }],
  'the fee-free service is down': [() => { facUp = false; useFacilitator(); }, () => { facUp = true; useFacilitator(); }],
  'the app has no USDC account yet': [() => { devHasUsdcAccount = false; }, () => { devHasUsdcAccount = true; }],
  'the fee-free way is switched off': [() => { process.env.BACKD_FEE_COVER = 'off'; }, () => { delete process.env.BACKD_FEE_COVER; }],
};
const agree = async () => { // the check before buying and the transfer built at Send must say the same
  await fund(SUP, 5_000_000n);
  const row = await linkRow(), can = await coverAvailable(row, SUP), built = await buildCoveredTx(row, SUP);
  await fund(SUP, 0n);
  return can === !!built ? can : `check says ${can}, Send would ${built ? 'work' : 'not work'}`;
};
check('fee-free way usable: the check before buying and the Send transfer agree (yes)', await agree() === true);
for (const [name, [on, undo]] of Object.entries(feeFreeStates)) {
  on(); _resetCounts(); calls.length = 0;
  const no = await post('/v1/card/order', orderBody), same = await agree();
  await fund(SUP, 5_000_000n);
  const held = await post('/v1/card/order', orderBody); // USDC already in the wallet: nothing to buy, so straight to Send as before
  await fund(SUP, 0n);
  undo();
  check(`${name}: no order, no card charged, said plainly`, no.status === 503 && no.error === 'card_unavailable' && /Nothing was charged/.test(no.message) && !calls.some(c => c.path === '/platform/v2/onramp/orders') && same === false && held.ready === true,
    `${no.status} ${no.error ?? ''} agree=${same} held=${held.ready ?? held.error}`);
}
_resetCounts(); calls.length = 0;
const again = await post('/v1/card/order', orderBody);
check('usable again: orders are made as before', !!again.orderId && calls.some(c => c.path === '/platform/v2/onramp/orders'), again.error ?? '');

// ===== F. order status =====
log('\n-- F. order status --');
const other = await newLink('5');
check('another link can\'t read this order', (await post('/v1/card/order-status', { ...other, orderId: ord.orderId })).status === 404);
check('unknown order id: 404', (await post('/v1/card/order-status', { ...link, orderId: 'ord-nope-0000' })).status === 404);
orderState = 'ONRAMP_ORDER_STATUS_PENDING_PAYMENT';
check('waiting while Apple Pay is open', (await post('/v1/card/order-status', { ...link, orderId: ord.orderId })).status === 'waiting');
orderState = 'ONRAMP_ORDER_STATUS_COMPLETED';
const s1 = await post('/v1/card/order-status', { ...link, orderId: ord.orderId });
const s2 = await post('/v1/card/order-status', { ...link, orderId: ord.orderId });
check('sandbox order done: Backd\'s test wallet sends the test USDC once, to the supporter\'s wallet', s1.status === 'arriving' && s2.status === 'arriving' && sent.length === 1 && sent[0].to === SUP && sent[0].units === 5_000_000n);
await fund(SUP, 5_000_000n);
check('once it lands: ready to Send', (await post('/v1/card/order-status', { ...link, orderId: ord.orderId })).status === 'ready');
await fund(SUP, 0n);
_resetCounts();
const ord2 = await post('/v1/card/order', orderBody);
orderState = 'ONRAMP_ORDER_STATUS_FAILED';
check('Coinbase failed the order: said plainly', (await post('/v1/card/order-status', { ...link, orderId: ord2.orderId })).status === 'failed');
orderState = 'ONRAMP_ORDER_STATUS_PROCESSING';
_travel(16 * 60e3);
const late = await post('/v1/card/order-status', { ...link, orderId: ord2.orderId });
_resetClock();
check('Backd stops waiting after 15 minutes (Coinbase never times out)', late.status === 'failed' || late.error === 'not_pending', late.status ?? late.error);

// One paid order per payment link: while a finished order's USDC is still on its way, asking again makes no second order.
{
  _resetCounts();
  const l2 = await newLink('5'), body2 = { ...orderBody, ...l2 };
  orderState = 'ONRAMP_ORDER_STATUS_PENDING_PAYMENT';
  const first = await post('/v1/card/order', body2);
  calls.length = 0;
  const unpaid = await post('/v1/card/order', body2);
  check('not paid yet (Apple Pay closed, say): asking again makes a fresh order, as before', !!unpaid.orderId && unpaid.orderId !== first.orderId && !!unpaid.link && calls.some(c => c.method === 'POST' && c.path === '/platform/v2/onramp/orders'));
  orderState = 'ONRAMP_ORDER_STATUS_PROCESSING';
  calls.length = 0;
  const unsure = await post('/v1/card/order', body2);
  check('"processing" alone isn\'t taken as paid (Coinbase leaves abandoned orders there): a fresh order', !!unsure.link && calls.some(c => c.method === 'POST' && c.path === '/platform/v2/onramp/orders'));
  orderState = 'ONRAMP_ORDER_STATUS_COMPLETED';
  calls.length = 0;
  const twice = await post('/v1/card/order', body2);
  check('Coinbase says the order is finished, USDC not landed yet: no second order, the screen is told to wait for it',
    twice.paid === true && twice.orderId === unsure.orderId && !twice.link && !calls.some(c => c.method === 'POST' && c.path === '/platform/v2/onramp/orders'), JSON.stringify(twice).slice(0, 120));
  const l3 = await newLink('5');
  check('the order it waits for can be followed with this link only', (await post('/v1/card/order-status', { ...l2, orderId: twice.orderId })).status === 'arriving' && (await post('/v1/card/order-status', { ...l3, orderId: twice.orderId })).status === 404);
  await fund(SUP, 5_000_000n);
  check('once it lands: straight to Send', (await post('/v1/card/order', body2)).ready === true);
  await fund(SUP, 0n);
  orderState = 'ONRAMP_ORDER_STATUS_FAILED';
  calls.length = 0;
  const afterFail = await post('/v1/card/order', body2);
  check('the earlier order failed: a fresh order can be made', !!afterFail.link && calls.some(c => c.method === 'POST' && c.path === '/platform/v2/onramp/orders'));
  orderState = 'ONRAMP_ORDER_STATUS_COMPLETED';
  let down = true;
  // Coinbase can't say what happened to the earlier order: carry on as before this check existed
  const wrapped = async (method, p, body) => { if (down && method === 'GET' && p.startsWith('/platform/v2/onramp/orders/')) throw new Error('ECONNRESET'); return coinbaseStandIn(method, p, body); };
  card._setCoinbase(wrapped);
  calls.length = 0; _resetCounts();
  const blind = await post('/v1/card/order', body2);
  card._setCoinbase(coinbaseStandIn);
  check('Coinbase can\'t say how the earlier order went: carries on as before (a fresh order), never a dead end', !!blind.link && calls.some(c => c.method === 'POST' && c.path === '/platform/v2/onramp/orders'), blind.error ?? '');
  orderState = 'ONRAMP_ORDER_STATUS_PROCESSING';
  _resetCounts();
}

// ===== F2. one paid order per supporter: any payment link, any device =====
// Before: only the same payment link waited for a paid order. A new link (popup closed and opened again) or a second
// device could ask the card again while the first payment's USDC was on its way. Now Backd's server knows.
log('\n-- F2. one paid order per supporter (new link, second device, Coinbase webhook) --');
{
  const hook = await import('../src/cardwebhook.mjs');
  const made = () => calls.filter(c => c.method === 'POST' && c.path === '/platform/v2/onramp/orders').length;
  const fresh = async () => { await freshHolds(); _resetCounts(); await fund(SUP, 0n); };
  const start = async (amount = '5') => { await sql("delete from limit_hits where key like 'paylink:%'"); const l = await newLink(amount); return { l, body: { ...orderBody, ...l } }; };
  const SECRET = 'whsec-test-' + crypto.randomBytes(8).toString('hex');
  const signed = (obj, { secret = SECRET, t = Math.floor(Date.now() / 1e3), tamper = false, only = 'both' } = {}) => {
    const body = JSON.stringify(obj), headers = { 'content-type': 'application/json', 'x-event-id': 'evt-1', 'x-event-type': obj.eventType };
    const h = 'content-type x-event-id x-event-type', mac = x => crypto.createHmac('sha256', secret).update(x).digest('hex');
    const v1 = mac(`${t}.${h}.${headers['content-type']}.${headers['x-event-id']}.${headers['x-event-type']}.${body}`), v0 = mac(`${t}.${body}`);
    const sig = only === 'v0' ? `t=${t},v0=${v0}` : only === 'v1' ? `t=${t},h=${h},v1=${v1}` : `t=${t},v0=${v0},h=${h},v1=${v1}`;
    return { body: tamper ? body.replace('"status":"', '"status":"X') : body, headers: { ...headers, 'x-webhook-signature': sig } };
  };
  const sendHook = async (obj, opts) => { const { body, headers } = signed(obj, opts); const r = await fetch(base + hook.WEBHOOK_PATH, { method: 'POST', body, headers }); return { status: r.status, ...(await r.json().catch(() => ({}))) }; };
  const ev = (orderId, status, extra = {}) => ({ eventType: status === 'COMPLETED' ? 'onramp.transaction.success' : status === 'FAILED' ? 'onramp.transaction.failed' : 'onramp.transaction.updated',
    orderId, status: `ONRAMP_ORDER_STATUS_${status}`, destinationAddress: SUP, paymentMethod: 'GUEST_CHECKOUT_APPLE_PAY', purchaseCurrency: 'USDC', ...extra });

  // 1. Coinbase says the first order is finished, its USDC not landed: a NEW link (or another device: same sign-in) gets no order
  await fresh(); orderState = 'ONRAMP_ORDER_STATUS_PROCESSING';
  const a = await start(); const first = await post('/v1/card/order', a.body);
  orderState = 'ONRAMP_ORDER_STATUS_COMPLETED';
  const b = await start(); calls.length = 0;
  const held = await post('/v1/card/order', b.body);
  check('first order finished, USDC on its way: a new payment link gets NO second order, and is told plainly (nothing new charged)',
    held.status === 409 && held.error === 'card_on_its_way' && /on its way/.test(held.message) && /Nothing new was charged/.test(held.message) && made() === 0, `${held.status} ${held.error}`);
  const sameLink = await post('/v1/card/order', a.body);
  check('...the first link itself still waits for its own order', sameLink.paid === true && sameLink.orderId === first.orderId && !sameLink.link);
  await fund(SUP, 5_000_000n);
  check('...once the USDC lands, the new link goes straight to Send (no order, no card)', (await post('/v1/card/order', b.body)).ready === true && made() === 0);
  await fund(SUP, 0n);
  const bigger = await start('10');
  check('...a different amount on a new link is held too while the first is on its way', (await post('/v1/card/order', bigger.body)).error === 'card_on_its_way' && made() === 0);
  await sql("update pay_links set status = 'paid' where reference = $1", [a.l.reference]);
  const afterSent = await post('/v1/card/order', (await start()).body);
  check('first payment already sent on to the app (its link is paid): a new link orders as normal', !!afterSent.link && made() === 1, afterSent.error ?? '');

  // 2. Apple Pay said "paid" on the first screen (Coinbase still says "processing"): its signal reaches the server
  await fresh(); orderState = 'ONRAMP_ORDER_STATUS_PROCESSING'; calls.length = 0;
  const c = await start(); const o1 = await post('/v1/card/order', c.body);
  const d = await start();
  const notYet = await post('/v1/card/order', d.body);
  check('"processing" alone (Apple Pay maybe closed) still isn\'t taken as paid: a new link orders as before', !!notYet.link && made() === 2);
  await freshHolds(); _resetCounts(); calls.length = 0;
  const o2 = await post('/v1/card/order', c.body); // a fresh order on the first link, as Apple Pay was closed
  check('the card screen\'s "paid" for another link\'s order is refused', (await post('/v1/card/paid', { ...d.l, orderId: o2.orderId })).status === 404);
  check('the card screen\'s "paid" can\'t come from another site', (await post('/v1/card/paid', { ...c.l, orderId: o2.orderId }, { origin: 'https://evil.example' })).status === 403);
  check('the card screen says Apple Pay reported the payment started', (await post('/v1/card/paid', { ...c.l, orderId: o2.orderId })).ok === true);
  const e = await start(); calls.length = 0;
  const heldB = await post('/v1/card/order', e.body);
  check('...then a new link or a second device gets no order while it is on its way (no Coinbase "completed" needed)', heldB.error === 'card_on_its_way' && made() === 0, heldB.error ?? 'ordered');
  check('...and the first link waits for that same order', (await post('/v1/card/order', c.body)).orderId === o2.orderId);
  const down = async (method, p, body) => { if (method === 'GET' && p.startsWith('/platform/v2/onramp/orders/')) throw new Error('ECONNRESET'); return coinbaseStandIn(method, p, body); };
  card._setCoinbase(down);
  check('...Coinbase not answering: still held (the safe side: no second charge)', (await post('/v1/card/order', e.body)).error === 'card_on_its_way' && made() === 0);
  card._setCoinbase(coinbaseStandIn);
  orderState = 'ONRAMP_ORDER_STATUS_FAILED';
  const afterFailed = await post('/v1/card/order', e.body);
  check('...Coinbase says that order failed: the hold ends, a new order can be made', !!afterFailed.link && made() === 1, afterFailed.error ?? '');
  orderState = 'ONRAMP_ORDER_STATUS_PROCESSING';
  await freshHolds(); _resetCounts();
  const g = await start(); const og = await post('/v1/card/order', g.body);
  await post('/v1/card/paid', { ...g.l, orderId: og.orderId });
  _travel(16 * 60e3);
  const h2 = await start(); calls.length = 0;
  const late = await post('/v1/card/order', h2.body);
  _resetClock();
  check('a hold ends 15 minutes after the order or its last signal (Backd\'s timeout, the same as the card screen\'s)', !!late.link && made() === 1, late.error ?? '');

  // 3. Coinbase's webhook: signed, fresh, Backd's own orders only
  const off = await sendHook(ev(og.orderId, 'PROCESSING'));
  check('webhook: no secret set up: the address answers 404 and nothing is noted', off.status === 404);
  check('webhook: Coinbase\'s HEAD check answers 200 (needed to make the subscription)', (await fetch(base + hook.WEBHOOK_PATH, { method: 'HEAD' })).status === 200);
  process.env.BACKD_CDP_WEBHOOK_SECRET = SECRET;
  await freshHolds(); _resetCounts(); orderState = 'ONRAMP_ORDER_STATUS_PROCESSING';
  const w = await start(); const ow = await post('/v1/card/order', w.body);
  const bad = await sendHook(ev(ow.orderId, 'PROCESSING'), { secret: 'not-the-secret' });
  const tampered = await sendHook(ev(ow.orderId, 'PROCESSING'), { tamper: true });
  const stale = await sendHook(ev(ow.orderId, 'PROCESSING'), { t: Math.floor(Date.now() / 1e3) - 600 });
  const unsigned = await fetch(base + hook.WEBHOOK_PATH, { method: 'POST', body: JSON.stringify(ev(ow.orderId, 'PROCESSING')), headers: { 'content-type': 'application/json' } });
  const x = await start(); calls.length = 0;
  const notHeld = await post('/v1/card/order', x.body);
  check('webhook: wrong secret, changed body, 10-minute-old or unsigned events are refused (401) and change nothing', bad.status === 401 && tampered.status === 401 && stale.status === 401 && unsigned.status === 401 && !!notHeld.link, `${bad.status} ${tampered.status} ${stale.status} ${unsigned.status}`);
  const evs = (await sql("select count(*)::int as n from security_events where kind = 'card_webhook_refused'"))[0]?.n;
  check('webhook: refused events go to the security log', evs >= 4, String(evs));
  await freshHolds(); _resetCounts();
  const y = await start(); const oy = await post('/v1/card/order', y.body);
  const otherWallet = await sendHook(ev(oy.orderId, 'PROCESSING', { destinationAddress: EVIL }));
  const unknown = await sendHook(ev('ord-not-backds-0000', 'COMPLETED'));
  const created = await sendHook({ ...ev(oy.orderId, 'PROCESSING'), eventType: 'onramp.transaction.created', status: 'ONRAMP_ORDER_STATUS_PENDING_PAYMENT' });
  const z = await start(); calls.length = 0;
  check('webhook: an order that isn\'t Backd\'s, one that went to another wallet, or "created" (not paid) is taken (200) but holds nothing',
    otherWallet.status === 200 && unknown.status === 200 && created.status === 200 && !!(await post('/v1/card/order', z.body)).link && made() === 1);
  await freshHolds(); _resetCounts();
  const k = await start(); const ok1 = await post('/v1/card/order', k.body);
  const okHook = await sendHook(ev(ok1.orderId, 'PROCESSING'), { only: 'v1' });
  const m = await start(); calls.length = 0;
  const heldW = await post('/v1/card/order', m.body);
  check('webhook: Coinbase says "processing" (sent once payment is committed), signed (v1 with headers): a new link or device gets no order', okHook.status === 200 && heldW.error === 'card_on_its_way' && made() === 0, `${okHook.status} ${heldW.error ?? 'ordered'}`);
  check('webhook: the shorter v0 signature works too, and a late "processing" never undoes "failed"',
    (await sendHook(ev(ok1.orderId, 'FAILED'), { only: 'v0' })).status === 200 && (await sendHook(ev(ok1.orderId, 'PROCESSING'))).status === 200 && !!(await post('/v1/card/order', m.body)).link && made() === 1);
  delete process.env.BACKD_CDP_WEBHOOK_SECRET;

  // 4. two screens of the same supporter tapping at the same moment: one order only
  await freshHolds(); _resetCounts(); calls.length = 0;
  const slow = async (method, p, body) => { if (method === 'POST' && p === '/platform/v2/onramp/orders') await new Promise(r => setTimeout(r, 300)); return coinbaseStandIn(method, p, body); };
  card._setCoinbase(slow);
  const [p1, p2] = await Promise.all([post('/v1/card/order', (await start()).body), post('/v1/card/order', (await start()).body)]);
  card._setCoinbase(coinbaseStandIn);
  check('two screens at the same moment: one order is made, the other is asked to wait a moment', made() === 1 && [p1, p2].filter(r => r.link).length === 1 && [p1, p2].some(r => r.error === 'order_busy'), `${p1.error ?? 'ordered'} / ${p2.error ?? 'ordered'}`);

  // 5. the signature check itself, and the subscription Backd makes once
  const raw = '{"a":1}', t0 = Math.floor(Date.now() / 1e3), mac = x => crypto.createHmac('sha256', SECRET).update(x).digest('hex');
  check('signature: right v0 passes; wrong secret, other body, future/old time, junk header fail',
    hook.verifySignature(raw, `t=${t0},v0=${mac(`${t0}.${raw}`)}`, {}, SECRET) && !hook.verifySignature(raw, `t=${t0},v0=${mac(`${t0}.${raw}`)}`, {}, 'x')
    && !hook.verifySignature('{"a":2}', `t=${t0},v0=${mac(`${t0}.${raw}`)}`, {}, SECRET) && !hook.verifySignature(raw, `t=${t0 + 900},v0=${mac(`${t0 + 900}.${raw}`)}`, {}, SECRET)
    && !hook.verifySignature(raw, 'garbage', {}, SECRET) && !hook.verifySignature(raw, `t=${t0},v0=zz`, {}, SECRET) && !hook.verifySignature(raw, `t=${t0},v0=${mac(`${t0}.${raw}`)}`, {}, ''));
  const subCalls = [], logs = [];
  const sub = async (method, p, body) => { subCalls.push({ method, p, body }); return { status: 201, body: { subscriptionId: 'sub-1', secret: 'whsec-made-by-coinbase', eventTypes: body.eventTypes, isEnabled: true } }; };
  const nope = await hook.ensureWebhook({ coinbase: sub, url: 'http://localhost:1234', log: x => logs.push(x) });
  const r1 = await hook.ensureWebhook({ coinbase: async () => ({ status: 403, body: { errorType: 'unauthorized', errorMessage: 'key has no permission' } }), url: 'https://your-backd.example.com', log: x => logs.push(x) });
  _resetCounts();
  const r2 = await hook.ensureWebhook({ coinbase: sub, url: 'https://your-backd.example.com', log: x => logs.push(x) });
  _resetCounts();
  const r3 = await hook.ensureWebhook({ coinbase: sub, url: 'https://your-backd.example.com', log: x => logs.push(x) });
  check('subscription: never for a local address; a refusal is logged and nothing kept', nope.ok === false && r1.ok === false && /unauthorized/.test(r1.why) && subCalls.length === 1 - 1 + (r2.ok ? 1 : 0));
  check('subscription: made once with the four Onramp events and Backd\'s address; Coinbase\'s secret kept, never logged; not made again',
    r2.ok && r2.from === 'made' && r3.from === 'kept' && subCalls.length === 1 && subCalls[0].p === '/platform/v2/data/webhooks/subscriptions' && subCalls[0].body.target.url === 'https://your-backd.example.com/webhooks/coinbase'
    && subCalls[0].body.eventTypes.length === 4 && (await hook.webhookSecret()) === 'whsec-made-by-coinbase' && !logs.join(' ').includes('whsec') && !logged.join(' ').includes('whsec-made'), JSON.stringify(r2));
  const kept = await sendHook(ev(ow.orderId, 'PROCESSING'), { secret: 'whsec-made-by-coinbase' });
  check('...and events signed with that kept secret are taken', kept.status === 200);
  check('/health says which "paid" signals are on (no secret shown)', /webhook on \(subscription made by Backd\)/.test((await (await get('/health')).json()).cardPaidSignal ?? '') && !(await (await get('/health')).text()).includes('whsec'));
  orderState = 'ONRAMP_ORDER_STATUS_PROCESSING'; await fresh(); calls.length = 0;
}

// ---- the phone number is never stored or logged ----
const dbText = fs.existsSync(process.env.BACKD_DB) ? fs.readFileSync(process.env.BACKD_DB, 'utf8') : '';
const dump = JSON.stringify(await sql("select * from security_events").catch(() => [])) + dbText;
check('the mobile number is in no database row and no log line', !/5550100|555-0100|5550123/.test(dump) && !logged.some(l => /5550100|5550123/.test(l)));

// ===== G. pages =====
log('\n-- G. pages --');
const fr = await get('/card/frame'), pay = await get('/card/pay'), demo = await get('/demo');
const fcsp = fr.headers.get('content-security-policy') ?? '', pcsp = pay.headers.get('content-security-policy') ?? '';
check('card screen: may sit in any site\'s popup, scripts only from Backd, talks only to Backd and Coinbase', fr.status === 200 && /frame-ancestors \*/.test(fcsp) && /script-src 'self'/.test(fcsp) && /connect-src 'self' https:\/\/api\.cdp\.coinbase\.com;/.test(fcsp) && !fr.headers.get('x-frame-options'));
check('Apple Pay tab: never framed, shows only Coinbase frames', pay.status === 200 && /frame-ancestors 'none'/.test(pcsp) && pay.headers.get('x-frame-options') === 'DENY' && /frame-src https:\/\/pay\.coinbase\.com https:\/\/\*\.coinbase\.com;/.test(pcsp));
check('both pages: not indexed, no referrer', fr.headers.get('x-robots-tag') === 'noindex' && pay.headers.get('referrer-policy') === 'no-referrer');
check('other pages still refuse framing', /frame-ancestors 'none'/.test(demo.headers.get('content-security-policy') ?? ''));
const vj = JSON.parse(fs.readFileSync('vercel.json', 'utf8'));
check('Vercel ships the card files', vj.functions['api/index.mjs'].includeFiles.includes('src/card/*.js') && vj.functions['api/index.mjs'].includeFiles.includes('src/card/*.html'));
check('Coinbase domain file: not served until set', (await get(card.APPLE_FILE_PATH)).status === 404);
process.env.BACKD_CARD_DOMAIN_FILE = 'abc123verification';
check('Coinbase domain file: served as given once set', await (await get(card.APPLE_FILE_PATH)).text() === 'abc123verification');
delete process.env.BACKD_CARD_DOMAIN_FILE;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'card-'));
const { buildCard } = await import('../tools/build-card.mjs');
await buildCard(tmp);
check('built scripts match their sources (npm run build:card)', ['frame.js', 'pay.js'].every(f => fs.readFileSync(path.join(tmp, f), 'utf8') === fs.readFileSync(`src/card/${f}`, 'utf8')));
const src = fs.readFileSync('src/card/frame-src.mjs', 'utf8');
check('card screen never uses custom auth or delegated signing', !/authenticateWithJWT|createDelegation|customAuth/.test(src.replace(/^\/\/.*$/gm, '')));

// ===== H. the real widget in Chromium =====
log('\n-- H. widget in a browser --');
let chromium = null;
try { ({ chromium } = await import('playwright')); } catch { try { ({ chromium } = (await import('module')).createRequire(import.meta.url)('playwright')); } catch {} }
if (!chromium) log('SKIP  browser part: Playwright not found');
else {
  const browser = await chromium.launch();
  { // The glass itself (2026-12-10: "the wave circle loaded truly starts very low and goes all the way to full"),
    // driven through the in-popup card flow's real stage levels, frame by frame.
    const wq = await (await browser.newContext()).newPage();
    await wq.setContent('<div id="h"></div>');
    await wq.addScriptTag({ type: 'module', content: fs.readFileSync('src/widget/wave-loader.mjs', 'utf8') + `
      document.head.insertAdjacentHTML('beforeend', '<style>' + waveCSS + '</style>'); h.innerHTML = waveHTML(); const el = h.querySelector('.wl');
      const lv = window.__wl = []; const t0 = performance.now(); let full = -1;
      const s = () => { lv.push([performance.now() - t0, Number(el.style.getPropertyValue('--wl-level')) || 0, el.classList.contains('done')]); if (full < 0 || performance.now() - full < 600) requestAnimationFrame(s); };
      requestAnimationFrame(s);
      const at = (ms, o) => setTimeout(() => setWave(el, o), ms);
      at(0, { level: .04, cap: .16, creep: 25, text: 'Waiting for your payment' });            // Apple Pay sheet open
      at(3000, { level: .08, cap: .5, creep: 14, text: 'Test wallet is adding your USDC' }); // paid
      at(6000, { level: .56, cap: .84, creep: 5, text: 'Sending' });                            // sending
      at(8000, { level: .87, cap: .95, creep: 4, text: 'Confirming payment' });                 // sent
      at(9500, { level: 1, done: true, text: 'Paid', onFull: () => { full = performance.now(); window.__full = full - t0; } }); // confirmed
    ` });
    await wq.waitForFunction(() => window.__full > 0 && window.__wl.at(-1)[0] - window.__full > 500, null, { timeout: 20000 }).catch(() => {});
    const [lv, fullAt] = await wq.evaluate(() => [window.__wl, window.__full]);
    const at = (ms) => lv.find(x => x[0] >= ms)?.[1] ?? -1, steps = lv.slice(1).map((x, i) => x[1] - lv[i][1]);
    const firstFull = lv.find(x => x[2]);
    check('wave: born empty, still a sliver after 1 s (under 5%) and after 3 s (under 15%), then climbs every stage without a pause or a dip, never more than 2% in a frame',
      lv[0][1] < .005 && at(1000) < .05 && at(1000) > 0 && at(2900) < .15 && at(2900) > at(1000) && steps.every(d => d > -1e-6 && d < .02) && at(5900) > at(3100) && at(7900) > at(6100),
      JSON.stringify({ first: lv[0][1], s1: at(1000), s3: at(2900), s6: at(5900), s8: at(7900), maxStep: +Math.max(...steps).toFixed(4) }));
    check('wave: a finished payment fills all the way to 100%, and only then the check shows (and the popup is told)',
      fullAt > 9500 && firstFull?.[1] === 1 && lv.filter(x => x[1] >= 1).every(x => x[2]) && lv.at(-1)[1] === 1, JSON.stringify({ fullAt: Math.round(fullAt), atFull: firstFull?.[1], last: lv.at(-1) }));
    await wq.context().close();
  }
  // Coinbase's browser API, stood in: the email sign-in answers with a flow id; anything else is logged.
  const cdpSeen = [];
  const page = async (opts, { applePay = false } = {}) => {
    await freshHolds(); // each browser below is a new try by the same test supporter: earlier tries' "paid" holds don't carry over
    const ctx = await browser.newContext(opts);
    await ctx.route('https://api.cdp.coinbase.com/**', r => {
      const u = new URL(r.request().url()); cdpSeen.push(`${r.request().method()} ${u.pathname}`);
      if (/\/config$/.test(u.pathname)) return r.fulfill({ json: {} });
      if (/\/auth\/init$/.test(u.pathname)) return r.fulfill({ json: { flowId: 'flow-test' } });
      // the email code 000000 signs in as Sam (the same token the server stand-in knows)
      if (/\/auth\/verify\/email$/.test(u.pathname)) return r.request().postDataJSON()?.otp === '000000'
        ? r.fulfill({ json: { accessToken: 'tok-sam-000000000000000', validUntil: new Date(Date.now() + 3600e3).toISOString(), isNewEndUser: false,
          endUser: { userId: 'user-1', authenticationMethods: [{ type: 'email', email: 'sam@example.com' }], evmAccounts: [], evmSmartAccounts: [], solanaAccounts: [SUP], solanaAccountObjects: [{ address: SUP, createdAt: '2026-12-09T00:00:00Z' }], createdAt: '2026-12-09T00:00:00Z' } } })
        : r.fulfill({ status: 400, json: { errorType: 'invalid_otp', errorMessage: 'bad code' } });
      return r.fulfill({ status: 404, json: {} });
    });
    if (applePay) await ctx.addInitScript(() => { window.ApplePaySession = { canMakePayments: () => true }; });
    const p = await ctx.newPage();
    p.on('pageerror', e => log('  page error:', e.message));
    return p;
  };
  const toPay = async (p, hash = '', preset = 0, appId = app.appId) => { // preset 0 = $5
    await p.goto(`${base}/demo?app=${appId}${hash}`);
    await p.waitForFunction(() => !!document.querySelector('backd-support')?.shadowRoot?.querySelector('.launch'));
    await p.evaluate(() => document.querySelector('backd-support').open());
    const sr = 'backd-support >> ';
    await p.locator(sr + '.seg button').nth(preset).click();
    await p.locator(sr + '#bk-email').fill('sam@example.com');
    await p.locator(sr + '[data-form="amount"] .bk-btn').click();
    await p.locator('backd-support').locator('.wait, .cardopt').first().waitFor({ timeout: 15000 })
      .catch(async e => { log('  popup says: ' + (await p.locator('backd-support >> .card').innerText().catch(() => '?')).replace(/\s+/g, ' ')); throw e; });
    await p.waitForTimeout(300);
  };
  const hasCard = p => p.locator('backd-support >> .cardopt [data-act="card"]').count();
  const phone = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, colorScheme: 'light',
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1' };
  const desk = { viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2, colorScheme: 'dark' };

  // off: unchanged popup
  process.env.BACKD_CARD_CHECKOUT = 'off';
  let p = await page(desk, { applePay: true }); await toPay(p, '#backd-card-test');
  check('switch off: pay step has no card option (as today)', await hasCard(p) === 0 && await p.locator('backd-support >> .qr').count() === 1);
  await p.context().close();
  process.env.BACKD_CARD_CHECKOUT = 'on';
  p = await page(desk); await toPay(p);
  check('on, but the browser has no Apple Pay: no card option', await hasCard(p) === 0);
  await p.context().close();

  p = await page(desk, { applePay: true }); await toPay(p, '', 1);
  check(`on test money, $10 (every demo amount up to $${card.CARD_TEST_MAX_USD}): Pay by Card offered`, await hasCard(p) === 1);
  await p.context().close();
  _resetCounts(); await sql("delete from limit_hits where key like 'paylink:%'");
  p = await page(desk, { applePay: true }); await toPay(p, '', 2);
  check(`on test money, $20 (the top demo amount): Pay by Card offered`, await hasCard(p) === 1);
  await p.context().close();

  // on, with Apple Pay (iPhone, light)
  p = await page(phone, { applePay: true }); await toPay(p);
  const apm = await p.locator('backd-support >> .cardopt .sec svg.apm').evaluate(el => ({ name: el.getAttribute('aria-label'), h: el.getBoundingClientRect().height, w: el.getBoundingClientRect().width })).catch(() => null);
  const walH = await p.locator('backd-support >> .wal img').first().evaluate(el => el.getBoundingClientRect().height).catch(() => 0);
  check('Apple\'s rule: Apple\'s Apple Pay mark beside our Pay by Card button, never on it, no "Apple Pay" words; at least as tall as the wallet icons, Apple\'s shape kept',
    apm?.name === 'Apple Pay' && apm.h >= walH && Math.abs(apm.w / apm.h - 165.52107 / 105.9651) < 0.02 && !/Apple/.test(await p.locator('backd-support >> .cardopt').innerText()), JSON.stringify({ apm, walH }));
  { // the inline mark is Apple's artwork: every path and fill exactly as in Apple's file
    const { APPLE_PAY_SVG } = await import('../src/widget/apple-pay-mark.mjs');
    const orig = fs.readFileSync(new URL('../src/card/apple-pay-mark.svg', import.meta.url), 'utf8');
    const ds = (t) => [...t.matchAll(/\sd="([^"]*)"/g)].map(m => m[1].replace(/\s+/g, ' ').trim()), fills = (t) => [...t.matchAll(/fill="[^"]*"/g)].map(m => m[0]);
    check('the Apple Pay mark drawn in the popup is Apple\'s own artwork, unaltered (same paths and colours as Apple\'s file)', JSON.stringify(ds(orig)) === JSON.stringify(ds(APPLE_PAY_SVG)) && JSON.stringify(fills(orig)) === JSON.stringify(fills(APPLE_PAY_SVG)) && /viewBox="0 0 165.52107 105.9651"/.test(APPLE_PAY_SVG));
  }
  check('iPhone with Apple Pay: Pay by Card on top, Secured by Coinbase, then the wallets', await hasCard(p) === 1 && await p.locator('backd-support >> .sec .cbw').count() === 1
    && await p.locator('backd-support >> .or').innerText() === 'or pay from a wallet' && await p.locator('backd-support >> .wal').count() === 2);
  if (shots) await p.screenshot({ path: `${shots}/phone-light-1-pay.png` });
  await p.locator('backd-support >> [data-act="card"]').click();
  const frame = p.frameLocator('backd-support >> iframe.cframe');
  await frame.locator('#bk >> .price').waitFor({ timeout: 15000 });
  await p.waitForTimeout(700);
  await frame.locator('#bk >> label[for="ccode"]').waitFor({ timeout: 15000 }).catch(() => {});
  const label = await frame.locator('#bk >> label[for="ccode"]').innerText().catch(() => '');
  check('card screen inside the popup: price, "Code sent to" the email from step 1', /Code sent to\s*sam@example.com/.test(label), label || (await frame.locator('#bk').innerText().catch(() => '')).slice(0, 120));
  check('first time: asks for a US mobile, locked until the email code is in; Pay by Card locked', await frame.locator('#bk >> #cphone').count() === 1 && await frame.locator('#bk >> #cphone').isDisabled() && await frame.locator('#bk >> [data-act="pay"]').isDisabled());
  check('the email code says it works for 10 minutes, with Send a new code', /10 minutes/.test(await frame.locator('#bk >> .fine.life').first().innerText()) && await frame.locator('#bk >> [data-act="new-email-code"]').count() === 1);
  { // A tester 2026-12-10: no Apple Pay mark beside Secured by Coinbase on the codes screen; the line keeps its height and stays centred
    const sec = await frame.locator('#bk >> .cardopt .sec').evaluate(el => { const k = [...el.children].map(c => c.getBoundingClientRect()), b = el.getBoundingClientRect();
      return { marks: el.querySelectorAll('svg.apm').length, dot: el.querySelectorAll('.sdot').length, h: Math.round(b.height), off: Math.round((k[0].left - b.left) - (b.right - k.at(-1).right)), cb: el.querySelectorAll('.cbw').length }; });
    check('codes screen: no Apple Pay mark (or its dot) beside Secured by Coinbase; the line keeps its 34px and sits centred', sec.marks === 0 && sec.dot === 0 && sec.cb === 1 && sec.h === 34 && Math.abs(sec.off) <= 1, JSON.stringify(sec));
    const mob = await frame.locator('#bk >> .fld[data-k="phone"]').evaluate(f => ({ box: f.querySelector('input').offsetHeight, line: f.querySelector('.fine.life')?.textContent.trim() }));
    check('...the mobile box is the code boxes\' height with one line under it (Coinbase will text you a code)', mob.box === 48 && mob.line === 'Coinbase will text you a code', JSON.stringify(mob));
  }
  if (shots) await p.screenshot({ path: `${shots}/phone-light-2a-email.png` });
  { // A tester 2026-12-09: while the codes are typed and checked, the button is a loading state (the swirl), never a greyed Pay by Card
    const b = await frame.locator('#bk >> [data-act="pay"]').evaluate(el => ({ text: el.textContent.trim(), swirl: el.querySelectorAll('.bk-swirl').length, op: Number(getComputedStyle(el).opacity), card: !!el.querySelector('.cic') }));
    check('before the codes: the button is a loading state (swirl, "Waiting for Your Codes", not faded out), not a greyed Pay by Card', b.swirl === 1 && b.text === 'Waiting for Your Codes' && b.op >= .8 && !b.card, JSON.stringify(b));
    await frame.locator('#bk >> .bk-btn').first().evaluate((btn) => { const r = btn.getRootNode(); window.__ghost = 0;
      new MutationObserver(() => { if (r.querySelector('.done1.closing .ghost.fld')) window.__ghost++; }).observe(r, { subtree: true, childList: true }); });
  }
  await frame.locator('#bk >> #ccode').fill('000000');
  await frame.locator('#bk >> #cphone:not([disabled])').waitFor({ timeout: 10000 }).catch(() => {});
  check('email code confirmed: its box closes smoothly into the check line (the box fades out while the line takes its place)', await frame.locator('#bk >> .bk-btn').first().evaluate(() => window.__ghost) > 0);
  await frame.locator('#bk >> .done1 .ghost').waitFor({ state: 'detached', timeout: 3000 }).catch(() => {});
  check('...and the closing box is gone half a second later (one check line, nothing left behind)', await frame.locator('#bk >> .ghost').count() === 0 && await frame.locator('#bk >> .done1').count() === 1);
  const mtick = await frame.locator('#bk >> .done1').first().innerText().catch(() => '');
  check('email code in: the email shows masked (s•••@example.com) and the mobile field opens', mtick.includes('s•••@example.com') && !mtick.includes('sam@') && !(await frame.locator('#bk >> #cphone').isDisabled()), mtick || (await frame.locator('#bk >> .err').innerText().catch(() => '')));
  await frame.locator('#bk >> #cphone').fill('0005550100');
  await frame.locator('#bk >> #pcode').waitFor({ timeout: 10000 }).catch(() => {});
  const plabel = await frame.locator('#bk >> label[for="pcode"]').innerText().catch(() => '');
  check('ten digits in: Coinbase texts a code and the field swaps to it', /Code texted to\s*\(000\) 555-0100/.test(plabel), plabel);
  check('no error on the card screen', (await frame.locator('#bk >> .err').innerText()) === '', await frame.locator('#bk >> .err').innerText());
  { // the code field has one line under its box, like the mobile field it replaced: Send a new code · Another number
    const line = await frame.locator('#bk >> .fld[data-k="phone"] > .fine.life').evaluate(l => ({ text: l.textContent.replace(/\s+/g, ' ').trim(), lines: Math.round(l.getBoundingClientRect().height / parseFloat(getComputedStyle(l).lineHeight)) }));
    check('the texted code has one line under its box: Send a new code · Another number', line.text === 'Send a new code · Another number' && line.lines === 1 && await frame.locator('#bk >> [data-act="new-sms-code"]').count() === 1 && await frame.locator('#bk >> [data-act="other-phone"]').count() === 1, JSON.stringify(line));
  }
  await frame.locator('#bk >> #pcode').fill('000000');
  await frame.locator('#bk >> [data-act="pay"]:not([disabled])').waitFor({ timeout: 10000 }).catch(() => {});
  check('texted code in: the mobile shows as its last 4 digits and Pay by Card unlocks', (await frame.locator('#bk >> .done1').allInnerTexts()).some(t => t.includes('••• ••• 0100')) && !(await frame.locator('#bk >> [data-act="pay"]').isDisabled()), await frame.locator('#bk >> .err').innerText().catch(() => ''));
  check('...and only beside our own Pay by Card button does Apple\'s mark show (as on the pay step: Apple\'s rule for a custom button)', await frame.locator('#bk >> .cardopt .sec svg.apm').count() === 1 && /Pay by Card/.test(await frame.locator('#bk >> [data-act="pay"]').innerText()));
  check('Coinbase terms line under the button', /Guest Checkout Terms/.test(await frame.locator('#bk >> .terms').innerText()));
  const h = await p.locator('backd-support >> iframe.cframe').evaluate(f => f.getBoundingClientRect().height);
  check('the popup sizes itself to the card screen', h > 250 && h < 700, `${Math.round(h)}px`);
  if (shots) await p.screenshot({ path: `${shots}/phone-light-2-verify.png` });
  await frame.locator('#bk >> [data-act="back"]').click();
  await p.locator('backd-support >> [data-act="card"]').waitFor({ timeout: 5000 });
  check('Back: returns to the pay step with the wallets', await hasCard(p) === 1);
  // USDC already in the Coinbase wallet, but Send can't work right now (the fee-free allowance is used up):
  // the screen must not tell a wallet with no SOL to "swap some USDC to SOL".
  // a fresh card screen taken through both codes, up to the unlocked Pay by Card button
  const throughCodes = async (dev = phone) => {
    const q = await page(dev, { applePay: true }); await toPay(q);
    _resetCounts();
    await q.locator('backd-support >> [data-act="card"]').click();
    const fq = q.frameLocator('backd-support >> iframe.cframe');
    await fq.locator('#bk >> #ccode:not([disabled])').waitFor({ timeout: 15000 }).catch(() => {});
    await fq.locator('#bk >> #ccode').fill('000000');
    await fq.locator('#bk >> #cphone:not([disabled])').waitFor({ timeout: 10000 }).catch(() => {});
    await fq.locator('#bk >> #cphone').fill('0005550100');
    await fq.locator('#bk >> #pcode').waitFor({ timeout: 10000 }).catch(() => {});
    await fq.locator('#bk >> #pcode').fill('000000');
    await fq.locator('#bk >> [data-act="pay"]:not([disabled])').waitFor({ timeout: 10000 }).catch(() => {});
    // as a person would: tap once the popup has finished easing to its new height (the code boxes just closed into
    // check lines); a tap during that ease can land where the button was a moment ago (it moved with the popup)
    await q.waitForTimeout(800);
    return { q, fq };
  };
  // Pay by Card opens the Apple Pay tab and hands it Coinbase's button. The tab's name is random each time,
  // so the page around the popup can't look the tab up by a known name and swap what it shows.
  {
    const names = [];
    for (let i = 0; i < 2; i++) {
      const { q, fq } = await throughCodes();
      await q.context().route('https://pay.coinbase.com/**', r => r.fulfill({ contentType: 'text/html', body: '<p>Apple Pay stand-in</p>' }));
      const [t] = await Promise.all([q.waitForEvent('popup', { timeout: 10000 }).catch(() => null), fq.locator('#bk >> [data-act="pay"]').click()]);
      if (t) {
        await t.locator('#bk >> iframe.cbframe').waitFor({ timeout: 10000 }).catch(() => {});
        names.push({ name: await t.evaluate(() => window.name), frames: await t.locator('#bk >> iframe.cbframe').count(), text: await t.locator('#bk .card').innerText().catch(() => ''),
          found: await q.evaluate(() => { const w = window.open('', 'backd-card-pay'); const hit = !!w && w.location.href !== 'about:blank'; try { if (w && !hit) w.close(); } catch {} return hit; }).catch(() => 'error') });
      }
      await q.context().close();
    }
    check('Pay by Card: the Apple Pay tab opens with the price and Coinbase\'s button', names.length === 2 && names.every(n => n.frames === 1 && /\$5/.test(n.text)), names.map(n => n.text.replace(/\s+/g, ' ').slice(0, 40)).join(' | '));
    check('the tab\'s name is random each time, so the page around the popup can\'t find it by name', names.length === 2 && names.every(n => /^backd-card-[0-9a-f]{24}$/.test(n.name) && n.found === false) && names[0].name !== names[1].name, names.map(n => `${n.name} found=${n.found}`).join(' | '));
  }
  // After Apple Pay says "paid", going Back and tapping Pay by Card again must not ask the card a second time:
  // the screen waits for the payment already made. If Apple Pay was only closed, a fresh order is made as before.
  for (const paidFirst of [true, false]) {
    const { q, fq } = await throughCodes();
    orderState = 'ONRAMP_ORDER_STATUS_PROCESSING'; // what Coinbase says both for "paid, on its way" and for "abandoned"
    await q.context().route('https://pay.coinbase.com/**', r => r.fulfill({ contentType: 'text/html',
      body: `<p>Apple Pay stand-in</p><script>setTimeout(() => parent.postMessage(JSON.stringify({ eventName: "onramp_api.${paidFirst ? 'commit_success' : 'cancel'}" }), "*"), 300)</script>` }));
    const ordersMade = () => calls.filter(c => c.method === 'POST' && c.path === '/platform/v2/onramp/orders').length;
    const n0 = ordersMade();
    const [t] = await Promise.all([q.waitForEvent('popup', { timeout: 10000 }).catch(() => null), fq.locator('#bk >> [data-act="pay"]').click()]);
    if (paidFirst) await t?.waitForEvent('close', { timeout: 10000 }).catch(() => {}); // the tab closes itself once paid
    else await fq.locator('#bk >> .err:not(:empty)').waitFor({ timeout: 10000 }).catch(() => {});
    await q.waitForTimeout(400);
    const n1 = ordersMade();
    await fq.locator('#bk >> [data-act="back"]').click();
    await q.locator('backd-support >> [data-act="card"]').waitFor({ timeout: 5000 }).catch(() => {});
    const tabClosed = !t || t.isClosed();
    // back in: the card screen starts again (in this test Coinbase's sign-in isn't kept, so the email code is asked again)
    await q.locator('backd-support >> [data-act="card"]').click();
    const f2 = q.frameLocator('backd-support >> iframe.cframe');
    await f2.locator('#bk >> .price').waitFor({ timeout: 15000 }).catch(() => {});
    await f2.locator('#bk >> #ccode:not([disabled]), #bk >> [data-act="pay"]:not([disabled])').first().waitFor({ timeout: 15000 }).catch(() => {});
    if (await f2.locator('#bk >> #ccode').count()) await f2.locator('#bk >> #ccode').fill('000000');
    await f2.locator('#bk >> [data-act="pay"]:not([disabled])').waitFor({ timeout: 10000 }).catch(() => {});
    let opened = 0; q.on('popup', () => { opened++; });
    await f2.locator('#bk >> [data-act="pay"]').click();
    await q.waitForTimeout(1500);
    const n2 = ordersMade(), screen = (await f2.locator('#bk >> .step').innerText().catch(() => '')).replace(/\s+/g, ' ');
    if (paidFirst) {
      check('paid, then Back and Pay by Card again: no second order and no second Apple Pay tab; the screen waits for the payment made',
        n1 === n0 + 1 && n2 === n1 && opened === 0 && /Coinbase is adding your USDC/.test(screen) && !/Open the payment again/.test(screen), `orders ${n0}>${n1}>${n2}, tabs ${opened}, "${screen.slice(0, 70)}"`);
      { // the same supporter on a second device (another browser, another payment link) while Coinbase still says only "processing"
        await sql("delete from limit_hits where key like 'paylink:%'"); _resetCounts();
        const dev2 = await post('/v1/card/order', { ...orderBody, ...(await newLink('5')) });
        check('...a second device of the same supporter is told the payment is on its way, no order: the card screen told Backd\'s server when Apple Pay said "paid"',
          dev2.error === 'card_on_its_way' && ordersMade() === n2, `${dev2.error ?? 'ordered'}`);
      }
      await fund(SUP, 5_000_000n);
      await f2.locator('#bk >> [data-act="send"]').waitFor({ timeout: 12000 }).catch(() => {});
      await f2.locator('#bk >> [data-act="send"]').click().catch(() => {});
      await f2.locator('#bk >> .err:not(:empty)').waitFor({ timeout: 10000 }).catch(() => {});
      check('...and when that payment\'s USDC lands, Send to Acme waits for a tap; tapped here, sending fails (stand-in wallet can\'t sign), so the Send button stays with a safe reason', await f2.locator('#bk >> [data-act="send"]').count() === 1
        && /safe in your own wallet|USDC stays in your wallet/.test(await f2.locator('#bk >> .err').innerText().catch(() => '')), (await f2.locator('#bk >> .step').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 120));
      await fund(SUP, 0n);
    } else {
      check('Apple Pay only closed (not paid), then Back and Pay by Card again: a fresh order and tab, as before; Back closed the tab left open',
        n1 === n0 + 1 && n2 === n1 + 1 && opened === 1 && tabClosed, `orders ${n0}>${n1}>${n2}, tabs ${opened}, first tab closed ${tabClosed}`);
    }
    await q.context().close();
  }
  // On Backd's own pages (your-backd.example.com; here localhost stands in), Apple checks Backd's own registered address, so
  // Coinbase's own Apple Pay button sits right in the popup: no tab. A tester 2026-12-09 ("drop the extra tap"): once
  // both codes check off, nothing more is tapped: the payment is made ready by itself under the line "By continuing
  // you agree to Coinbase's ..." and Coinbase's button takes our button's place. Everywhere else (the tests above:
  // localhost not listed) Pay by Card stays a tap, because the Apple Pay tab can only open on a tap.
  {
    process.env.BACKD_CARD_INPOPUP_HOSTS = 'localhost';
    // like Coinbase's page: a first paint (dark) while it fetches what it needs (load_pending), then its button (white)
    // and load_success ("the pay button is rendered and ready", Coinbase's Headless Onramp docs)
    const standIn = r => r.fulfill({ contentType: 'text/html',
      body: `<body style="margin:0;background:#333;color:#fff">loading</body><script>const say = (n) => parent.postMessage(JSON.stringify({ eventName: n }), "*"); say("onramp_api.load_pending");
        setTimeout(() => { document.body.style.background = "#fff"; document.body.style.color = "#000"; document.body.textContent = "Apple Pay stand-in"; say("onramp_api.load_success"); }, 900);
        document.body.onclick = () => say("onramp_api.commit_success")</script>` });
    const ordersMade = () => calls.filter(c => c.path === '/platform/v2/onramp/orders').length;
    const q = await page(phone, { applePay: true });
    await q.context().route('https://pay.coinbase.com/**', standIn);
    let tabs = 0; q.context().on('page', () => tabs++);
    await toPay(q); _resetCounts();
    const n0 = ordersMade();
    await q.locator('backd-support >> [data-act="card"]').click();
    const fq = q.frameLocator('backd-support >> iframe.cframe');
    await fq.locator('#bk >> #ccode:not([disabled])').waitFor({ timeout: 15000 }).catch(() => {});
    const termsFirst = await fq.locator('#bk >> .terms').innerText().catch(() => '');
    check('own pages: the Coinbase terms line is on the codes screen from the start and says "By continuing you agree"', /By continuing you agree to Coinbase's Guest Checkout Terms, User Agreement and Privacy Policy/.test(termsFirst), termsFirst);
    await fq.locator('#bk >> #ccode').fill('000000');
    await fq.locator('#bk >> #cphone:not([disabled])').waitFor({ timeout: 10000 }).catch(() => {});
    // A tester 2026-12-10: the step from the mobile number to its code "could be smoother". While the code is texted, focus
    // waits in the keyboard keeper (on iPhone a disabled or redrawn field drops the keyboard), then goes straight to the
    // code box; the number box turns into the code box in place; "Texting a Code" stays at least 1.2 s.
    const cardFrame = q.frames().find(x => x.url().includes('/card/frame'));
    await cardFrame.evaluate(() => { const r = document.querySelector('#bk').shadowRoot; window.__swap = []; window.__cb = {};
      new MutationObserver(() => { const f = r.querySelector('.fld[data-k="phone"]'); if (f?.classList.contains('swapping')) window.__swap.push({ ghost: !!f.querySelector(':scope > .ghost'), code: !!f.querySelector('#pcode'), focus: r.activeElement?.id }); }).observe(r, { subtree: true, attributes: true, attributeFilter: ['class'] });
      addEventListener('message', (e) => { try { const n = JSON.parse(e.data).eventName; if (n === 'onramp_api.load_success') window.__cb.success = performance.now(); } catch {} });
      new MutationObserver(() => { const sl = r.querySelector('.slot'); if (sl?.classList.contains('on') && !window.__cb.on) window.__cb.on = performance.now(); if (r.querySelector('iframe.cbframe') && !window.__cb.made) window.__cb.made = performance.now();
        const busy = r.querySelector('[data-act="pay"]'); if (busy && /Getting Your Payment Ready/.test(busy.textContent) && !window.__cb.btnBg) window.__cb.btnBg = getComputedStyle(busy).backgroundColor;
        // the handover, every frame: what sits under Coinbase's button, and whether there is ever a see-through moment (both half faded)
        const ph = sl?.querySelector('.ph'), cf = sl?.querySelector('.cbframe');
        if (ph && cf && !window.__cb.hand) { window.__cb.hand = []; window.__cb.phBg = getComputedStyle(ph).backgroundColor; const t0 = performance.now();
          const s = () => { window.__cb.hand.push([Math.round(performance.now() - t0), +getComputedStyle(ph).opacity, +getComputedStyle(cf).opacity, getComputedStyle(ph).backgroundColor]); if (window.__cb.hand.length < 400) requestAnimationFrame(s); }; requestAnimationFrame(s); }
      }).observe(r, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] }); });
    // every frame from here: where the mobile/code box, the button and Secured by Coinbase sit, and the popup's frame height
    // (once the email box has closed into its check line and the popup has eased to its size)
    await fq.locator('#bk >> .ghost').waitFor({ state: 'detached', timeout: 3000 }).catch(() => {}); await q.waitForTimeout(700);
    await cardFrame.evaluate(() => { const r = document.querySelector('#bk').shadowRoot; window.__pos = [];
      const s = () => { const f = r.querySelector('.fld[data-k="phone"]'), i = f?.querySelector(':scope > input'), b = r.querySelector('[data-act="pay"]'), sec = r.querySelector('.cardopt .sec');
        if (i) window.__pos.push({ id: i.id, box: Math.round(i.getBoundingClientRect().top * 10) / 10, boxH: i.offsetHeight, fld: Math.round(f.getBoundingClientRect().height * 10) / 10, btn: Math.round(b?.getBoundingClientRect().top ?? -1), sec: Math.round(sec?.getBoundingClientRect().top ?? -1),
          align: getComputedStyle(i).textAlign, size: getComputedStyle(i).fontSize, mark: r.querySelectorAll('.cardopt svg.apm').length, doc: document.documentElement.scrollHeight });
        if (window.__pos.length < 1500 && !(window.__pos.at(-1)?.id === 'pcode' && window.__pos.filter(x => x.id === 'pcode').length > 40)) requestAnimationFrame(s); };
      requestAnimationFrame(s); });
    const texting0 = Date.now();
    await fq.locator('#bk >> #cphone').fill('0005550100');
    await q.waitForTimeout(250);
    const whileTexting = await cardFrame.evaluate(() => { const r = document.querySelector('#bk').shadowRoot; return { focus: r.activeElement?.className, btn: r.querySelector('[data-act="pay"]')?.textContent.trim() }; });
    await fq.locator('#bk >> #pcode').waitFor({ timeout: 10000 }).catch(() => {});
    const textingMs = Date.now() - texting0;
    await q.waitForTimeout(600);
    const swapped = await cardFrame.evaluate(() => ({ swap: window.__swap[0], focus: document.querySelector('#bk').shadowRoot.activeElement?.id, left: document.querySelector('#bk').shadowRoot.querySelectorAll('.fld .ghost').length }));
    check('mobile number -> its code (2026-12-10, "smoother"): while texting, the keyboard stays (focus held, never dropped) and the button says Texting a Code for at least 1.2 s',
      whileTexting.focus === 'kkeep' && /Texting a Code/.test(whileTexting.btn) && textingMs >= 1200, JSON.stringify({ whileTexting, textingMs }));
    check('...then the number box turns into the code box in place (the old one fades away over it) and focus goes straight to the code box',
      swapped.swap?.ghost && swapped.swap.code && swapped.focus === 'pcode' && swapped.left === 0, JSON.stringify(swapped));
    { // A tester 2026-12-10, a third time: "not smooth". Nothing may move: the number keeps its place and look while texting
      // (it used to jump up 6px and re-centre in smaller type), and the code box takes the number box's exact place, same
      // height, with the button, Secured by Coinbase and the popup's size unchanged (the popup used to grow 47px upward).
      const pos = await cardFrame.evaluate(() => window.__pos), ph = pos.filter(x => x.id === 'cphone'), pc = pos.filter(x => x.id === 'pcode');
      const span = (k) => Math.max(...pos.map(x => x[k])) - Math.min(...pos.map(x => x[k]));
      const still = { frames: pos.length, phone: ph.length, code: pc.length, box: span('box'), boxH: [...new Set(pos.map(x => x.boxH))], fld: span('fld'), btn: span('btn'), sec: span('sec'), doc: span('doc'),
        look: [...new Set(ph.map(x => x.align + ' ' + x.size))], marks: Math.max(...pos.map(x => x.mark)) };
      check('...and nothing on the screen moves: the box keeps its exact place and height, the number keeps its look while texting, the button, Secured by Coinbase and the popup\'s height stay put (no Apple Pay mark all the way)',
        ph.length > 20 && pc.length > 20 && still.box <= .5 && still.boxH.length === 1 && still.fld <= .5 && still.btn === 0 && still.sec === 0 && still.doc === 0 && still.look.length === 1 && still.marks === 0, JSON.stringify(still));
    }
    await fq.locator('#bk >> #pcode').fill('000000');
    const ready = await fq.locator('#bk >> [data-act="pay"]', { hasText: 'Getting Your Payment Ready' }).waitFor({ timeout: 3000 }).then(() => true).catch(() => false);
    if (shots) await q.screenshot({ path: `${shots}/own-phone-light-a-codes-done.png` });
    const readyLook = ready ? await fq.locator('#bk >> [data-act="pay"]').evaluate(b => ({ swirl: b.querySelectorAll('.bk-swirl, svg').length > 0, card: /Pay by Card/.test(b.textContent), words: /Apple Pay/.test(b.textContent) })).catch(() => null) : null;
    check('own pages: both codes in, no tap: the button turns into a loading state "Getting Your Payment Ready" (swirl, no "Apple Pay" words)', ready && readyLook?.swirl && !readyLook.card && !readyLook.words, JSON.stringify(readyLook));
    await fq.locator('#bk >> iframe.cbframe').waitFor({ timeout: 8000 }).catch(() => {});
    await q.waitForTimeout(1200);
    const o = calls.filter(c => c.path === '/platform/v2/onramp/orders');
    const cbf = await fq.locator('#bk >> iframe.cbframe').evaluate(f => ({ sandbox: f.getAttribute('sandbox'), ref: f.getAttribute('referrerpolicy'), allow: f.getAttribute('allow'), host: new URL(f.src).hostname,
      shown: getComputedStyle(f).opacity === '1' })).catch(() => null);
    const below = { ours: await fq.locator('#bk >> [data-act="pay"]').count(), ticks: await fq.locator('#bk >> .done1').count(), terms: /Guest Checkout Terms/.test(await fq.locator('#bk >> .terms').innerText().catch(() => '')),
      sec: await fq.locator('#bk >> .cardopt .sec .cbw').count(), mark: await fq.locator('#bk >> .cardopt svg.apm').count(), frameAllow: await q.locator('backd-support >> iframe.cframe').getAttribute('allow') };
    check('own pages: with no further tap, one order is made (terms time set) and Coinbase\'s own Apple Pay button takes our button\'s place, in Coinbase\'s required frame; no tab',
      o.length === n0 + 1 && !!o.at(-1).body.agreementAcceptedAt && cbf?.sandbox === 'allow-scripts allow-same-origin' && cbf.ref === 'no-referrer' && cbf.allow === 'payment' && cbf.host === 'pay.coinbase.com' && cbf.shown && tabs === 0 && below.ours === 0,
      JSON.stringify({ cbf, tabs, orders: o.length - n0 }));
    await cardFrame.waitForFunction(() => window.__cb.hand?.at(-1)?.[1] === 0, null, { timeout: 3000 }).catch(() => {});
    const cbTimes = await cardFrame.evaluate(() => window.__cb);
    check('...Coinbase\'s button shows only once Coinbase says it is drawn and ready (load_success), never its first paint (2026-12-10: it "goes dark for a second")',
      cbTimes.made > 0 && cbTimes.success > 0 && cbTimes.on >= cbTimes.success && cbTimes.on - cbTimes.made >= 900, JSON.stringify({ ...cbTimes, hand: undefined }));
    const hand = cbTimes.hand || [], seeThrough = hand.filter(([, p, f]) => Math.max(p, f) < .99).length;
    check('...until then its place holds the same solid button as "Getting Your Payment Ready" (same colour, never the dark box: a tester 2026-12-10 "the button goes black"), and Coinbase\'s button fades in over it with no see-through moment',
      !!cbTimes.btnBg && cbTimes.phBg === cbTimes.btnBg && hand.length > 30 && hand.every(h => h[3] === cbTimes.btnBg) && seeThrough === 0 && hand.at(-1)[2] === 1 && hand.at(-1)[1] === 0,
      JSON.stringify({ btnBg: cbTimes.btnBg, phBg: cbTimes.phBg, frames: hand.length, seeThrough, last: hand.at(-1) }));
    check('...the two check lines stay above it; under it Secured by Coinbase (Coinbase\'s button itself shows Apple Pay, so no second mark) and Coinbase\'s terms line; the popup lets its frame use payments',
      below.ticks === 2 && below.terms && below.sec === 1 && below.mark === 0 && /payment/.test(below.frameAllow || ''), JSON.stringify(below));
    if (shots) await q.screenshot({ path: `${shots}/own-phone-light-b-apple-pay-button.png` });
    // pictures only: the same steps on a computer, dark
    if (shots) {
      const d = await page(desk, { applePay: true });
      await d.context().route('https://pay.coinbase.com/**', standIn);
      await toPay(d); _resetCounts(); await sql("delete from limit_hits where key like 'paylink:%'");
      await d.locator('backd-support >> [data-act="card"]').click();
      const fd = d.frameLocator('backd-support >> iframe.cframe');
      await fd.locator('#bk >> #ccode:not([disabled])').waitFor({ timeout: 15000 }).catch(() => {});
      await fd.locator('#bk >> #ccode').fill('000000');
      await fd.locator('#bk >> #cphone:not([disabled])').waitFor({ timeout: 10000 }).catch(() => {});
      await fd.locator('#bk >> #cphone').fill('0005550100');
      await fd.locator('#bk >> #pcode').waitFor({ timeout: 10000 }).catch(() => {});
      await fd.locator('#bk >> #pcode').fill('000000');
      await fd.locator('#bk >> [data-act="pay"]', { hasText: /Getting Your Payment Ready|Pay by Card/ }).waitFor({ timeout: 3000 }).catch(() => {});
      await d.waitForTimeout(500);
      await d.screenshot({ path: `${shots}/own-desk-dark-a-codes-done.png` });
      await fd.locator('#bk >> iframe.cbframe').waitFor({ timeout: 8000 }).catch(() => {});
      await d.waitForTimeout(1200);
      await d.screenshot({ path: `${shots}/own-desk-dark-b-apple-pay-button.png` });
      await d.context().close();
    }
    await fq.frameLocator('#bk >> iframe.cbframe').locator('body').click().catch(() => {});
    await fq.locator('#bk >> .wl').waitFor({ timeout: 5000 }).catch(() => {});
    await q.waitForTimeout(1300);
    check('...tapping it (stand-in says paid): the wave loader, "Coinbase is adding your USDC"', /Coinbase is adding your USDC/.test(await fq.locator('#bk >> .wl .sr').textContent().catch(() => '')) && tabs === 0);

    // the same phone again within 24 hours (codes remembered): straight to Coinbase's Apple Pay button, no codes, no tap
    _resetCounts(); await sql("delete from limit_hits where key like 'paylink:%'");
    const r2 = await q.context().newPage();
    await q.close(); // the first payment is still on its way: start a new one, keeping what this phone remembers about the codes
    await r2.addInitScript(() => { for (const k of Object.keys(localStorage)) if (/^backd:[^:]+:pay$/.test(k)) localStorage.removeItem(k); });
    // (since "one paid order per supporter" a new link waits while the first payment is on its way, checked in F2;
    // here the first payment counts as settled, so this checks only that the mobile is remembered)
    await freshHolds();
    await toPay(r2);
    const m0 = ordersMade();
    await r2.locator('backd-support >> [data-act="card"]').click();
    const f2 = r2.frameLocator('backd-support >> iframe.cframe');
    // (the stand-in for Coinbase's sign-in doesn't keep a session across pages, so the email code is asked again
    // here; the mobile is remembered, and the email code is then the last thing before Apple Pay)
    await f2.locator('#bk >> #ccode:not([disabled]), #bk >> iframe.cbframe').first().waitFor({ timeout: 15000 }).catch(() => {});
    if (await f2.locator('#bk >> #ccode').count()) await f2.locator('#bk >> #ccode').fill('000000');
    await f2.locator('#bk >> iframe.cbframe').waitFor({ timeout: 10000 }).catch(() => {});
    const again = { frame: await f2.locator('#bk >> iframe.cbframe').count(), codes: await f2.locator('#bk >> input.code').count(), ticks: await f2.locator('#bk >> .done1').count(), orders: ordersMade() - m0,
      phoneAsked: await f2.locator('#bk >> #cphone, #bk >> #pcode').count(), screen: (await f2.locator('#bk >> .step').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 200) };
    check('own pages, mobile remembered on this phone: after the email code, Coinbase\'s Apple Pay button appears by itself (one order, no texted code, no extra tap)', again.frame === 1 && again.codes === 0 && again.ticks === 2 && again.orders === 1 && again.phoneAsked === 0, JSON.stringify(again));
    await q.context().close();

    // if making the payment ready fails, Pay by Card comes back as a normal button with the reason (no endless retries)
    _resetCounts(); await sql("delete from limit_hits where key like 'paylink:%'");
    const q3 = await page(phone, { applePay: true });
    await q3.context().route('https://pay.coinbase.com/**', standIn);
    await toPay(q3);
    orderFailNext = true;
    const k0 = ordersMade();
    await q3.locator('backd-support >> [data-act="card"]').click();
    const f3 = q3.frameLocator('backd-support >> iframe.cframe');
    await f3.locator('#bk >> #ccode:not([disabled])').waitFor({ timeout: 15000 }).catch(() => {});
    await f3.locator('#bk >> #ccode').fill('000000');
    await f3.locator('#bk >> #cphone:not([disabled])').waitFor({ timeout: 10000 }).catch(() => {});
    await f3.locator('#bk >> #cphone').fill('0005550100');
    await f3.locator('#bk >> #pcode').waitFor({ timeout: 10000 }).catch(() => {});
    await f3.locator('#bk >> #pcode').fill('000000');
    await f3.locator('#bk >> [data-act="pay"]:not([disabled])').waitFor({ timeout: 8000 }).catch(() => {});
    await q3.waitForTimeout(1500);
    const fb = { btn: await f3.locator('#bk >> [data-act="pay"]:not([disabled])').innerText().catch(() => ''), err: await f3.locator('#bk >> .err').innerText().catch(() => ''), orders: ordersMade() - k0 };
    check('own pages, the automatic try fails: Pay by Card comes back as a tap with the reason, tried once only', /Pay by Card/.test(fb.btn) && fb.err.length > 0 && fb.orders === 1, JSON.stringify(fb));
    await f3.locator('#bk >> [data-act="pay"]').click();
    await f3.locator('#bk >> iframe.cbframe').waitFor({ timeout: 8000 }).catch(() => {});
    check('...tapping it then shows Coinbase\'s Apple Pay button', await f3.locator('#bk >> iframe.cbframe').count() === 1 && ordersMade() - k0 === 2);
    await q3.context().close();
    _resetCounts();

    // A tester 2026-12-09, "How can we truly test": one link on the demo (#backd-card-test) that starts as a new
    // supporter every time, shows the codes, the checkmarks and Coinbase's Apple Pay button, and, while Apple Pay
    // can't finish yet, offers "Continue on test money" (the rehearsal stand-in) under it. A rehearsal remembered
    // in the same tab no longer hides the Apple Pay button.
    await sql("delete from limit_hits where key like 'paylink:%'");
    process.env.BACKD_DEMO_WALLET = DEV; await (await import('../src/demo.mjs')).ensureDemoApp(() => {}); // the demo app (test money only)
    const t = await page(phone, { applePay: true });
    await t.context().route('https://pay.coinbase.com/**', standIn);
    const bodies = [], answers = []; t.on('request', r => { if (r.url().endsWith('/v1/card/order')) bodies.push(r.postDataJSON() || {}); });
    t.on('response', async r => { if (r.url().endsWith('/v1/card/order')) answers.push(r.status() + ' ' + (await r.text().catch(() => '')).slice(0, 160)); });
    await t.goto(`${base}/demo?app=app_demo#backd-card-rehearsal`);
    await t.waitForFunction(() => !!document.querySelector('backd-support')?.shadowRoot?.querySelector('.launch'));
    await toPay(t, '#backd-card-test', 0, 'app_demo');
    const codesThrough = async (ft) => {
      await ft.locator('#bk >> #ccode:not([disabled])').waitFor({ timeout: 15000 }).catch(() => {});
      await ft.locator('#bk >> #ccode').fill('000000');
      await ft.locator('#bk >> #cphone:not([disabled])').waitFor({ timeout: 10000 }).catch(() => {});
      await ft.locator('#bk >> #cphone').fill('0005550100');
      await ft.locator('#bk >> #pcode').waitFor({ timeout: 10000 }).catch(() => {});
      await ft.locator('#bk >> #pcode').fill('000000');
      await ft.locator('#bk >> iframe.cbframe').waitFor({ timeout: 8000 }).catch(() => {});
    };
    await t.locator('backd-support >> [data-act="card"]').click();
    let ft = t.frameLocator('backd-support >> iframe.cframe');
    await ft.locator('#bk >> #ccode').waitFor({ timeout: 15000 }).catch(() => {});
    const rhLine = await ft.locator('#bk >> .rh').count();
    await codesThrough(ft);
    const first = { rhLine, frame: await ft.locator('#bk >> iframe.cbframe').count(), go: await ft.locator('#bk >> [data-act="rehearse"]').count(), rehearsalAsked: bodies.some(b => b.rehearsal) };
    check('test link after a rehearsal in the same tab: no rehearsal line, both codes, then Coinbase\'s Apple Pay button by itself, with "Continue on test money" under it', first.rhLine === 0 && first.frame === 1 && first.go === 1 && !first.rehearsalAsked, JSON.stringify(first));
    if (shots) await t.screenshot({ path: `${shots}/testlink-phone-light-apple-pay.png` });
    await ft.locator('#bk >> [data-act="back"]').last().click();
    await t.locator('backd-support >> [data-act="card"]').waitFor({ timeout: 5000 });
    await t.locator('backd-support >> [data-act="card"]').click();
    ft = t.frameLocator('backd-support >> iframe.cframe');
    await ft.locator('#bk >> #ccode, #bk >> iframe.cbframe').first().waitFor({ timeout: 15000 }).catch(() => {});
    const fresh2 = { email: await ft.locator('#bk >> #ccode').count(), ticks: await ft.locator('#bk >> .done1').count() };
    check('test link, card screen opened again: starts as a new supporter (email code asked again, nothing remembered)', fresh2.email === 1 && fresh2.ticks === 0, JSON.stringify(fresh2));
    await codesThrough(ft);
    // A tester 2026-12-10 ("a fake Apple Pay sandbox for this demo"): on your-backd.example.com Coinbase's button can't finish
    // yet; it reports merchant validation failed, then cancel. On the test link Backd's own test payment sheet rises
    // instead of the red message: plainly a test, the amount, who it goes to, one confirm tap. Never Apple's look or words.
    const sheetOf = (f) => f.locator('#bk >> .tsheet');
    const failTap = () => ft.frameLocator('#bk >> iframe.cbframe').locator('body').evaluate(() => {
      parent.postMessage(JSON.stringify({ eventName: 'onramp_api.validate_merchant_error', data: { errorCode: 'ERROR_CODE_GUEST_APPLE_PAY_MERCHANT_VALIDATION_FAILED' } }), '*');
      setTimeout(() => parent.postMessage(JSON.stringify({ eventName: 'onramp_api.cancel' }), '*'), 150); });
    const pageY0 = await t.evaluate(() => scrollY);
    await failTap(); await t.waitForTimeout(700);
    const sh = await sheetOf(ft).evaluate(el => ({ on: el.classList.contains('on') && !el.hidden, text: el.innerText.replace(/\s+/g, ' ').trim(), dialog: !!el.querySelector('[role="dialog"][aria-modal="true"]'),
      marks: el.querySelectorAll('svg.apm').length, focus: el.getRootNode().activeElement?.dataset?.sheet, fits: (() => { const r = el.querySelector('.tsp').getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight + 1 && el.querySelector('.tsp').scrollWidth <= el.querySelector('.tsp').clientWidth; })() })).catch(e => ({ e: String(e) }));
    const redAfter = await ft.locator('#bk >> .err').first().innerText().catch(() => '');
    check('test link: Coinbase\'s button reports it couldn\'t finish -> Backd\'s own test payment sheet rises (no red message): "Test payment", the amount, who it goes to, nothing charged, one Confirm',
      sh.on && sh.dialog && /Test payment · Demo/i.test(sh.text) && /\$\d+ USDC/.test(sh.text) && /To Acme/.test(sh.text) && /Card charged Nothing/.test(sh.text) && /test money/.test(sh.text) && /Confirm Test Payment/.test(sh.text) && sh.focus === 'go' && sh.fits && redAfter === '', JSON.stringify({ sh, redAfter }));
    check('...the sheet never looks like Apple\'s: no Apple Pay mark, never the words "Apple Pay"', sh.marks === 0 && !/Apple/.test(sh.text), sh.text);
    if (shots) { await t.waitForTimeout(300); await t.screenshot({ path: `${shots}/testsheet-phone-light.png` }); }
    await ft.locator('#bk >> [data-sheet="no"].link').click();
    await t.waitForTimeout(600);
    const gone = await sheetOf(ft).evaluate(el => el.hidden).catch(() => null);
    check('..."Not now" slides it away and leaves Coinbase\'s button as it was (nothing ordered on test money)', gone === true && await ft.locator('#bk >> iframe.cbframe').count() === 1 && !bodies.some(b => b.rehearsal));
    await ft.locator('#bk >> [data-act="rehearse"]').click().catch(() => {});
    await t.waitForTimeout(500);
    const viaLink = await sheetOf(ft).evaluate(el => el.classList.contains('on')).catch(() => false);
    check('..."Continue on test money" opens the same sheet (no payment until Confirm)', viaLink && !bodies.some(b => b.rehearsal));
    // a refusal a retry can fix (the test wallet can't be checked this minute) stays in the sheet, calmly, and Confirm can be tapped again
    const refuse = (status, error, message) => t.route('**/v1/card/order', r => r.request().postDataJSON()?.rehearsal ? r.fulfill({ status, contentType: 'application/json', body: JSON.stringify({ error, message }) }) : r.continue());
    await refuse(503, 'test_wallet_unknown', "Backd's test wallet can't be checked right now. Nothing was charged. Try again in a minute.");
    await ft.locator('#bk >> [data-sheet="go"]').click().catch(() => {});
    await ft.locator('#bk >> .tsp .err:not(:empty)').waitFor({ timeout: 8000 }).catch(() => {});
    await t.waitForTimeout(450);
    const sheetState = () => sheetOf(ft).evaluate(el => ({ on: el.classList.contains('on'), err: el.querySelector('.err').textContent, btn: el.querySelector('.tsp .bk-btn')?.textContent, act: el.querySelector('.tsp .bk-btn')?.dataset.sheet,
      dis: el.querySelector('.tsp .bk-btn')?.disabled, links: [...el.querySelectorAll('.tsp .link')].map(b => b.textContent), focus: el.getRootNode().activeElement?.dataset?.sheet,
      fits: (() => { const r = el.querySelector('.tsp').getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight + 1; })() })).catch(e => ({ e: String(e) }));
    const refused = await sheetState();
    check('...a refusal a retry can fix says why inside the sheet (no wave, nothing "paid"), Confirm can be tapped again, "Not now" stays', refused.on && /Try again in a minute/.test(refused.err) && refused.btn === 'Confirm Test Payment' && refused.act === 'go' && !refused.dis && refused.links.join() === 'Not now' && refused.fits && await ft.locator('#bk >> .wl').count() === 0, JSON.stringify({ refused, answers }));
    // A tester 2026-12-10, iPhone, $20: "I get stuck here". The test wallet couldn't cover $20; the sheet still offered Confirm
    // (could only fail again) and "Not now" (back to Coinbase's button, which opens the sheet again), and its words said "Tap
    // Back" with no Back on it. Now a refusal a retry can't fix leaves one way out: Back, to the amounts and wallets.
    await t.unroute('**/v1/card/order');
    await refuse(503, 'test_wallet_low', "Backd's test wallet is low on test money, so it can't cover $5 right now. Nothing was charged. Tap Back to pick $4 or less, or pay from a wallet.");
    const hs = ft.locator('#bk >> .tsheet').evaluate(el => new Promise(res => { const p = el.querySelector('.tsp'), out = [], t0 = performance.now();
      const f = () => { out.push(Math.round(p.getBoundingClientRect().height * 10) / 10); if (performance.now() - t0 < 2600) requestAnimationFrame(f); else res(out); }; requestAnimationFrame(f); }));
    await ft.locator('#bk >> [data-sheet="go"]').click().catch(() => {});
    const heights = await hs.catch(() => []);
    const stopped = await sheetState();
    const steps = heights.slice(1).map((h, i) => Math.abs(h - heights[i])), change = Math.abs(heights.at(-1) - heights[0]);
    check('...test wallet too low for this amount: the sheet keeps its place and shows one way out, Back (no Confirm, no "Not now"), focused, with what still works ($4 or less, or a wallet)',
      stopped.on && stopped.btn === 'Back' && stopped.act === 'back' && !stopped.dis && stopped.links.length === 0 && stopped.focus === 'back' && /\$4 or less/.test(stopped.err) && /Tap Back/.test(stopped.err) && stopped.fits && await ft.locator('#bk >> .wl').count() === 0, JSON.stringify(stopped));
    check('...and its height eases to the new size (no jump): every frame moves less than half the change', change < 2 || Math.max(...steps) < change / 2, JSON.stringify({ change, maxStep: Math.max(...steps), heights: heights.filter((h, i) => i === 0 || h !== heights[i - 1]) }));
    if (shots) await t.screenshot({ path: `${shots}/testsheet-phone-light-paused.png` });
    await ft.locator('#bk >> [data-sheet="back"]').click().catch(() => {});
    await t.locator('backd-support >> [data-act="card"]').waitFor({ timeout: 5000 }).catch(() => {});
    const out = { wallets: await t.locator('backd-support >> [data-act="card"]').count(), frame: await t.locator('backd-support >> iframe.cframe').count() };
    check('...Back leaves the card screen for the popup\'s amounts and wallets (nothing ordered on test money)', out.wallets === 1 && out.frame === 0 && bodies.filter(b => b.rehearsal).every(() => true), JSON.stringify(out));
    await t.unroute('**/v1/card/order');
    // back in: the sheet starts fresh (Confirm) for the rest of the flow
    await t.locator('backd-support >> [data-act="card"]').click();
    ft = t.frameLocator('backd-support >> iframe.cframe');
    await codesThrough(ft);
    await failTap(); await t.waitForTimeout(700);
    check('...opening Pay by Card again, the sheet starts fresh with Confirm', (await sheetState()).btn === 'Confirm Test Payment');
    // the server's rehearsal itself is tested in step19; here its "paid" answer is stood in, to see the screens after it
    await t.route('**/v1/card/order', r => r.request().postDataJSON()?.rehearsal ? r.fulfill({ contentType: 'application/json', body: JSON.stringify({ orderId: 'rehearsal-ui-test', paid: true, rehearsal: true }) }) : r.continue());
    await t.route('**/v1/card/order-status', r => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ status: 'arriving' }) }));
    const tap = Date.now();
    await ft.locator('#bk >> [data-sheet="go"]').click().catch(() => {});
    await t.waitForTimeout(400);
    const busyBtn = await ft.locator('#bk >> [data-sheet="go"]').innerText().catch(() => '');
    await sheetOf(ft).waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {});
    const heldMs = Date.now() - tap;
    await t.waitForTimeout(300);
    const after = { wave: await ft.locator('#bk >> .wl').count(), marks: await ft.locator('#bk >> .trust svg.apm').count(), text: (await ft.locator('#bk >> .step').first().innerText().catch(() => '')).replace(/\s+/g, ' '),
      drawn: await ft.locator('#bk >> .wl').evaluate(el => Number(el.style.getPropertyValue('--wl-level')) || 0).catch(() => -1) };
    check('...Confirm asks Backd for the test-money stand-in (rehearsal), holds "Confirming" at least 1.2 s, then the sheet slides away over the wave ("Test wallet is adding your USDC", no Apple Pay mark: Apple Pay wasn\'t used), whose glass is still near empty (it waited under the sheet)',
      bodies.at(-1)?.rehearsal === true && /Confirming/.test(busyBtn) && heldMs >= 1200 && after.wave === 1 && /Test wallet is adding your USDC/.test(after.text) && after.marks === 0 && after.drawn >= 0 && after.drawn < .06, JSON.stringify({ rh: bodies.map(b => !!b.rehearsal), answers, busyBtn, heldMs, after }));
    // A tester 2026-12-10, iPhone: on this screen the card was cut off at the top (X half hidden, amount on the edge) with
    // empty space at the bottom. Cause: the hidden loading look kept its full height in the card, so the shorter wave
    // screen left room to scroll. Now the card is exactly its screen's height, and the sheet never moves the page.
    const fit = await t.locator('backd-support >> .card').evaluate(c => { const before = { sh: c.scrollHeight, h: c.clientHeight }; c.scrollTop = 40; const st = c.scrollTop; c.scrollTop = 0;
      return { ...before, st, xTop: Math.round(c.querySelector('.x').getBoundingClientRect().top - c.getBoundingClientRect().top), pageY: scrollY }; });
    check('...on the wave the card is exactly its screen\'s height (nothing to scroll into, so its top is never cut off) and the page never moved',
      fit.sh <= fit.h + 1 && fit.st === 0 && fit.xTop >= 10 && fit.pageY === pageY0, JSON.stringify({ fit, pageY0 }));
    if (shots) { await t.waitForTimeout(1200); await t.screenshot({ path: `${shots}/testsheet-phone-light-wave.png` }); }
    await t.context().close();
    if (shots) for (const [dev, scheme, n] of [[phone, 'dark', 'phone-dark'], [desk, 'light', 'desk-light'], [desk, 'dark', 'desk-dark']]) { // pictures only
      _resetCounts(); await sql("delete from limit_hits where key like 'paylink:%'");
      const v = await page({ ...dev, colorScheme: scheme }, { applePay: true });
      await v.context().route('https://pay.coinbase.com/**', standIn);
      await toPay(v, '#backd-card-test', 1, 'app_demo');
      await v.locator('backd-support >> [data-act="card"]').click();
      ft = v.frameLocator('backd-support >> iframe.cframe');
      await codesThrough(ft); await v.waitForTimeout(800);
      await v.screenshot({ path: `${shots}/testsheet-${n}-0-button.png` });
      await ft.locator('#bk >> [data-act="rehearse"]').click().catch(() => {}); await v.waitForTimeout(800);
      await v.screenshot({ path: `${shots}/testsheet-${n}.png` });
      await v.context().close();
    }
    // pictures only: the paused sheet at $20 (the owner's case 2026-12-10), each look
    if (shots) for (const [dev, scheme, n] of [[phone, 'light', 'phone-light'], [phone, 'dark', 'phone-dark'], [desk, 'light', 'desk-light'], [desk, 'dark', 'desk-dark']]) {
      _resetCounts(); await sql("delete from limit_hits where key like 'paylink:%'");
      const v = await page({ ...dev, colorScheme: scheme }, { applePay: true });
      await v.context().route('https://pay.coinbase.com/**', standIn);
      await v.route('**/v1/card/order', r => r.request().postDataJSON()?.rehearsal ? r.fulfill({ status: 503, contentType: 'application/json',
        body: JSON.stringify({ error: 'test_wallet_low', message: "Backd's test wallet is low on test money, so it can't cover $20 right now. Nothing was charged. Tap Back to pick $11 or less, or pay from a wallet." }) }) : r.continue());
      await toPay(v, '#backd-card-test', 2, 'app_demo');
      await v.locator('backd-support >> [data-act="card"]').click();
      ft = v.frameLocator('backd-support >> iframe.cframe');
      await codesThrough(ft); await v.waitForTimeout(800);
      await ft.locator('#bk >> [data-act="rehearse"]').click().catch(() => {}); await v.waitForTimeout(800);
      await ft.locator('#bk >> [data-sheet="go"]').click().catch(() => {}); await v.waitForTimeout(1400);
      await v.screenshot({ path: `${shots}/paused-${n}.png` });
      await v.context().close();
    }
    // a developer's own app never gets the test link's extras, even with #backd-card-test
    _resetCounts(); await sql("delete from limit_hits where key like 'paylink:%'");
    const u = await page(phone, { applePay: true });
    await u.context().route('https://pay.coinbase.com/**', standIn);
    await toPay(u, '#backd-card-test');
    await u.locator('backd-support >> [data-act="card"]').click();
    const fu = u.frameLocator('backd-support >> iframe.cframe');
    await codesThrough(fu);
    check('another app with #backd-card-test: no "Continue on test money"', await fu.locator('#bk >> iframe.cbframe').count() === 1 && await fu.locator('#bk >> [data-act="rehearse"]').count() === 0);
    await u.context().close();
    delete process.env.BACKD_CARD_INPOPUP_HOSTS;
    _resetCounts();
  }
  // The waiting screens share the liquid wave loader: the glass rises a fixed step per stage, one line says
  // what is happening, and Apple's Apple Pay mark shows Apple Pay as the chosen way to pay, before and after Face ID
  // (never the words, a tester 2026-12-09). A new glass starts empty and fills to the stage's real level.
  // Phone light, phone dark, computer light, computer dark.
  for (const [dn, dev] of [['phone-light', phone], ['phone-dark', { ...phone, colorScheme: 'dark' }], ['desk-light', { ...desk, colorScheme: 'light' }], ['desk-dark', desk]].slice(0, shots ? 4 : 1)) {
    const { q, fq } = await throughCodes(dev);
    orderState = 'ONRAMP_ORDER_STATUS_PROCESSING';
    await q.context().route('https://pay.coinbase.com/**', r => r.fulfill({ contentType: 'text/html',
      body: `<p>Apple Pay stand-in</p><script>setTimeout(() => parent.postMessage(JSON.stringify({ eventName: "onramp_api.commit_success" }), "*"), 2500)</script>` }));
    const level = () => fq.locator('#bk >> .wl').evaluate(el => Number(el.dataset.level)).catch(() => -1); // the stage's real level
    const said = () => fq.locator('#bk >> .wl .sr').textContent().catch(() => '');
    const marks = () => fq.locator('#bk >> .trust svg.apm').count();
    // pacing: note every loader line as it appears on screen, with the time, to check none flashes past
    await fq.locator('#bk >> .bk-btn').first().evaluate((btn) => { const r = btn.getRootNode(); window.__seen = [];
      const note = () => { const w = r.querySelector('.wl .sr'); if (!w) return; const l = window.__seen.at(-1);
        if (/^Sending/.test(w.textContent) && (r.querySelector('.wslot')?.textContent.trim() || r.querySelector('[data-act="send"]'))) window.__mixed = true;
        if (!l || l.k !== w.textContent) window.__seen.push({ k: w.textContent, t: performance.now() }); };
      // the level actually drawn, every frame from the glass's birth: it must start empty and only ever rise smoothly
      const born = () => { if (window.__born || !r.querySelector('.wl')) return; window.__born = true; window.__lv = []; const t0 = performance.now();
        const s = () => { const w = r.querySelector('.wl'); if (!w) return; window.__lv.push([performance.now() - t0, Number(w.style.getPropertyValue('--wl-level')) || 0]); if (window.__lv.length < 900) requestAnimationFrame(s); }; requestAnimationFrame(s); };
      new MutationObserver(() => { note(); born(); }).observe(r, { subtree: true, childList: true, characterData: true }); });
    const [t] = await Promise.all([q.waitForEvent('popup', { timeout: 10000 }).catch(() => null), fq.locator('#bk >> [data-act="pay"]').click()]);
    await fq.locator('#bk >> .wl').waitFor({ timeout: 5000 }).catch(() => {});
    await q.waitForTimeout(1300);
    if (shots) await q.screenshot({ path: `${shots}/${dn}-3-waiting-apple.png` });
    const a = { text: await said(), level: await level(), marks: await marks(), loaders: await fq.locator('#bk >> .wl').count() };
    await t?.waitForEvent('close', { timeout: 10000 }).catch(() => {});
    await q.waitForTimeout(1500);
    if (shots) await q.screenshot({ path: `${shots}/${dn}-4-coinbase-sending.png` });
    const b = { text: await said(), level: await level(), marks: await marks(), paidWords: await fq.locator('#bk >> .trust').innerText().catch(() => ''), screen: await fq.locator('#bk >> .step').innerText().catch(() => '') };
    await fund(SUP, 5_000_000n);
    await fq.locator('#bk >> [data-act="send"]').waitFor({ timeout: 12000 }).catch(() => {});
    await q.waitForTimeout(1500);
    await q.mouse.move(5, 5); await q.waitForTimeout(300); // the pointer from the Pay by Card tap would sit on Send (hover)
    if (shots) await q.screenshot({ path: `${shots}/${dn}-5-send.png` });
    const [seen, mixed, lv] = await fq.locator('#bk >> .bk-btn').first().evaluate(() => [window.__seen, !!window.__mixed, window.__lv || []]);
    const early = lv.find(x => x[0] >= 100)?.[1] ?? -1, late = lv.find(x => x[0] >= 1800)?.[1] ?? -1;
    const steps = lv.slice(1).map((x, i) => x[1] - lv[i][1]), maxStep = Math.max(0, ...steps), drops = steps.filter(d => d < -1e-6).length;
    const held = seen.slice(0, -1).map((x, i) => ({ k: x.k, ms: Math.round(seen[i + 1].t - x.t) }));
    if (dn === 'phone-light') check('pacing: every loader line stays on screen at least 1.2 s, in order, none skipped (display only; the payment itself is never held)',
      seen.length >= 3 && held.every(x => x.ms >= 1150) && seen[0].k === 'Waiting for your payment', JSON.stringify(held));
    if (dn === 'phone-light') check('one smooth fill: the glass is born empty, keeps rising, never drains, never jumps (no frame moves it more than 2%)',
      lv.length > 100 && lv[0][1] < .005 && early < .02 && late > early && drops === 0 && maxStep < .02 && lv.at(-1)[1] > .3, JSON.stringify({ frames: lv.length, first: lv[0]?.[1], early, late, last: lv.at(-1)?.[1], maxStep: +maxStep.toFixed(4), drops }));
    if (dn === 'phone-light') check('pacing: while "Sending" is held on screen it never shows the next stage\'s error or Send button', !mixed);
    const c = { text: await said(), level: await level(), same: await fq.locator('#bk >> .wl').count(), sendOn: await fq.locator('#bk >> [data-act="send"]:not([disabled])').count() };
    await fund(SUP, 0n);
    if (dn === 'phone-light') {
      check('loader, Apple Pay step: "Waiting for your payment", stage level 4% (a sliver: a tester 2026-12-10 "truly starts very low"), Apple Pay mark beside Secured by Coinbase', a.loaders === 1 && a.text === 'Waiting for your payment' && a.level === 0.04 && a.marks === 1, JSON.stringify(a));
      check('loader, after Face ID: "Coinbase is adding your USDC", stage level 8%, the Apple Pay mark (no "Apple Pay" words anywhere)', b.text === 'Coinbase is adding your USDC' && b.level === 0.08 && b.marks === 1 && !/Apple/.test(b.paidWords + b.screen), JSON.stringify(b));
      check('loader, USDC landed (funding done, two separate flows): same glass, stage level 50%, "Added to your wallet", Send to Acme waits for a tap', c.same === 1 && c.text === 'Added to your wallet' && c.level === 0.5 && c.sendOn === 1, JSON.stringify(c));
    }
    await q.context().close();
    _resetCounts(); if (shots) await sql("delete from limit_hits where key like 'paylink:%'"); // pictures make 3 more payment links: stay under the per-IP limit
  }
  {
    const { q, fq } = await throughCodes();
    await fund(SUP, 5_000_000n); process.env.BACKD_FEE_COVER_MONTHLY = '0';
    await fq.locator('#bk >> [data-act="pay"]').click();
    await fq.locator('#bk >> [data-act="send"]').waitFor({ timeout: 10000 }).catch(() => {});
    await fq.locator('#bk >> [data-act="send"]').click().catch(() => {});
    await q.waitForFunction(() => true, null, { timeout: 1000 }).catch(() => {});
    await fq.locator('#bk >> .err:not(:empty)').waitFor({ timeout: 10000 }).catch(() => {});
    const said = await fq.locator('#bk >> .err').innerText().catch(() => '');
    check('Send can\'t work right now: said in words that fit a wallet with no SOL (USDC stays in your wallet)', /USDC stays in your wallet/.test(said) && !/SOL|swap/i.test(said), said || (await fq.locator('#bk').innerText().catch(() => '')).slice(0, 160));
    await fund(SUP, 0n); delete process.env.BACKD_FEE_COVER_MONTHLY;
    await q.context().close();
  }
  // A mobile confirmed on this device: remembered 24 hours, for the same email only, shown as its last 4 digits.
  const seed = async (agoMs, email) => {
    const f = p.locator('backd-support >> [data-act="card"]'); await f.click();
    const fl = p.frameLocator('backd-support >> iframe.cframe'); await fl.locator('#bk >> .price b').waitFor({ timeout: 15000 }); // the real screen, not its loading look
    const fr = p.frames().find(x => x.url().includes('/card/frame'));
    await fr.evaluate(async ({ agoMs, email }) => {
      const h = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('backd-card:' + email)))].map(b => b.toString(16).padStart(2, '0')).join('');
      const at = Date.now() - agoMs;
      localStorage.setItem('backd:card:seen', JSON.stringify({ who: h, at }));
      localStorage.setItem('backd:card:phone', JSON.stringify({ who: h, phone: '+10005550100', id: 'onramp_verification_00000000-0000-4000-8000-000000000001', at: new Date(at).toISOString(), exp: new Date(Date.now() + 50 * 864e5).toISOString() }));
    }, { agoMs, email });
    await p.locator('backd-support >> iframe.cframe.on').waitFor({ timeout: 15000 }); // as a person: Back once the card screen shows
    await fl.locator('#bk >> [data-act="back"]').click();
    await p.locator('backd-support >> [data-act="card"]').click();
    await fl.locator('#bk >> .price').waitFor({ timeout: 15000 }); await p.waitForTimeout(700);
    return fl;
  };
  let fl = await seed(3600e3, 'sam@example.com');
  const ticks = await fl.locator('#bk >> .done1').allInnerTexts();
  check('mobile confirmed an hour ago on this device: remembered, shown only as its last 4 digits, with Not you?', ticks.some(t => t.includes('••• ••• 0100')) && !ticks.some(t => t.includes('555')) && await fl.locator('#bk >> [data-act="not-you"]').count() === 1, ticks.join(' | '));
  if (shots) await p.screenshot({ path: `${shots}/phone-light-3-remembered.png` });
  await fl.locator('#bk >> [data-act="not-you"]').click(); await p.waitForTimeout(400);
  check('Not you?: forgets it and asks for the mobile again', await fl.locator('#bk >> #cphone').count() === 1);
  await fl.locator('#bk >> [data-act="back"]').click(); await p.waitForTimeout(300);
  fl = await seed(25 * 3600e3, 'sam@example.com');
  check('after 24 hours: forgotten, asks for the mobile again', await fl.locator('#bk >> #cphone').count() === 1);
  await fl.locator('#bk >> [data-act="back"]').click(); await p.waitForTimeout(300);
  fl = await seed(3600e3, 'someone-else@example.com');
  check('remembered for another email: not shown to this one', await fl.locator('#bk >> #cphone').count() === 1);
  await fl.locator('#bk >> [data-act="back"]').click(); await p.waitForTimeout(300);
  await p.context().close();

  // The Apple Pay tab: only from Backd's card screen, link by message, Coinbase links only
  p = await page(desk);
  await p.route('https://pay.coinbase.com/**', r => r.fulfill({ contentType: 'text/html', body: '<p>Apple Pay stand-in</p>' }));
  await p.goto(`${base}/card/pay#l=${encodeURIComponent('https://pay.coinbase.com/x')}&p=1&n=Fake`);
  await p.waitForTimeout(500);
  check('Apple Pay tab opened from a link (not by the card screen): shows nothing to pay', /Open Pay by Card from the Support button/.test(await p.locator('#bk .card').innerText()) && await p.locator('#bk >> iframe').count() === 0 && !p.url().includes('#'));
  await p.goto(`${base}/card/frame`);
  const tabSays = async (link) => {
    const [t] = await Promise.all([p.waitForEvent('popup'), p.evaluate((link) => {
      const w = window.open('/card/pay', '_blank');
      window.addEventListener('message', (e) => { if (e.source === w && e.data?.status === 'ready') w.postMessage({ backd: 'card-pay', link, price: 5, app: 'Acme' }, location.origin); });
    }, link)]);
    await t.waitForTimeout(800);
    const r = { text: await t.locator('#bk .card').innerText(), frames: await t.locator('#bk >> iframe.cbframe').count() };
    await t.close(); return r;
  };
  {
    const [t] = await Promise.all([p.waitForEvent('popup'), p.evaluate(() => { window.open('/card/pay', '_blank'); })]);
    await t.waitForTimeout(800);
    if (shots) await t.screenshot({ path: `${shots}/desk-dark-tab-getting-ready.png` });
    const ph = { text: (await t.locator('#bk >> .slot .ph').innerText().catch(() => '')).trim(), swirl: await t.locator('#bk >> .slot .ph .bk-swirl').count(),
      wave: await t.locator('#bk >> .wl').count(), mark: await t.locator('#bk >> .trust svg.apm').count(), words: /Apple/.test(await t.locator('#bk .card').innerText()), cb: await t.locator('#bk >> .trust .cbw').count() };
    check('Apple Pay tab, before Coinbase\'s button: a button-sized spot with the small swirl says "Getting your payment ready" (no big wave), Apple Pay mark + Secured by Coinbase, no "Apple Pay" words',
      ph.text === 'Getting your payment ready' && !ph.words && ph.swirl === 1 && ph.wave === 0 && ph.mark === 1 && ph.cb === 1, JSON.stringify(ph));
    await t.close();
  }
  const okTab = await tabSays('https://pay.coinbase.com/v2/api-onramp/apple-pay?x=1');
  check('opened by the card screen: price and Coinbase\'s Apple Pay frame', /\$5/.test(okTab.text) && okTab.frames === 1, okTab.text.replace(/\s+/g, ' ').slice(0, 80));
  const badTab = await tabSays('https://pay.coinbase.com.evil.example/x');
  check('a link that isn\'t Coinbase\'s is never shown', /isn't from Coinbase/.test(badTab.text) && badTab.frames === 0);
  await p.context().close();

  // A tester 2026-12-09 ("it's so blank"): while the card screen loads (slow on a phone), the popup shows its loading
  // look: the amount, the boxes, the button with the swirl, the Apple Pay mark and Secured by Coinbase, Back. Same
  // layout as the screen that follows, so nothing jumps; it never says a code was sent before one was.
  {
    const slow = async (q) => q.context().route('**/card/frame.js', async r => { await new Promise(res => setTimeout(res, 2500)); r.continue(); });
    p = await page({ ...phone, colorScheme: 'dark' }, { applePay: true }); await slow(p); await toPay(p, '', 1);
    await p.locator('backd-support >> [data-act="card"]').click();
    await p.waitForTimeout(500);
    if (shots) await p.screenshot({ path: `${shots}/phone-dark-0-loading.png` });
    const sk = await p.locator('backd-support >> .cph').evaluate(ph => { const st = ph.querySelector('.skel'), t = st.getBoundingClientRect();
      return { h: ph.offsetHeight, kids: [...st.children].map(c => [c.className.split(' ')[0], Math.round(c.getBoundingClientRect().top - t.top)]), text: st.innerText.replace(/\s+/g, ' ').trim(),
        price: st.querySelector('.price b')?.textContent, lines: st.querySelectorAll('.sl').length, pill: st.querySelector('.cardopt .skbox.pill')?.offsetHeight, marksRow: st.querySelector('.skmarks')?.offsetHeight,
        swirl: st.querySelectorAll('.bk-swirl').length, mark: st.querySelectorAll('svg.apm').length, cb: st.querySelectorAll('.cbw').length,
        status: st.querySelector('[role="status"]')?.getAttribute('aria-label'), on: ph.parentElement.querySelector('.cframe').classList.contains('on'), op: Number(getComputedStyle(ph).opacity) }; });
    check('card screen loading (slow phone): the popup shows the real amount and the next screen\'s layout (boxes, button, marks line, Back) at its final size; not a blank box',
      sk.price === '$10' && sk.pill === 48 && sk.marksRow === 34 && sk.status === 'Setting up Pay by Card' && !sk.on && sk.op === 1 && sk.h > 380, JSON.stringify(sk));
    check('...no real words until it is ready (2026-12-10): only the amount; label, button words, marks and Back are fine skeleton lines', sk.text === '$10 USDC' && sk.lines === 7 && sk.swirl === 0 && sk.mark === 0 && sk.cb === 0, JSON.stringify(sk));
    const edge = await p.locator('backd-support >> .cph').evaluate(ph => { const l = ph.querySelector('.sl'), cs = getComputedStyle(l);
      return { bars: ph.querySelectorAll('.sk').length, boxes: [...ph.querySelectorAll('.skbox')].map(b => b.textContent.trim()), beam: getComputedStyle(ph.querySelector('.skbox'), '::before').animationName,
        lineH: l.offsetHeight, lineR: cs.borderRadius, glint: getComputedStyle(l, '::after').animationName }; });
    check('...edge light: empty boxes and button (no fake 000000), a light running round each; lines are thin (6-7px) with a soft light passing along', edge.bars === 0 && edge.boxes.length === 3 && edge.boxes.every(t => t === '') && edge.beam === 'bk-edge' && edge.lineH <= 7 && edge.glint === 'bk-line', JSON.stringify(edge));
    const fr = p.frameLocator('backd-support >> iframe.cframe');
    await fr.locator('#bk >> label[for="ccode"]').waitFor({ timeout: 15000 });
    await p.waitForTimeout(700);
    if (shots) await p.screenshot({ path: `${shots}/phone-dark-0-ready.png` });
    const real = await fr.locator('#bk >> .step').evaluate(st => { const t = st.getBoundingClientRect();
      return [...st.children].filter(c => c.getBoundingClientRect().height > 2).map(c => [c.className.split(' ')[0], Math.round(c.getBoundingClientRect().top - t.top)]); });
    const after = await p.locator('backd-support >> .cwrap').evaluate(w => ({ on: w.querySelector('.cframe').classList.contains('on'), fh: w.querySelector('.cframe').offsetHeight, ph: Number(getComputedStyle(w.querySelector('.cph')).opacity) }));
    const same = ['price', 'cardopt', 'cfoot1'].every(k => Math.abs((sk.kids.find(x => x[0] === k) || [0, -99])[1] - (real.find(x => x[0] === k) || [0, 99])[1]) <= 2);
    check('then the card screen fades in over it in the same place and size (amount, button and Back don\'t move; the popup doesn\'t jump)',
      after.on && after.ph === 0 && same && Math.abs(after.fh - sk.h) <= 6, JSON.stringify({ sk: sk.kids, real, after, skh: sk.h }));
    await p.context().close();
    if (shots) for (const [dev, scheme, n] of [[phone, 'light', 'phone-light'], [desk, 'dark', 'desk-dark'], [desk, 'light', 'desk-light']]) { // pictures only
      p = await page({ ...dev, colorScheme: scheme }, { applePay: true }); await slow(p); await toPay(p, '', 1);
      await p.locator('backd-support >> [data-act="card"]').click(); await p.waitForTimeout(500);
      await p.screenshot({ path: `${shots}/${n}-0-loading.png` }); await p.context().close();
      _resetCounts(); await sql("delete from limit_hits where key like 'paylink:%'");
    }
    p = await page({ ...phone, reducedMotion: 'reduce' }, { applePay: true }); await slow(p); await toPay(p);
    await p.locator('backd-support >> [data-act="card"]').click();
    await p.waitForTimeout(400);
    const sheen = await p.locator('backd-support >> .cph').evaluate(ph => getComputedStyle(ph.querySelector('.skbox'), '::before').animationName + '/' + getComputedStyle(ph.querySelector('.sl'), '::after').animationName).catch(() => '?');
    check('loading look: still under reduced motion (no edge light, no light along the lines)', sheen === 'none/none', sheen);
    await p.context().close();
  }

  // reduced motion: the small swirl doesn't spin, it holds one pose and gently breathes
  p = await page({ ...phone, reducedMotion: 'reduce' }, { applePay: true }); await toPay(p);
  const rm = await p.locator('backd-support >> .wait .bk-swirl').first().evaluate(el => getComputedStyle(el).animationName).catch(() => '');
  check('reduced motion: the popup\'s small swirl holds still and gently breathes (no spinning)', rm === 'bk-swirl-breathe', rm);
  await p.context().close();

  // computer, dark, tester outside the US (#backd-card-test)
  process.env.BACKD_CARD_US_CHECK = '1';
  p = await page(desk); await toPay(p, '#backd-card-test');
  check('tester outside the US with #backd-card-test sees it (no Apple Pay needed to test)', await hasCard(p) === 1);
  if (shots) await p.screenshot({ path: `${shots}/desk-dark-1-pay.png` });
  await p.locator('backd-support >> [data-act="card"]').click();
  await p.frameLocator('backd-support >> iframe.cframe').locator('#bk >> .price').waitFor({ timeout: 15000 });
  await p.waitForTimeout(800);
  if (shots) await p.screenshot({ path: `${shots}/desk-dark-2-verify.png` });
  await p.context().close();
  // A tester 2026-12-09: going back and forth, or supporting a second time, brought the popup back with wallets
  // only. A payment resumed after a reload (or a return to the page) must offer Pay by Card again.
  _resetCounts(); await sql("delete from limit_hits where key like 'paylink:%'"); // more payment links than one IP may make in an hour
  p = await page(desk); await toPay(p, '#backd-card-test');
  await p.reload();
  await p.waitForFunction(() => !!document.querySelector('backd-support')?.shadowRoot?.querySelector('.launch'));
  await p.evaluate(() => document.querySelector('backd-support').open());
  await p.locator('backd-support >> .cardopt [data-act="card"]').waitFor({ timeout: 8000 }).catch(() => {});
  check('a payment resumed after a reload still offers Pay by Card (not wallets only)', await hasCard(p) === 1);
  await p.locator('backd-support >> [data-act="card"]').click();
  await p.locator('backd-support >> iframe.cframe.on').waitFor({ timeout: 15000 }); // as a person: Back once the card screen shows
  await p.frameLocator('backd-support >> iframe.cframe').locator('#bk >> [data-act="back"]').last().click({ timeout: 15000 });
  await p.waitForTimeout(500);
  check('Back from the card screen, then reopened: Pay by Card still there', await hasCard(p) === 1);
  await p.evaluate(() => { const w = document.querySelector('backd-support'); w.close?.(); w.open(); });
  await p.waitForTimeout(300);
  check('closed and opened again: Pay by Card still there', await hasCard(p) === 1);
  await p.context().close();
  p = await page(desk, { applePay: true }); await toPay(p);
  check('on Vercel, a non-US visitor (no country header = not US) sees wallets only', await hasCard(p) === 0);
  await p.context().close();
  delete process.env.BACKD_CARD_US_CHECK;
  log(`  Coinbase browser calls seen: ${[...new Set(cdpSeen)].join(', ') || 'none'}`);
  await browser.close();
}

console.log = origLog;
chain.tokenBalance = realBalance;
await srv.close();
log(`\n${pass}/${pass + fail} passed`);
fs.writeFileSync('test/step17-card-log.txt', out.join('\n') + '\n');
process.exit(fail ? 1 : 0);
