// Step 18: Pay by Card, never stuck (src/cardunsent.mjs, the card screen's separate Send tap, waiting screen and
// Take My Wallet With Me, the popup's "Leave now?" ask, your-backd.example.com/wallet). Offline, with the same stand-ins
// as step 17 (Coinbase's API, the chain's USDC balances, the devnet test wallet).
//   A. Switch off (until the owner approves the privacy line): no record, no reminder; the card screen still
//      offers what the wallet holds
//   B. Records on: made only for a Coinbase-signed-in email's order; "paid" only when Coinbase says COMPLETED;
//      dropped when sent, when the wallet is emptied, when Coinbase never finishes, after 30 days; privacy tools
//   C. One reminder: not before 30 minutes, only for a COMPLETED unsent order still in the wallet, once;
//      nothing in it but the amount, the app and your-backd.example.com/wallet
//   D. Waiting / resume / kept routes: only the wallet's own Coinbase sign-in; Send goes to the app the card
//      payment was for, for the amount paid
//   E. Pages: your-backd.example.com/wallet (never framed, Coinbase's export frame allowed); Backd's code never handles a key
//   F. In Chromium (phone light, desktop dark): after Apple Pay the USDC stays in their wallet until they tap Send; X asks once; waiting screen before
//      the mobile; Take My Wallet asks a fresh code, then Coinbase's frame; I've Added It signs out; /wallet page;
//      the ending: the full glass becomes the thank-you's circle in place (phone dark, desktop light)
import fs from 'fs';
import crypto from 'crypto';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
process.env.BACKD_DB ??= 'db-step18.json';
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
const newLink = async (amount = '5', email = 'sam@example.com') => { const l = await post('/v1/pay-link', { email, amount }); return { reference: l.reference, claim: l.claim }; };
const unsent = await import('../src/cardunsent.mjs');
const { outbox } = await import('../src/email.mjs');
const { exportEmail, forgetEmail } = await import('../src/privacy.mjs');
process.env.BACKD_CARD_CHECKOUT = 'on'; process.env.CDP_API_KEY_ID = 'test-key-id'; process.env.CDP_API_KEY_SECRET = 'test-key-secret';
const SAM = 'tok-sam-000000000000000';
// the devnet test wallet stand-in also lands the USDC in the supporter's wallet, as the real one does
card._setTestUsdc(async (to, units) => { sent.push({ to, units }); await fund(to, (balances.get(to) ?? 0n) + units); return 'sig' + sent.length; });
// more supporters, each with their own Coinbase wallet
const W = {};
for (const n of ['b', 'c', 'd', 'e', 'f']) { W[n] = String((await generateKeyPairSigner()).address); users[`tok-${n}-0000000000000000000`] = user(`${n}@example.com`, W[n], `user-${n}`); await fund(W[n], 0n); }
const tok = n => `tok-${n}-0000000000000000000`;
// A Coinbase order for a payment link, through the texted code, as the card screen makes it.
// Each try here stands on its own: the test supporters' earlier "paid" holds (src/card.mjs, "one paid order per
// supporter", tested in step 17) are forgotten first, as the Coinbase stand-in says one status for every order.
const freshHolds = () => Promise.all(['user-1', 'user-b', 'user-c', 'user-d', 'user-e', 'user-f'].map(id => kvDel(`card:userorders:${crypto.createHash('sha256').update('backd-card-user:' + id).digest('hex')}`)));
const order = async (token, email, amount = '5') => {
  _resetCounts(); await freshHolds();
  const link = await newLink(amount, email);
  const sms = await post('/v1/card/verify-sms', { ...link, phone: '(000) 555-0100', accessToken: token });
  const ok = await post('/v1/card/verify-sms/submit', { ...link, verificationId: sms.verificationId, otpCode: '000000', phone: '+10005550100', accessToken: token });
  const o = await post('/v1/card/order', { ...link, accessToken: token, phone: '+10005550100', smsVerificationId: ok.verificationId });
  return { link, orderId: o.orderId, o };
};
const rows = async (where = 'true', args = []) => sql(`select * from card_unsent where ${where}`, args);
const reminders = (to = 'b@example.com') => outbox.filter(m => m.reminder && m.email === to);

// ===== A. the off switch =====
log('\n-- A. off until the privacy line is approved --');
check('records are on (privacy line approved 2026-12-09)', unsent.UNSENT_RECORDS === true);
unsent._unsentRecords(false); // the off switch still works:
let r = await order(tok('b'), 'b@example.com');
check('off: an order makes no record', !!r.orderId && (await rows()).length === 0, JSON.stringify(r.o).slice(0, 80));
check('off: the card screen is told there is no reminder', (await post('/v1/card/start', r.link)).reminders === false);
await fund(W.b, 5_000_000n);
const wOff = await post('/v1/card/waiting', { ...r.link, accessToken: tok('b') });
check('off: the waiting screen still sees the USDC in the wallet (from the chain), with no record', wOff.held === 5 && wOff.record === null, JSON.stringify(wOff));
const rsOff = await post('/v1/card/resume', { ...r.link, accessToken: tok('b') });
check('off: Send to this app uses this popup\'s own payment', rsOff.same === true, JSON.stringify(rsOff));
check('off: no sweep work, no reminder', (await card.cardSweep()).off === true && outbox.filter(m => m.reminder).length === 0);
await fund(W.b, 0n);

// ===== B. records =====
log('\n-- B. the "paid, not sent" record --');
unsent._unsentRecords(true);
orderState = 'ONRAMP_ORDER_STATUS_PROCESSING';
r = await order(tok('c'), 'c@example.com', '3');
let [row] = await rows('order_id = $1', [r.orderId]);
check('on: an order makes a record with the email Coinbase\'s sign-in proved, the wallet, app and amount; not paid yet',
  row && row.email === 'c@example.com' && row.wallet === W.c && row.app === app.appId && Number(row.amount_micro) === 3_000_000 && row.paid_at == null && row.reference === r.link.reference, JSON.stringify(row ?? {}));
check('the card screen is told a reminder would be sent', (await post('/v1/card/start', r.link)).reminders === true);
await post('/v1/card/order-status', { ...r.link, orderId: r.orderId });
check('still processing at Coinbase: not "paid"', (await rows('order_id = $1', [r.orderId]))[0].paid_at == null);
orderState = 'ONRAMP_ORDER_STATUS_COMPLETED';
sent.length = 0;
await post('/v1/card/order-status', { ...r.link, orderId: r.orderId });
check('Coinbase says COMPLETED: "paid" (and the sandbox test USDC is sent once)', (await rows('order_id = $1', [r.orderId]))[0].paid_at != null && sent.length === 1 && sent[0].to === W.c);
// left before the screen ever saw COMPLETED: the sweep asks Coinbase
orderState = 'ONRAMP_ORDER_STATUS_PROCESSING';
const left = await order(tok('d'), 'd@example.com', '2');
orderState = 'ONRAMP_ORDER_STATUS_COMPLETED'; sent.length = 0;
_travel(6 * 60e3);
let sw = await card.cardSweep(() => {});
check('left right after Apple Pay: the sweep asks Coinbase, marks it paid and the sandbox USDC is sent', (await rows('order_id = $1', [left.orderId]))[0]?.paid_at != null && sent.some(s => s.to === W.d), JSON.stringify(sw));
// never finished
orderState = 'ONRAMP_ORDER_STATUS_PROCESSING';
const never = await order(tok('e'), 'e@example.com', '2');
_travel(6 * 60e3); await card.cardSweep(() => {});
check('Coinbase still processing after 5 minutes: kept for now', (await rows('order_id = $1', [never.orderId])).length === 1);
_travel(unsent.ORDER_GIVE_UP_MS); await card.cardSweep(() => {});
check('never finished after 2 hours (no card charged): forgotten', (await rows('order_id = $1', [never.orderId])).length === 0);
orderState = 'ONRAMP_ORDER_STATUS_FAILED';
const failed = await order(tok('e'), 'e@example.com', '2');
_travel(6 * 60e3); await card.cardSweep(() => {});
check('Coinbase says FAILED: forgotten', (await rows('order_id = $1', [failed.orderId])).length === 0);
orderState = 'ONRAMP_ORDER_STATUS_COMPLETED';
// sent: the fee-free payment for its link clears it (the pay-covered route calls noteSent after Coinbase's facilitator sends it)
const serverSrc = fs.readFileSync('src/server.mjs', 'utf8');
check('the fee-free Send route clears the record for its payment link once sent', /settleCovered\(req[\s\S]{0,200}noteSent\(req\.reference\)/.test(serverSrc));
const toSend = await order(tok('e'), 'e@example.com', '2');
await unsent.noteSent(toSend.link.reference);
check('...and a record whose link was paid is gone', !!toSend.orderId && (await rows('order_id = $1', [toSend.orderId])).length === 0);

// ===== C. the one reminder =====
log('\n-- C. one reminder email --');
outbox.length = 0;
orderState = 'ONRAMP_ORDER_STATUS_COMPLETED';
const rem = await order(tok('b'), 'b@example.com', '3');
await post('/v1/card/order-status', { ...rem.link, orderId: rem.orderId }); // Coinbase: done; the (test) USDC lands in b's wallet
_travel(10 * 60e3); await card.cardSweep(() => {});
check('10 minutes after Coinbase said done: no reminder yet', reminders().length === 0);
_travel(25 * 60e3); await card.cardSweep(() => {});
const mail = reminders()[0];
check('after 30 minutes, still in the wallet: one reminder to the email Coinbase proved', reminders().length === 1 && mail.email === 'b@example.com', JSON.stringify(outbox.map(m => m.email)));
check('the email: "Your $3 USDC is waiting", added by card to their own wallet to support Acme, not sent yet, it\'s yours, link to your-backd.example.com/wallet',
  mail?.subject === 'Your $3 USDC is waiting' && /You added \$3 USDC to your own wallet by card, to support Acme. It hasn't been sent to Acme./.test(mail.text) && /it's yours/.test(mail.text) && /\/wallet\b/.test(mail.text) && /Sent once/.test(mail.text), mail?.text);
check('no wallet address, key or code in it', mail && !mail.text.includes(W.b) && !/\b\d{6}\b/.test(mail.text) && !/private key:|secret phrase:/i.test(mail.text));
_travel(60 * 60e3); await card.cardSweep(() => {}); _travel(24 * 3600e3); await card.cardSweep(() => {});
check('never a second reminder for the same payment', reminders().length === 1);
// only for an order Coinbase says is done
orderState = 'ONRAMP_ORDER_STATUS_PROCESSING';
const proc = await order(tok('e'), 'e@example.com', '2');
_travel(40 * 60e3); await card.cardSweep(() => {});
check('a reminder is only for an order Coinbase says is done: none while it is processing', reminders('e@example.com').length === 0 && (await rows('order_id = $1', [proc.orderId]))[0]?.paid_at == null);
// emptied wallet
const gone = await order(tok('f'), 'f@example.com', '2');
orderState = 'ONRAMP_ORDER_STATUS_COMPLETED';
await post('/v1/card/order-status', { ...gone.link, orderId: gone.orderId }); // done; the test USDC lands
await fund(W.f, 0n); // then they moved it (e.g. took the wallet and spent it)
_travel(40 * 60e3); await card.cardSweep(() => {});
check('USDC no longer in the wallet: no reminder, record forgotten', reminders('f@example.com').length === 0 && (await rows('order_id = $1', [gone.orderId])).length === 0);

// ===== D. waiting / resume / kept =====
log('\n-- D. waiting screen routes --');
// record c: $3 for Acme, in W.c. A new popup for Acme with $5 picked:
const pop = await newLink('5', 'c@example.com');
let w = await post('/v1/card/waiting', { ...pop, accessToken: tok('c') });
check('waiting: the card payment for Acme, its amount, here = this popup\'s app', w.held === 3 && w.record?.appName === 'Acme' && w.record.amount === 3 && w.record.here === true, JSON.stringify(w));
check('waiting: another email\'s sign-in is refused; none at all too', (await post('/v1/card/waiting', { ...pop, accessToken: tok('b') })).error === 'other_email' && (await post('/v1/card/waiting', { ...pop })).error === 'signed_out');
check('waiting: another site can\'t ask', (await post('/v1/card/waiting', { accessToken: tok('c') }, { origin: 'https://evil.example' })).status === 403);
const wWallet = await post('/v1/card/waiting', { appId: undefined, accessToken: tok('c') });
check('waiting from your-backd.example.com/wallet (no payment link): by the Coinbase sign-in alone', wWallet.record?.amount === 3, JSON.stringify(wWallet));
let rs = await post('/v1/card/resume', { ...pop, accessToken: tok('c') });
const popRow = (await sql('select amount_asked_micro from pay_links where reference = $1', [pop.reference]))[0];
check('Send from Acme\'s own popup: this popup\'s payment, for the $3 paid (not the $5 picked now); the record follows it',
  rs.same === true && rs.amount === 3 && Number(popRow.amount_asked_micro) === 3_000_000 && (await rows('order_id = $1', [r.orderId]))[0].reference === pop.reference, JSON.stringify(rs));
const app2 = await registerDeveloper({ name: 'Bolt', wallet: EVIL, minUsdc: 1 });
const popB = await (async () => { const l = await post('/v1/pay-link', { appId: app2.appId, email: 'c@example.com', amount: '5' }); return { appId: app2.appId, reference: l.reference, claim: l.claim }; })();
rs = await post('/v1/card/resume', { ...popB, accessToken: tok('c') });
check('Send from another app\'s popup: still to Acme (the app it was paid for), with a fresh payment link', rs.appId === app.appId && rs.appName === 'Acme' && rs.amount === 3 && rs.reference && rs.claim && rs.reference !== popB.reference, JSON.stringify(rs));
const opened = await post('/v1/card/start', { appId: rs.appId, reference: rs.reference, claim: rs.claim });
check('...that link is Acme\'s, for c@example.com\'s $3, and only its claim opens it', opened.appName === 'Acme' && Number(opened.amount) === 3 && opened.email === 'c@example.com'
  && (await post('/v1/card/start', { appId: rs.appId, reference: rs.reference, claim: 'x' })).status === 404, JSON.stringify(opened).slice(0, 120));
const rsW = await post('/v1/card/resume', { appId: undefined, accessToken: tok('c') });
check('Send from your-backd.example.com/wallet: a fresh Acme link too', rsW.appId === app.appId && rsW.amount === 3);
check('nothing waiting: said plainly', (await post('/v1/card/resume', { appId: undefined, accessToken: tok('f') })).error === 'nothing_waiting');
check('kept: only with the wallet\'s own sign-in', (await post('/v1/card/kept', { appId: undefined })).error === 'signed_out');
await post('/v1/card/kept', { appId: undefined, accessToken: tok('c') });
check('I\'ve Added It: no more offers or reminders for that payment', (await rows('order_id = $1', [r.orderId]))[0].kept_at != null && (await post('/v1/card/waiting', { appId: undefined, accessToken: tok('c') })).record === null);
const ex = await exportEmail('c@example.com');
check('privacy export lists it', ex.cardUnsent?.length === 1 && ex.cardUnsent[0].usdc === 3);
const fg = await forgetEmail('c@example.com');
check('privacy forget removes it', fg.cardUnsent === 1 && (await rows('email = $1', ['c@example.com'])).length === 0);
const late = await order(tok('d'), 'd@example.com', '2');
_travel((unsent.UNSENT_KEEP_DAYS + 1) * 864e5); await card.cardSweep(() => {});
check('after 30 days: gone whatever happened', (await rows('order_id = $1', [late.orderId])).length === 0);
_resetClock();

// ===== E. pages and keys =====
log('\n-- E. pages, keys --');
let pg = await get('/wallet');
const csp = pg.headers.get('content-security-policy') ?? '';
check('your-backd.example.com/wallet: served, never framed, Coinbase\'s sign-in and export frame allowed, nothing else',
  pg.status === 200 && /frame-ancestors 'none'/.test(csp) && pg.headers.get('x-frame-options') === 'DENY' && /frame-src https:\/\/secure-wallet\.cdp\.coinbase\.com;/.test(csp) && /connect-src 'self' https:\/\/api\.cdp\.coinbase\.com;/.test(csp) && /noindex/.test(pg.headers.get('x-robots-tag') ?? ''), csp);
const fcsp = (await get('/card/frame')).headers.get('content-security-policy') ?? '';
check('the card screen may show Coinbase\'s export frame (secure-wallet.cdp.coinbase.com) and Coinbase\'s Apple Pay button (pay.coinbase.com), nothing else', /frame-src https:\/\/secure-wallet\.cdp\.coinbase\.com https:\/\/pay\.coinbase\.com https:\/\/\*\.coinbase\.com;/.test(fcsp));
process.env.BACKD_CARD_CHECKOUT = 'off';
check('switch off: /wallet is 404 too', (await get('/wallet')).status === 404);
process.env.BACKD_CARD_CHECKOUT = 'on';
const fsrc = fs.readFileSync('src/card/frame-src.mjs', 'utf8'), csrc = fs.readFileSync('src/card.mjs', 'utf8') + fs.readFileSync('src/cardunsent.mjs', 'utf8');
check('Backd\'s card code never asks for or reads a key: only Coinbase\'s export frame, no clipboard reads, no export calls of its own',
  /createSolanaKeyExportIframe/.test(fsrc) && !/exportSolanaAccount|exportEvmAccount|clipboard\.read|"eject"/.test(fsrc) && !/privateKey|private_key|exportAccount/.test(csrc));
// your-backd.example.com/wallet's Copy (2026-12-12): the only clipboard use is writing the wallet's public address
check('the card code\'s only clipboard use is Copy on your-backd.example.com/wallet, writing the public address (never a read, never the key)',
  (fsrc.match(/navigator\.clipboard/g) || []).length === 1 && /navigator\.clipboard\.writeText\(S\.addr\)/.test(fsrc) && /act === "copy-addr" && WALLET && S\.addr/.test(fsrc));
check('the popup lets the card screen write to the clipboard (Coinbase\'s copy button inside it)', /class="cframe"[^>]*allow="clipboard-write; payment"/.test(fs.readFileSync('src/widget/backd-widget.mjs', 'utf8')));
const built = fs.readFileSync('src/card/frame.js', 'utf8');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'card-'));
await (await import('../tools/build-card.mjs')).buildCard(tmpDir);
check('the built card screen matches its source', fs.readFileSync(path.join(tmpDir, 'frame.js'), 'utf8') === built);

// ===== F. in Chromium =====
log('\n-- F. in a browser --');
let chromium = null;
try { ({ chromium } = await import('playwright')); } catch { try { ({ chromium } = (await import('module')).createRequire(import.meta.url)('playwright')); } catch {} }
if (!chromium) log('SKIP  browser part: Playwright not found');
else {
  const browser = await chromium.launch();
  const cdpSeen = [];
  const SIGNED_IN = { accessToken: SAM, validUntil: new Date(Date.now() + 3600e3).toISOString(), isNewEndUser: false,
    endUser: { userId: 'user-1', authenticationMethods: [{ type: 'email', email: 'sam@example.com' }], evmAccounts: [], evmSmartAccounts: [], solanaAccounts: [SUP], solanaAccountObjects: [{ address: SUP, createdAt: '2026-12-09T00:00:00Z' }], createdAt: '2026-12-09T00:00:00Z' } };
  // Coinbase's export frame, stood in (the real one is Coinbase's page; Backd's code only hosts it)
  const EXPORT_STAND_IN = `<!doctype html><style>body{margin:0;font:600 15px sans-serif}button{width:100%;height:49px;border:0;border-radius:999px;background:#fff;color:#000}</style>
    <button id="b">Copy Private Key (Coinbase stand-in)</button><script>
    let got = null;
    parent.postMessage({ type: "CDP_WEB_SECURE_IFRAME_LISTENING", payload: {} }, "*");
    addEventListener("message", (e) => { if (e.data?.type === "CDP_WEB_SECURE_IFRAME_GET_PRIVATE_KEY") { got = e.data.payload; document.title = "asked:" + got.address + ":" + got.type;
      parent.postMessage({ type: "CDP_WEB_SECURE_IFRAME_STATUS", payload: { status: "ready" } }, "*"); } });
    b.onclick = () => { b.textContent = "Copied"; parent.postMessage({ type: "CDP_WEB_SECURE_IFRAME_STATUS", payload: { status: "success", operation: "copy" } }, "*"); };
    </script>`;
  const page = async (opts) => {
    await freshHolds();
    const ctx = await browser.newContext(opts);
    await ctx.route('https://api.cdp.coinbase.com/**', r => {
      const u = new URL(r.request().url()); cdpSeen.push(`${r.request().method()} ${u.pathname}`);
      if (/\/config$/.test(u.pathname)) return r.fulfill({ json: {} });
      if (/\/auth\/init$/.test(u.pathname)) return r.fulfill({ json: { flowId: 'flow-test' } });
      if (/\/auth\/refresh$/.test(u.pathname)) return r.fulfill({ json: SIGNED_IN });
      if (/\/auth\/verify\/email$/.test(u.pathname)) return r.request().postDataJSON()?.otp === '000000' ? r.fulfill({ json: SIGNED_IN }) : r.fulfill({ status: 400, json: { errorType: 'invalid_otp', errorMessage: 'bad code' } });
      return r.fulfill({ status: 404, json: {} });
    });
    await ctx.route('https://secure-wallet.cdp.coinbase.com/**', r => r.fulfill({ contentType: 'text/html', body: EXPORT_STAND_IN }));
    await ctx.addInitScript(() => { window.ApplePaySession = { canMakePayments: () => true }; });
    const p = await ctx.newPage();
    p.on('pageerror', e => log('  page error:', e.message));
    return p;
  };
  const toPay = async (p) => {
    await sql('delete from limit_hits'); _resetCounts(); // many payment links from one test machine
    await p.goto(`${base}/demo?app=${app.appId}`);
    await p.waitForFunction(() => !!document.querySelector('backd-support')?.shadowRoot?.querySelector('.launch'));
    await p.evaluate(() => document.querySelector('backd-support').open());
    await p.locator('backd-support >> .seg button').nth(0).click();
    await p.locator('backd-support >> #bk-email').fill('sam@example.com');
    await p.locator('backd-support >> [data-form="amount"] .bk-btn').click();
    await p.locator('backd-support >> .cardopt [data-act="card"]').waitFor({ timeout: 15000 });
  };
  const toCard = async (p) => {
    _resetCounts();
    await p.locator('backd-support >> [data-act="card"]').click();
    const f = p.frameLocator('backd-support >> iframe.cframe');
    await f.locator('#bk >> #ccode:not([disabled])').waitFor({ timeout: 15000 });
    await f.locator('#bk >> #ccode').fill('000000');
    return f;
  };
  const text = async (f) => (await f.locator('#bk >> .step').first().innerText().catch(() => '')).replace(/\s+/g, ' ');
  // The popup eases to each new screen's height, which moves the whole card frame: tap once it has settled, as a person does
  // (Playwright's own "stable" wait sees only the button inside its frame, not the frame moving under it).
  const settle = (p) => p.locator('backd-support >> iframe.cframe').evaluate(async (fr) => { let last = '', same = 0;
    for (let i = 0; i < 120 && same < 6; i++) { await new Promise(requestAnimationFrame); const r = JSON.stringify(fr.getBoundingClientRect()); same = r === last ? same + 1 : 0; last = r; } }).catch(() => {});
  const phone = (scheme) => ({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, colorScheme: scheme,
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1' });
  const desk = (scheme) => ({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2, colorScheme: scheme });
  const looks = [['phone', 'light', phone('light')], ['phone', 'dark', phone('dark')], ['desk', 'light', desk('light')], ['desk', 'dark', desk('dark')]];
  const shot = async (p, name) => { if (shots) await p.waitForTimeout(500); if (shots) await p.screenshot({ path: `${shots}/${name}.png` }); };

  // 1. two separate flows (2026-12-21): after Apple Pay the USDC lands in the supporter's own wallet and
  //    nothing is sent on without their own Send tap; the X asks once only while the USDC is still on its way
  await sql('delete from card_unsent');
  await fund(SUP, 0n);
  for (const [dev, scheme, opts] of looks) {
    const p = await page(opts); await toPay(p);
    const f = await toCard(p);
    await f.locator('#bk >> #cphone:not([disabled])').waitFor({ timeout: 10000 });
    await f.locator('#bk >> #cphone').fill('0005550100');
    await f.locator('#bk >> #pcode').waitFor({ timeout: 10000 });
    await f.locator('#bk >> #pcode').fill('000000');
    await f.locator('#bk >> [data-act="pay"]:not([disabled])').waitFor({ timeout: 10000 });
    const terms = await f.locator('#bk >> .terms').innerText();
    orderState = 'ONRAMP_ORDER_STATUS_PROCESSING';
    await p.context().route('https://pay.coinbase.com/**', rr => rr.fulfill({ contentType: 'text/html',
      body: `<p>Apple Pay stand-in</p><script>setTimeout(() => parent.postMessage(JSON.stringify({ eventName: "onramp_api.commit_success" }), "*"), 300)</script>` }));
    const [t] = await Promise.all([p.waitForEvent('popup', { timeout: 10000 }).catch(() => null), f.locator('#bk >> [data-act="pay"]').click()]);
    await t?.waitForEvent('close', { timeout: 10000 }).catch(() => {});
    await f.locator('#bk >> .sub:has-text("your own wallet")').waitFor({ timeout: 10000 }).catch(() => {});
    const auto = await text(f);
    if (dev === 'phone' && scheme === 'light') check('the verify screen says the USDC goes to their own wallet, then they send it to the app', /Your USDC goes to your own wallet\. Then you send it to Acme\./.test(terms) && !/by itself/.test(terms), terms.slice(0, 90));
    check(`${dev} ${scheme}: after Apple Pay (wave loader): "Coinbase is adding your USDC", "It goes to your own wallet", nothing about the app`, /Coinbase is adding your USDC/.test(auto) && /Payment done\. It goes to your own wallet\./.test(auto) && !/by itself|goes on to Acme/.test(auto) && await f.locator('#bk >> [data-act="send"]').count() === 0, auto.slice(0, 160));
    await shot(p, `${dev}-${scheme}-1-auto`);
    // X while it's on its way: asked once
    await p.locator('backd-support >> .card > .x').click();
    await p.locator('backd-support >> .leave:not([hidden])').waitFor({ timeout: 3000 }).catch(() => {});
    const ask = (await p.locator('backd-support >> .leave').innerText().catch(() => '')).replace(/\s+/g, ' ');
    const stillOpen = await p.evaluate(() => document.querySelector('backd-support').s.open);
    check(`${dev} ${scheme}: X while the USDC is on its way asks "Leave now?" with Stay Until It Arrives / Leave anyway; popup stays open`, stillOpen && /Leave now\?/.test(ask) && /Stay Until It Arrives/.test(ask) && /on its way to your own wallet/.test(ask) && /Leave anyway/.test(ask) && /\$5/.test(ask), ask);
    await shot(p, `${dev}-${scheme}-2-leave`);
    await p.locator('backd-support >> [data-act="stay"]').click();
    const stayed = await p.evaluate(() => document.querySelector('backd-support').s.open) && await p.locator('backd-support >> .leave').isHidden() && /Payment done/.test(await text(f));
    await p.locator('backd-support >> .card > .x').click(); await p.waitForTimeout(150);
    const closed = !(await p.evaluate(() => document.querySelector('backd-support').s.open));
    check(`${dev} ${scheme}: Stay keeps the card screen going (not reloaded); the second X closes (asked once)`, stayed && closed);
    if (dev === 'desk' && scheme === 'dark') {
      // the card screen keeps going while the page stays open: USDC lands -> the funding flow ends; nothing is signed
      const before = cdpSeen.length;
      await fund(SUP, 5_000_000n);
      await p.evaluate(() => document.querySelector('backd-support').open());
      await f.locator('#bk >> [data-act="send"]').waitFor({ timeout: 15000 }).catch(() => {});
      await p.waitForTimeout(2500); // long enough that an automatic send would have started
      const landed = await text(f), signedAlone = cdpSeen.slice(before).some(x => /sign|wallet-secrets/i.test(x));
      check('USDC lands: "Added to your wallet", Send to Acme waits for the supporter\'s tap, and nothing is signed without it (two separate flows)',
        !signedAlone && /Added to your wallet/.test(landed) && /Send to Acme/.test(landed) && /From your wallet/.test(landed), `${signedAlone} ${landed.slice(0, 140)}`);
      await p.locator('backd-support >> .card > .x').click(); await p.waitForTimeout(200);
      const noAsk = await p.locator('backd-support >> .leave').isHidden() && !(await p.evaluate(() => document.querySelector('backd-support').s.open));
      check('...and once it has landed the X closes without asking (sending it on is their own choice)', noAsk);
      await p.evaluate(() => document.querySelector('backd-support').open());
      await f.locator('#bk >> [data-act="send"]').click().catch(() => {});
      await f.locator('#bk >> .err:not(:empty)').waitFor({ timeout: 15000 }).catch(() => {});
      const signAsked = cdpSeen.slice(before).some(x => /sign|wallet-secrets/i.test(x));
      const after = await text(f);
      check('...tapping Send to Acme asks the wallet to sign the Backd payment; the stand-in can\'t sign, so the Send button stays with a safe reason',
        signAsked && /Send to Acme/.test(after) && /safe in your own wallet|USDC stays in your wallet/.test(after), `${signAsked} ${after.slice(0, 140)}`);
      await fund(SUP, 0n);
    }
    await p.context().close();
  }

  // 2. a card payment left unsent: the waiting screen comes first (no mobile), then Take My Wallet With Me
  await sql('delete from card_unsent');
  await fund(SUP, 5_000_000n);
  for (const [dev, scheme, opts] of looks) {
    await sql('delete from card_unsent');
    const { now: nowF } = await import('../src/store.mjs');
    await sql(`insert into card_unsent (order_id, email, wallet, app, reference, amount_micro, created_at, paid_at) values ($1, 'sam@example.com', $2, $3, 'ref-old', 5000000, $4, $4)`,
      [`ord-browser-${dev}-${scheme}`, SUP, app.appId, nowF() - 3600e3]);
    const p = await page(opts); await toPay(p);
    const f = await toCard(p);
    await f.locator('#bk >> [data-act="take"]').waitFor({ timeout: 10000 }).catch(() => {});
    const ws = await text(f);
    check(`${dev} ${scheme}: after the email code, the waiting screen first (no mobile asked): $5, "still in your wallet from your card payment to Acme", Send to Acme, Take My Wallet With Me`,
      /\$5/.test(ws) && /still in your wallet from your card payment to Acme on/.test(ws) && /Send to Acme/.test(ws) && /Take My Wallet With Me/.test(ws) && await f.locator('#bk >> #cphone').count() === 0, ws.slice(0, 160));
    await shot(p, `${dev}-${scheme}-3-waiting`);
    const inits = cdpSeen.filter(x => /auth\/init$/.test(x)).length;
    await settle(p);
    await f.locator('#bk >> [data-act="take"]').click();
    await f.locator('#bk >> #ccode:not([disabled])').waitFor({ timeout: 10000 }).catch(() => {});
    const tc = await text(f);
    check(`${dev} ${scheme}: Take My Wallet asks a fresh Coinbase email code first (signed out, new code sent)`, /Confirm it's you/.test(tc) && cdpSeen.filter(x => /auth\/init$/.test(x)).length === inits + 1, tc.slice(0, 100));
    await f.locator('#bk >> #ccode').fill('000000');
    await f.locator('#bk >> .cbf iframe').waitFor({ timeout: 10000 }).catch(() => {});
    const cbFrame = p.frames().find(x => x.url().startsWith('https://secure-wallet.cdp.coinbase.com'));
    await p.waitForTimeout(500);
    const asked = cbFrame ? await cbFrame.title() : '';
    const tk = await text(f);
    check(`${dev} ${scheme}: then Coinbase's own export frame, asked for this wallet only; "Shown by Coinbase. Backd never sees your key." and the warning`,
      asked === `asked:${SUP}:solana` && /Take your wallet with you/.test(tk) && /Shown by Coinbase\. Backd never sees your key\./.test(tk) && /Anyone with this key can spend your USDC/.test(tk), `${asked} | ${tk.slice(0, 120)}`);
    await shot(p, `${dev}-${scheme}-4-take`);
    await cbFrame?.locator('#b').click();
    await f.locator('#bk >> .next:not([hidden])').waitFor({ timeout: 5000 }).catch(() => {});
    const nx = await text(f);
    check(`${dev} ${scheme}: after Coinbase says copied: import steps, Phantom and Solflare, I've Added It; the warning gives way`, /Import private key/.test(nx) && /I've Added It/.test(nx) && await f.locator('#bk >> .warn').isHidden(), nx.slice(0, 140));
    await shot(p, `${dev}-${scheme}-5-copied`);
    await f.locator('#bk >> [data-act="kept"]').click();
    await f.locator('#bk >> .sigout').waitFor({ timeout: 5000 }).catch(() => {});
    const kp = await text(f);
    const keptRow = (await sql('select kept_at from card_unsent where order_id = $1', [`ord-browser-${dev}-${scheme}`]))[0];
    check(`${dev} ${scheme}: I've Added It: "It's in your wallet app now", this device signed out, no more reminders`, /It's in your wallet app now/.test(kp) && /signed out/.test(kp) && keptRow?.kept_at != null, kp.slice(0, 120));
    await shot(p, `${dev}-${scheme}-6-kept`);
    await p.context().close();
  }
  // Send to Acme from the waiting screen: the popup's own payment, then the usual fee-free send
  {
    await sql('delete from card_unsent');
    const { now: nowF } = await import('../src/store.mjs');
    await sql(`insert into card_unsent (order_id, email, wallet, app, reference, amount_micro, created_at, paid_at) values ('ord-send', 'sam@example.com', $1, $2, 'ref-old', 5000000, $3, $3)`, [SUP, app.appId, nowF() - 3600e3]);
    const p = await page(phone('light')); await toPay(p);
    const f = await toCard(p);
    await f.locator('#bk >> [data-act="send-waiting"]').waitFor({ timeout: 10000 });
    const before = cdpSeen.length;
    await settle(p);
    await f.locator('#bk >> [data-act="send-waiting"]').click();
    await f.locator('#bk >> .err:not(:empty)').waitFor({ timeout: 10000 }).catch(() => {});
    const row2 = (await sql("select reference from card_unsent where order_id = 'ord-send'"))[0];
    const said2 = await f.locator('#bk >> .err').innerText().catch(() => '');
    check('Send to Acme on the waiting screen: moves the payment to this popup, asks the wallet to sign; on failure stays on the waiting screen with a safe reason',
      row2?.reference !== 'ref-old' && cdpSeen.slice(before).some(x => /sign|wallet-secrets/i.test(x)) && await f.locator('#bk >> [data-act="take"]').count() === 1 && /safe in your own wallet|USDC stays/.test(said2), said2);
    await p.context().close();
  }

  // 3. your-backd.example.com/wallet, from the reminder email: dark only, email first
  for (const [dev, , opts] of [looks[1], looks[2]]) {
    await sql('delete from card_unsent');
    const { now: nowF } = await import('../src/store.mjs');
    await sql(`insert into card_unsent (order_id, email, wallet, app, reference, amount_micro, created_at, paid_at) values ($1, 'sam@example.com', $2, $3, 'ref-old', 5000000, $4, $4)`, [`ord-w-${dev}`, SUP, app.appId, nowF() - 3600e3]);
    const p = await page(opts);
    await p.goto(`${base}/wallet`);
    await p.locator('#bk >> #wmail').waitFor({ timeout: 15000 });
    const bg = await p.evaluate(() => getComputedStyle(document.body).backgroundColor);
    check(`/wallet (${dev}${dev === 'desk' ? ', light system setting' : ''}): dark, Backd mark, asks for the email first`, bg === 'rgb(10, 10, 11)' && await p.locator('#bk >> a.brand[href="/"] svg.wordmark').count() === 1 && /Confirm it's you/.test(await p.locator('#bk >> .card').innerText()), bg);
    await shot(p, `wallet-${dev}-1-email`);
    await p.locator('#bk >> #wmail').fill('sam@example.com');
    await p.locator('#bk >> [data-form="wmail"] .bk-btn').click();
    await p.locator('#bk >> #ccode:not([disabled])').waitFor({ timeout: 10000 });
    await p.locator('#bk >> #ccode').fill('000000');
    await p.locator('#bk >> [data-act="take"]').waitFor({ timeout: 10000 }).catch(() => {});
    const wt = (await p.locator('#bk >> .card').innerText()).replace(/\s+/g, ' ');
    check(`/wallet (${dev}): after Coinbase's code, the same waiting screen: Send to Acme, Take My Wallet With Me`, /Send to Acme/.test(wt) && /Take My Wallet With Me/.test(wt) && /card payment to Acme/.test(wt), wt.slice(0, 140));
    check(`/wallet (${dev}): the wallet's whole address is shown (from Coinbase's sign-in), one tap selects it`,
      (await p.locator('#bk >> code.full').innerText().catch(() => '')) === SUP && /Wallet address Solana/.test(wt), wt.slice(0, 200));
    await shot(p, `wallet-${dev}-2-waiting`);
    // Second look for Coinbase (2026-12-12): on test money the address says which network it is on, and the signed-in
    // wallet screen has a way out (Sign out: Coinbase's sign-out, then the email step again, with nothing of the wallet left on screen)
    check(`/wallet (${dev}): on test money the address is labelled "Solana devnet", with the Solana mark`, /Wallet address Solana devnet/.test(wt) && await p.locator('#bk >> .net svg.sol').count() === 1, wt.slice(0, 200));
    // A tester 2026-12-12 ("use logo and icons where you can"): USDC mark by the balance, Phantom and Solflare icons, a copy icon
    check(`/wallet (${dev}): the USDC mark beside the balance, Phantom and Solflare's icons, Sign out with its icon at the foot`,
      await p.locator('#bk >> .wbal svg.usdc[aria-label="USDC"]').count() === 1 && await p.locator('#bk >> .apps img[src="/widget/wallet-phantom.svg"]').count() === 1
        && await p.locator('#bk >> .apps img[src="/widget/wallet-solflare.svg"]').count() === 1 && await p.locator('#bk >> .wfoot .out svg').count() === 1);
    await p.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base }).catch(() => {});
    await p.locator('#bk >> [data-act="copy-addr"]').click();
    await p.locator('#bk >> .icbtn.done').waitFor({ timeout: 3000 }).catch(() => {});
    const clip = await p.evaluate(() => navigator.clipboard.readText()).catch(() => '');
    check(`/wallet (${dev}): the copy icon copies the whole address and shows a check`, clip === SUP && await p.locator('#bk >> .icbtn.done[aria-label="Address copied"]').count() === 1, clip);
    const outBefore = cdpSeen.length;
    await p.locator('#bk >> [data-act="other-email"]').click();
    await p.locator('#bk >> #wmail').waitFor({ timeout: 10000 }).catch(() => {});
    const so = (await p.locator('#bk >> .card').innerText()).replace(/\s+/g, ' ');
    check(`/wallet (${dev}): Sign out on the wallet screen signs out of Coinbase and goes back to the email step (no address, no amount left)`,
      /The email you paid with/.test(so) && !so.includes(SUP) && !/USDC/.test(so) && cdpSeen.slice(outBefore).some(x => /auth\/logout/.test(x)), so.slice(0, 160));
    await p.context().close();
  }
  // 3b. your-backd.example.com/wallet with nothing in it (the card payment went on to the app): the wallet is still shown,
  // with its address and Take My Wallet With Me. It used to say "Nothing is waiting" and stop there.
  for (const [dev, , opts] of [looks[1], looks[2]]) {
    await sql('delete from card_unsent'); await fund(SUP, 0n);
    const p = await page(opts);
    await p.goto(`${base}/wallet`);
    await p.locator('#bk >> #wmail').waitFor({ timeout: 15000 });
    await p.locator('#bk >> #wmail').fill('sam@example.com');
    await p.locator('#bk >> [data-form="wmail"] .bk-btn').click();
    await p.locator('#bk >> #ccode:not([disabled])').waitFor({ timeout: 10000 });
    await p.locator('#bk >> #ccode').fill('000000');
    await p.locator('#bk >> [data-act="take"]').waitFor({ timeout: 10000 }).catch(() => {});
    const et = (await p.locator('#bk >> .card').innerText()).replace(/\s+/g, ' ');
    check(`/wallet (${dev}), empty wallet: still shows the wallet: $0 USDC, its whole address, Take My Wallet With Me; no Send, no "Nothing is waiting"`,
      /\$0/.test(et) && /yours to keep/.test(et) && (await p.locator('#bk >> code.full').innerText().catch(() => '')) === SUP && /Take My Wallet With Me/.test(et)
        && !/Send to/.test(et) && !/Nothing is waiting/.test(et), et.slice(0, 200));
    check(`/wallet (${dev}), empty wallet: Sign out is offered under the wallet`, /Secured by.*Sign out$/.test(et) && await p.locator('#bk >> [data-act="other-email"]').count() === 1, et.slice(-60));
    await shot(p, `wallet-${dev}-3-empty`);
    await p.locator('#bk >> [data-act="take"]').click();
    await p.locator('#bk >> #ccode:not([disabled])').waitFor({ timeout: 10000 }).catch(() => {});
    await p.locator('#bk >> #ccode').fill('000000');
    await p.locator('#bk >> .cbf iframe').waitFor({ timeout: 10000 }).catch(() => {});
    await p.waitForTimeout(500);
    const cbFrame = p.frames().find(x => x.url().startsWith('https://secure-wallet.cdp.coinbase.com'));
    const asked = cbFrame ? await cbFrame.title() : '';
    const tk = (await p.locator('#bk >> .card').innerText()).replace(/\s+/g, ' ');
    check(`/wallet (${dev}), empty wallet: Take My Wallet asks a fresh code, then Coinbase's own export frame for this wallet; no "$0 USDC comes with it"`,
      asked === `asked:${SUP}:solana` && /Add it to Phantom or Solflare\./.test(tk) && !/comes with it/.test(tk), `${asked} | ${tk.slice(0, 120)}`);
    await shot(p, `wallet-${dev}-4-empty-take`);
    await p.context().close();
  }
  // 4. The ending (2026-12-10): once the glass is completely white, the thank-you's circle is that same circle,
  // lined up exactly, and the check appears in it. Measured every frame in the page, from the full glass to the end.
  for (const [dev, scheme, opts] of [looks[1], looks[2]]) {
    await sql('delete from card_unsent'); await fund(SUP, 0n);
    const p = await page(opts); await toPay(p);
    const ctx = p.context();
    // Coinbase's wallet signs (stood in), Backd sends it on, and the chain confirms a few seconds later, as for real
    let sentAt = 0;
    await ctx.route(/^https:\/\/api\.cdp\.coinbase\.com\/.*\/wallet-secrets(\?|$)/, r => r.fulfill({ json: {} }));
    await ctx.route(/^https:\/\/api\.cdp\.coinbase\.com\/.*\/auth\/mfa(\?|$)/, r => r.fulfill({ json: {} }));
    await ctx.route(/^https:\/\/api\.cdp\.coinbase\.com\/.*\/solana\/sign\/transaction(\?|$)/, r => r.fulfill({ json: { signedTransaction: r.request().postDataJSON()?.transaction } }));
    await ctx.route(`${base}/v1/pay-covered`, r => { sentAt = Date.now(); return r.fulfill({ json: { ok: true } }); });
    await ctx.route(`${base}/v1/pay-status`, r => sentAt && Date.now() - sentAt > 2500 ? r.fulfill({ json: { status: 'paid', email: 'sam@example.com', unlockToken: 'tok-unlock', remind: { on: false, mailOn: '2027-01-24', endsOn: '2027-01-25' } } }) : r.continue());
    const f = await toCard(p);
    await f.locator('#bk >> #cphone:not([disabled])').waitFor({ timeout: 10000 });
    await f.locator('#bk >> #cphone').fill('0005550100');
    await f.locator('#bk >> #pcode').waitFor({ timeout: 10000 });
    await f.locator('#bk >> #pcode').fill('000000');
    await f.locator('#bk >> [data-act="pay"]:not([disabled])').waitFor({ timeout: 10000 });
    await ctx.route('https://pay.coinbase.com/**', rr => rr.fulfill({ contentType: 'text/html',
      body: `<p>Apple Pay stand-in</p><script>setTimeout(() => parent.postMessage(JSON.stringify({ eventName: "onramp_api.commit_success" }), "*"), 300)</script>` }));
    const [t] = await Promise.all([p.waitForEvent('popup', { timeout: 10000 }).catch(() => null), f.locator('#bk >> [data-act="pay"]').click()]);
    await t?.waitForEvent('close', { timeout: 10000 }).catch(() => {});
    await f.locator('#bk >> .sub:has-text("your own wallet")').waitFor({ timeout: 10000 }).catch(() => {});
    await p.evaluate(() => { // every frame: the card, the card screen's glass (same origin here), the thank-you's circle
      const w = document.querySelector('backd-support'), sr = w.shadowRoot, log = window.__end = [];
      const r4 = (el) => { const r = el.getBoundingClientRect(); return [r.left, r.top, r.width, r.height].map(v => +v.toFixed(2)); };
      const loop = () => { const fr = sr.querySelector('.cframe'), wl = fr?.isConnected ? fr.contentDocument?.getElementById('bk')?.shadowRoot?.querySelector('.wl') : null;
        const a = fr?.getBoundingClientRect(), g = wl?.querySelector('svg')?.getBoundingClientRect(), cd = sr.querySelector('.cdone');
        log.push({ t: performance.now(), step: w.s.step, card: r4(sr.querySelector('.card')), glass: g ? [a.left + g.left, a.top + g.top, g.width].map(v => +v.toFixed(2)) : null,
          lvl: wl ? +wl.style.getPropertyValue('--wl-level') : null, gtick: wl ? wl.classList.contains('done') : null, gfull: wl ? wl.classList.contains('full') : null,
          circle: cd ? r4(cd.querySelector('.wl svg')) : null, ctick: !!cd?.querySelector('.wl.done'), price: cd ? r4(cd.querySelector('.price b')) : null,
          fprice: fr?.isConnected ? (() => { const b = fr.contentDocument?.getElementById('bk')?.shadowRoot?.querySelector('.price b')?.getBoundingClientRect(); return b ? [a.left + b.left, a.top + b.top].map(v => +v.toFixed(2)) : null; })() : null,
          pop: !!sr.querySelector('.ok') });
        if (w.s.step === 'done') w.__doneAt ??= performance.now();
        if (log.length < 6000 && !(w.__doneAt && performance.now() - w.__doneAt > 2200)) requestAnimationFrame(loop); else window.__endDone = true; };
      requestAnimationFrame(loop);
    });
    await fund(SUP, 5_000_000n);
    // funding done: the supporter's own tap on Send to Acme starts the payment (two separate flows)
    await f.locator('#bk >> [data-act="send"]:not([disabled])').waitFor({ timeout: 15000 }).catch(() => {});
    await f.locator('#bk >> [data-act="send"]').click().catch(() => {});
    await p.locator('backd-support >> h2:has-text("Thank you for your support")').waitFor({ timeout: 30000 }).catch(() => {});
    await p.waitForFunction(() => window.__endDone, null, { timeout: 10000 }).catch(() => {});
    const end = await p.evaluate(() => window.__end);
    const i = end.findIndex(x => x.step === 'done'), last = end[i - 1], first = end[i], after = end.slice(i), still = after.filter(x => x.t - first.t < 1000), grow = after.map(x => x.card[3]);
    const fullRun = end.slice(0, i).filter(x => x.gfull);
    const same = (a, b, n = a.length) => !!a && !!b && a.slice(0, n).every((v, k) => Math.abs(v - b[k]) < .5);
    check(`${dev} ${scheme}: the glass fills to completely white and stays plain (no check of its own) before the thank-you`,
      i > 0 && fullRun.length > 5 && fullRun.every(x => x.lvl === 1 && !x.gtick) && !end.slice(0, i).some(x => x.gtick), JSON.stringify({ i, full: fullRun.length }));
    check(`${dev} ${scheme}: the thank-you's circle is drawn exactly over the full glass (same place and size, to the half pixel), with the price where it was`,
      same(first?.circle, last?.glass, 2) && Math.abs((first?.circle?.[2] ?? 0) - (last?.glass?.[2] ?? 0)) < .5 && same(first?.price, last?.fprice, 2), JSON.stringify({ glass: last?.glass, circle: first?.circle, fprice: last?.fprice, price: first?.price }));
    check(`${dev} ${scheme}: from then on the circle and the card stand still while the check draws in on it, and no other (popping) circle shows`,
      still.length > 30 && still.every(x => same(x.circle, first.circle) && same(x.card, last.card)) && after.at(-1).ctick && !after.some(x => x.pop),
      JSON.stringify({ frames: still.length, card: [last?.card, still.at(-1)?.card], circle: still.at(-1)?.circle }));
    const steps = grow.slice(1).map((v, k) => v - grow[k]);
    check(`${dev} ${scheme}: then the card makes room for the reminder box in one smooth ease (only ever growing, no jump), its bottom edge staying put`,
      grow.at(-1) - grow[0] > 20 && steps.every(v => v > -.5 && v < 16) && after.every(x => Math.abs(x.card[1] + x.card[3] - last.card[1] - last.card[3]) < .6) && await p.locator('.remind input').isVisible().catch(() => true),
      JSON.stringify({ grew: +(grow.at(-1) - grow[0]).toFixed(1), biggest: Math.max(...steps).toFixed(1) }));
    await shot(p, `${dev}-${scheme}-end-thank-you`);
    const lines = await p.evaluate(() => { const r = document.querySelector('backd-support').shadowRoot; return [r.querySelector('#bk-rt'), ...r.querySelectorAll('.rs span')].map(e => { const g = document.createRange(); g.selectNodeContents(e); return g.getClientRects().length; }); });
    check(`${dev} ${scheme}: each line of the reminder box fits on one line`, lines.length === 3 && lines.every(x => x === 1), lines.join());
    await p.context().close();
  }
  log(`  Coinbase browser calls seen: ${[...new Set(cdpSeen)].join(', ') || 'none'}`);
  await browser.close();
}

console.log = origLog;
chain.tokenBalance = realBalance;
await srv.close();
log(`\n${pass}/${pass + fail} passed`);
fs.writeFileSync('test/step18-never-stuck-log.txt', out.join('\n') + '\n');
process.exit(fail ? 1 : 0);
