// Pay by Card: a supporter with no crypto wallet pays with Apple Pay through Coinbase.
//
// How it works (US only, Coinbase's rules):
//   1. In the Support popup the supporter taps "Pay by Card". The popup shows Backd's card screen, a page
//      on Backd's own address inside the popup (/card/frame), because Coinbase only lets its sign-in and
//      Apple Pay run on addresses Backd registered with Coinbase, never on each developer's site.
//   2. Coinbase emails a code (Coinbase's own wallet sign-in, @coinbase/cdp-core). That gives the supporter
//      their own wallet, held by Coinbase for them. Backd never holds it, never sees a key, and never uses
//      Coinbase's "sign in with our login" or "let us sign for the user" options (custom auth, delegation).
//   3. Once signed in, the first time, a US mobile number gets a texted code (Coinbase's Verification API,
//      through Backd's server because it needs Backd's Coinbase key). No text goes to anyone not signed in
//      with the payment's email. The number is passed through, never saved by Backd: Backd keeps only a
//      hash of it and of who confirmed it, for 24 hours, so an order can only use a number its supporter confirmed.
//   4. Backd asks Coinbase for an order: USDC on Solana, delivered to THE SUPPORTER'S OWN WALLET (the one
//      Coinbase's sign-in proves is theirs), never to the developer or to Backd. Coinbase answers with its
//      Apple Pay button, shown in a short Backd tab (/card/pay) that closes itself after Face ID.
//   5. The supporter taps "Send to <app>": their wallet signs the usual Backd payment (fee-free path,
//      src/feecover.mjs) straight to the developer's wallet. Matching and unlock are unchanged.
//      That wallet has no SOL, so the fee-free path is the only way it can send: step 4 makes no order
//      (no card is charged) unless that path can be used for this payment right now.
//
// Switch: BACKD_CARD_CHECKOUT=on (default off). Test money only: on the real-money network it stays off,
// and every order is a Coinbase SANDBOX order (no card is charged, Coinbase sends no USDC). Because the
// sandbox moves nothing, a Backd devnet test wallet (BACKD_CARD_TEST_FUNDER_KEY) sends the same test USDC
// to the supporter's wallet once Coinbase says the sandbox order is done. Real money needs this file
// changed on purpose (see the "real money" notes below), never just a setting.
//
// Routes (same-origin only: called by Backd's own card screen, so no CORS and the Origin must be Backd's):
//   POST /v1/card/available            {}                                  -> {card} may the popup offer it here
//   POST /v1/card/start                {appId, reference, claim}           -> {amount, email, appName, projectId}
//   POST /v1/card/verify-sms           {..., accessToken, phone}           -> {verificationId}
//   POST /v1/card/verify-sms/submit    {..., accessToken, phone, verificationId, otpCode} -> {verificationId, expiresAt}
//   POST /v1/card/order                {..., accessToken, phone, smsVerificationId} -> {orderId, link}, {ready} or {orderId, paid}
//                                      (+ rehearsal: true, test money in the demo app only: {orderId, paid, rehearsal}; see "rehearsal")
//   POST /v1/card/order-status         {..., orderId}                      -> {status}
//   POST /v1/card/waiting              {accessToken, [appId, reference, claim]} -> {held, record}  what waits in their wallet
//   POST /v1/card/resume               {accessToken, [appId, reference, claim]} -> {same} or {appId, reference, claim, appName, amount}
//   POST /v1/card/kept                 {accessToken}                       -> {ok}  they took the wallet with them
//   POST /v1/card/wallet-info          {}                                  -> {projectId}  for your-backd.example.com/wallet
//   GET  /wallet                                                           -> the page the reminder email links to
//   GET  /card/frame, /card/frame.js, /card/pay, /card/pay.js             -> the two pages
//   GET  /.well-known/apple-developer-merchantid-domain-association     -> Coinbase's domain file (BACKD_CARD_DOMAIN_FILE)
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { address, isAddress, pipe, createTransactionMessage, setTransactionMessageFeePayerSigner, setTransactionMessageLifetimeUsingBlockhash,
  appendTransactionMessageInstructions, signTransactionMessageWithSigners, getBase64EncodedWireTransaction, createKeyPairSignerFromBytes, getBase58Encoder } from '@solana/kit';
import { getTransferCheckedInstruction, getCreateAssociatedTokenIdempotentInstruction } from '@solana-program/token';
import { NETWORK, USDC_MINT, USDC_DECIMALS, chain, usdcAccountOf } from './solana.mjs';
import { toMicro } from './records.mjs';
import { AccessError, loadSecret } from './access.mjs';
import { now, overLimit, peekLimit, usingRedis, lockOnce, unlock, kvGet, kvSet, securityEvent, sql } from './store.mjs';
import { cdpKey } from './x402.mjs';
import { coverAvailable } from './feecover.mjs';
import { createRequest } from './matching.mjs';
import { developerByAppId, minOf } from './access.mjs';
import { refuseSanctioned } from './sanctions.mjs';
import { UNSENT_RECORDS, noteOrder, notePaid, noteKept, waitingFor, moveTo, sweepUnsent } from './cardunsent.mjs';
import { DEMO_APP_ID } from './demo.mjs';
import { ensureWebhook } from './cardwebhook.mjs';
import { SITE_URL } from '../site.config.mjs';
import * as SITE from '../site.config.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CARD_DIR = path.join(HERE, 'card');
const sha = x => crypto.createHash('sha256').update(String(x)).digest('hex');
// Keyed with Backd's secret: a phone number or email has too few possibilities for a plain hash to hide it.
const keyed = async x => crypto.createHmac('sha256', await loadSecret()).update(String(x)).digest('hex');

// Coinbase project (public id, safe in the browser): Backd's Coinbase Developer Platform project.
export const CDP_PROJECT_ID = () => String(process.env.BACKD_CDP_PROJECT_ID || SITE.CDP_PROJECT_ID || '').trim(); // site.config.mjs
export const CDP_API = 'https://api.cdp.coinbase.com';
// Coinbase's legal pages the supporter agrees to on the card screen (named in the order API's docs).
export const COINBASE_TERMS = { guest: 'https://www.coinbase.com/legal/guest-checkout/us', user: 'https://www.coinbase.com/legal/user_agreement', privacy: 'https://www.coinbase.com/legal/privacy' };
export const SANDBOX_ORDER_PHONE = '+12345678901'; // Coinbase's example for sandbox orders (headless-onramp overview, "Testing")
// Sandbox orders take "any random US phone number in valid format" (same docs). Coinbase counts its per-person
// limits (15 orders ever, 10 a day, a weekly amount) on sandbox orders too, so one shared example number ran every
// tester into "limit reached" (2026-12-09), and a number kept per supporter still did (the same
// evening). So every sandbox order gets a brand-new made-up number in the example's area code: never used on a
// real order, and never anyone's confirmed number.
export const freshSandboxPhone = () => `+1234${crypto.randomInt(2000000, 10000000)}`;
// Where Apple Pay may run inside the popup itself: Backd's own pages (Apple checks the address of the whole page,
// and only Backd's is registered with Coinbase). On a developer's site the Apple Pay step stays a short Backd tab.
export const APPLE_PAY_HOSTS = () => String(process.env.BACKD_CARD_INPOPUP_HOSTS || (SITE.CARD_INPOPUP_HOSTS || []).join(',')).split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
export const ORDER_TIMEOUT_MS = 15 * 60e3; // Coinbase leaves unfinished orders "processing" for ever: Backd stops waiting
export const CARD_MIN_USD = 2;             // Coinbase's own minimum applies too (about $2-5); it answers plainly if higher
export const CARD_PER_HOUR = 300;          // every card route together, per caller IP (the screen asks every 5 s while Apple Pay is open: 180 in 15 minutes)
export const SMS_PER_HOUR = 6, SMS_PER_NUMBER_HOUR = 4, SMS_PER_PERSON_HOUR = 4, ORDERS_PER_HOUR = 10, ORDERS_PER_PERSON_HOUR = 6;
export const SMS_ALL_HOUR = 60;            // every texted code Backd asks Coinbase for, all supporters together
export const SMS_TRIES_PER_CODE = 5;       // tries at one texted code (a 6-digit code can't be guessed in 5)
export const SMS_ASK_SECONDS = 20 * 60;    // how long Backd remembers who asked for a texted code, and for which number
export const STARTS_PER_EMAIL_HOUR = 12;   // card screens opened per email (each one has Coinbase email a code)
export const CARD_TEST_MAX_USD = 20;       // test money: a card payment goes up to $20, every demo amount (2026-12-09; Backd's test wallet sends that much)
// How long a confirmed mobile counts for a card payment: the same 24 hours the card screen remembers it
// (Coinbase itself allows 60 days). Backd keeps only hashes of who and which number, never the number.
export const PHONE_OK_SECONDS = 24 * 3600;
// Coinbase's Apple Pay button is only ever opened from Coinbase's own address.
export const coinbaseLink = l => { try { const u = new URL(String(l)); return u.protocol === 'https:' && (u.hostname === 'coinbase.com' || u.hostname.endsWith('.coinbase.com')) && !u.username && !u.password ? u : null; } catch { return null; } };

// ---------- the switch ----------
// On only when asked for, on test money, with Backd's Coinbase key set. Anything missing: the popup
// stays exactly as it is today (wallets only).
export function cardStatus() {
  const asked = String(process.env.BACKD_CARD_CHECKOUT || '').trim().toLowerCase() === 'on';
  if (!asked) return { on: false, why: 'BACKD_CARD_CHECKOUT is not on' };
  if (!NETWORK.testMoney) return { on: false, why: 'card checkout runs on test money only for now' }; // real money: a deliberate code change
  const { keyId, keySecret } = cdpKey();
  if (!keyId || !keySecret) return { on: false, why: 'CDP_API_KEY_ID and CDP_API_KEY_SECRET are not set' };
  if (!CDP_PROJECT_ID()) return { on: false, why: 'BACKD_CDP_PROJECT_ID is not set' };
  if (!pagesBuilt()) return { on: false, why: 'the card pages are not built: run npm run build:card' };
  return { on: true, sandbox: true, testFunder: !!funderKeyText() };
}
// The card pages' scripts (frame.js, pay.js) are built from src/card/*-src.mjs (tools/build-card.mjs); copies run
// elsewhere build them at install. Checked once.
let built;
const pagesBuilt = () => built ??= ['frame.js', 'pay.js'].every(f => fs.existsSync(path.join(CARD_DIR, f)));
const off = () => new AccessError('not_found', 'Not found', 404);
const SANDBOX = () => true; // always while test money (cardStatus refuses otherwise)

// ---------- Coinbase's API (server side, Backd's secret key; swappable in tests) ----------
async function coinbaseFetch(method, apiPath, body) {
  const { keyId, keySecret } = cdpKey();
  const { generateJwt } = await import('@coinbase/cdp-sdk/auth');
  const u = new URL(CDP_API + apiPath);
  const jwt = await generateJwt({ apiKeyId: keyId, apiKeySecret: keySecret, requestMethod: method, requestHost: u.host, requestPath: u.pathname });
  const r = await fetch(u, { method, headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15_000) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, body: j };
}
let coinbase = coinbaseFetch;
export const _setCoinbase = f => { coinbase = f ?? coinbaseFetch; };
// Coinbase's answer, or a plain error. Never logs what was sent (it can hold a phone number or email).
async function cb(method, apiPath, body, what) {
  const r = await cbRaw(method, apiPath, body, what);
  if (r.status >= 200 && r.status < 300) return r.body;
  throw refused(r, what);
}
async function cbRaw(method, apiPath, body, what) {
  try { return await coinbase(method, apiPath, body); }
  catch (e) { console.log(`card: Coinbase ${what} did not answer (${e.name})`); throw new AccessError('coinbase_unavailable', 'Coinbase is not answering right now. Nothing was charged. Try again in a minute.', 503); }
}
const typeOf = r => String(r.body?.errorType ?? r.status);
function refused(r, what) {
  const type = typeOf(r);
  console.log(`card: Coinbase ${what} refused: ${type}: ${masked(r.body?.errorMessage)}`);
  const e = coinbaseError(type, r.status, r.body?.errorMessage);
  // test money only: Coinbase's own error type after the message, so a screenshot says exactly which limit or check
  if (SANDBOX() && /^[A-Za-z0-9_]{3,80}$/.test(type)) e.message += ` (Coinbase: ${type})`;
  return e;
}
// ---------- sandbox orders (test money only) ----------
// Coinbase's sandbox refuses any order above $5 with "guest_transaction_limit" ("would exceed the user's weekly
// guest onramp transaction limit"), whoever the person is. Found 2026-12-10 by test orders for brand-new made-up
// people (new number, @sandbox.test email, new partner reference, unused wallet address): $2, $4, $5 taken; $5.50,
// $6, $10 refused, with or without the caller's address, as a quote too. That is why it began when test cards
// went from $5 to $20. So on test money Coinbase's order is for at most $5; Backd's test wallet still
// sends the payment's full amount of test USDC (deliverTest), so the rest of the flow is the real one.
// Real money: orders are always the full amount (the sandbox cap never applies).
export const SANDBOX_ORDER_MAX_USD = 5;
const sandboxAmount = amount => String(Math.min(Number(amount), SANDBOX_ORDER_MAX_USD));
async function sandboxOrder(order) {
  const r = await cbRaw('POST', '/platform/v2/onramp/orders', { ...order, phoneNumber: freshSandboxPhone() }, 'order');
  if (r.status >= 200 && r.status < 300) return r.body;
  const e = refused(r, 'order');
  if (e.code === 'coinbase_limit') { e.code = 'coinbase_test_limit'; e.message = `Coinbase's test system didn't take this test order. Nothing was charged.${codeOf(r)}`; }
  throw e;
}
const codeOf = r => /^[A-Za-z0-9_]{3,80}$/.test(typeOf(r)) ? ` (Coinbase: ${typeOf(r)})` : '';
// Coinbase's own words for the log, with anything like an email or a number blanked out.
const masked = m => String(m ?? '').slice(0, 160).replace(/\S+@\S+/g, '[email]').replace(/\+?\d[\d\s().-]{5,}\d/g, '[number]');
// Coinbase's error types in plain words (headless-onramp overview, "Errors"); anything else is passed on
// briefly. Its message is short and has no personal details.
export function coinbaseError(type, status, message) {
  const t = `${type} ${message ?? ''}`.toLowerCase();
  const say = (code, msg, st = 400) => new AccessError(code, msg, st);
  if (t.includes('otp') || t.includes('invalid_code') || t.includes('verification_code')) return say('bad_code', 'That code didn\'t work. Check the newest text and try again.');
  if (t.includes('phone')) return say('bad_phone', 'Coinbase needs a US mobile number (not a VoIP or landline number).');
  if (t.includes('limit')) return say('coinbase_limit', 'Coinbase\'s limit for card payments is reached for this person. Pay from a wallet instead, or try again later.');
  if (t.includes('region') || t.includes('country') || t.includes('unsupported_location')) return say('not_available', 'Paying by card through Coinbase is available in the US only.');
  if (t.includes('amount') || t.includes('minimum')) return say('bad_amount', 'Coinbase can\'t take a card payment of this size. Try a larger amount, or pay from a wallet.');
  if (status === 401 || status === 403) return say('coinbase_unavailable', 'Paying by card isn\'t switched on with Coinbase yet. Pay from a wallet for now.', 503);
  if (status === 429) return say('slow_down', 'Too many tries. Wait a minute and try again.', 429);
  return say('coinbase_refused', 'Coinbase couldn\'t start the card payment. Nothing was charged. Try again, or pay from a wallet.', status >= 500 ? 503 : 400);
}

// ---------- the devnet stand-in for Coinbase's delivery (test money only) ----------
const funderKeyText = () => String(process.env.BACKD_CARD_TEST_FUNDER_KEY || '').trim();
let funder = null;
async function testFunder() {
  if (!NETWORK.testMoney) throw new Error('test funder refused: not on test money');
  if (!funderKeyText()) return null;
  return (funder ??= Promise.resolve().then(() => createKeyPairSignerFromBytes(funderKeyBytes(funderKeyText())))
    .catch(e => { funder = null; throw Object.assign(new Error(e?.keyShape || 'its 64 numbers don\'t form a Solana key pair'), { keyShape: e?.keyShape || 'its 64 numbers don\'t form a Solana key pair' }); }));
}
// The test wallet key as pasted into Vercel: 64 numbers ([1,2,...] as Solana's tools save it, with or without
// the brackets, quotes, spaces or line breaks), or the same key written in base58. Anything else: a plain
// description of what was found (how many numbers), never the key itself.
export function funderKeyBytes(text) {
  const s = String(text ?? '').trim().replace(/^['"`]+|['"`]+$/g, '').trim();
  const bad = shape => { throw Object.assign(new Error(shape), { keyShape: shape }); };
  if (/^[\d,\s\[\]]+$/.test(s)) {
    const nums = s.replace(/[\[\]]/g, ' ').split(/[\s,]+/).filter(Boolean).map(Number);
    if (nums.length !== 64) bad(`it holds ${nums.length} numbers, not 64`);
    if (!nums.every(n => Number.isInteger(n) && n >= 0 && n <= 255)) bad('a number in it is out of range (0-255)');
    return Uint8Array.from(nums);
  }
  if (/^[1-9A-HJ-NP-Za-km-z]{80,90}$/.test(s)) {
    const b = getBase58Encoder().encode(s);
    if (b.length !== 64) bad('it is base58 but not a 64-byte key');
    return Uint8Array.from(b);
  }
  return bad(`it is neither 64 numbers nor a base58 key (${s.length} characters)`);

}
// Sends `units` test USDC from Backd's devnet test wallet to the supporter's own wallet (creating its USDC
// account if needed: the test wallet pays that rent too). Returns the signature, or null without a funder.
let sendTestUsdc = async (to, units) => {
  const from = await testFunder();
  if (!from) return null;
  const owner = address(to), [src, dst] = await Promise.all([usdcAccountOf(from.address), usdcAccountOf(owner)]);
  const bh = await chain.latestBlockhash();
  const msg = pipe(createTransactionMessage({ version: 'legacy' }), m => setTransactionMessageFeePayerSigner(from, m),
    m => setTransactionMessageLifetimeUsingBlockhash(bh, m),
    m => appendTransactionMessageInstructions([
      getCreateAssociatedTokenIdempotentInstruction({ payer: from, ata: dst, owner, mint: USDC_MINT }),
      getTransferCheckedInstruction({ source: src, mint: USDC_MINT, destination: dst, authority: from, amount: units, decimals: USDC_DECIMALS }),
    ], m));
  return chain.sendRaw(getBase64EncodedWireTransaction(await signTransactionMessageWithSigners(msg)));
};
export const _setTestUsdc = f => { sendTestUsdc = f; };
// Sandbox: Coinbase moves nothing, so once Coinbase says an order is done, Backd's devnet test wallet sends
// that order's test USDC, once per order. Returns false without a test wallet, true once sent (or already).
async function deliverTest(id, wallet, units) {
  if (!SANDBOX()) return true; // real money: Coinbase sends the USDC itself
  if (await kvGet(`card:sent:${id}`)) return true;
  if (!(await lockOnce(`card:deliver:${id}`, 120))) return true; // another check is sending it right now
  try {
    const sig = await sendTestUsdc(wallet, units);
    if (!sig) { await unlock(`card:deliver:${id}`); return false; }
    await kvSet(`card:sent:${id}`, { sig, at: now() }, 3 * 3600);
    return true;
  } catch (e) { await unlock(`card:deliver:${id}`); throw e; }
}
// ---------- rehearsal: everything after Apple Pay, on test money, in the demo app only ----------
// Before Coinbase approves Backd, its Apple Pay button can't finish on your-backd.example.com (the domain file comes at
// onboarding), so nobody could see the steps after Apple Pay on a real phone. A rehearsal order stands in for
// ONE thing only, Coinbase saying "the card payment is done": Backd makes no Coinbase order and no card is
// involved. Everything after it is the real path: Backd's devnet test wallet sends the test USDC (as for every
// sandbox order), the supporter's own Coinbase wallet signs the fee-free payment, the waiting screen, the
// reminder, key export. Refused unless ALL hold: test money, the card switch on in sandbox with the test wallet
// set, the demo app (app_demo, a made-up app that exists only on test money), the screen asked for it
// (#backd-card-rehearsal on the page address), and the limits below. Real money: refused here, and the whole
// card feature is off (cardStatus). Never shown to anyone who didn't add that address part themselves.
export const REHEARSAL_PREFIX = 'rehearsal-';
// Per person: 6 an hour (was 3 until 2026-12-10, when the owner, testing honestly a few times in a row, ran out).
export const REHEARSALS_PER_HOUR = 10, REHEARSALS_PER_DAY = 30, REHEARSALS_PER_PERSON_HOUR = 6;
// Every stand-in request from one address counts here (refused ones too), in place of the card order limit, so tries
// stay bounded per address before Coinbase is asked who is signed in.
export const REHEARSAL_TRIES_PER_IP_HOUR = 20;
// Hourly limits count in clock hours (src/store.mjs overLimit), so a refusal can say when the next hour starts.
export const minutesToNextHour = () => Math.max(1, Math.ceil((3600 - (now() / 1e3) % 3600) / 60));
export const tooMany = (paying = true) => { const m = minutesToNextHour(), when = `Try again in ${m} minute${m === 1 ? '' : 's'}`;
  return new AccessError('slow_down', paying ? `Too many tries for now. Nothing was charged. ${when}, or pay from a wallet.` : `Too many tries for now. ${when}.`, 429); };
// The test wallet stands in for Coinbase for every sandbox order too (anyone's, incl. a reviewer's), so a
// rehearsal only runs while it keeps this much test USDC beyond the rehearsal's own amount, and enough SOL
// for its sends. A finished rehearsal pays the USDC back to the demo app's wallet (the same test wallet);
// one left unsent holds it until the supporter sends it on, so strangers can't run it dry.
export const REHEARSAL_RESERVE_USD = 5;
export const REHEARSAL_MIN_SOL = 10_000_000n; // 0.01 SOL: new USDC accounts' rent and fees
// The test wallet's public address and holdings, or why they can't be read. Never says anything about the
// key itself (a JSON error message would quote part of it).
export async function testWalletState() {
  let f;
  try { f = await testFunder(); } catch (e) { return { ok: false, why: `the test wallet key in BACKD_CARD_TEST_FUNDER_KEY can't be read: ${e?.keyShape || 'unknown problem'}` }; }
  if (!f) return { ok: false, why: 'BACKD_CARD_TEST_FUNDER_KEY is not set' };
  try {
    const [usdc, sol] = await Promise.all([usdcHeld(f.address), chain.solBalance(f.address)]);
    return { ok: true, address: String(f.address), usdc, sol };
  } catch (e) { return { ok: false, address: String(f.address), why: `Solana didn't answer (${e?.name || 'error'})` }; }
}
let funderHoldings = testWalletState;
export const _setFunderHoldings = f => { funderHoldings = f; };
const fmtUnits = (u, d) => (Number(u) / 10 ** d).toFixed(d === 9 ? 4 : 2);
const fmtUsd = a => { const n = Number(a); return Number.isInteger(n) ? String(n) : n.toFixed(2); };
export const testWalletLine = w => w.ok ? `${w.address}: ${fmtUnits(w.usdc, USDC_DECIMALS)} test USDC, ${fmtUnits(w.sol, 9)} SOL` : w.why;
// The largest test card payment (whole dollars) the test wallet can stand in for right now, keeping the reserve: 0 when
// it can't be read or is short of SOL. A tester 2026-12-10 got stuck at $20 with 16.10 test USDC (needs 25): the paused
// sheet now says what still works, and /health flags the wallet as low before anyone hits it (morning brief).
export const rehearsalRoomUsd = w => !w?.ok || w.sol < REHEARSAL_MIN_SOL ? 0
  : Math.max(0, Math.floor(Number(w.usdc - unitsOf(REHEARSAL_RESERVE_USD)) / 10 ** USDC_DECIMALS));
// /health: low = it can't cover the largest test card payment, or its SOL is down to a few dozen sends.
export const testWalletLow = w => !w?.ok || rehearsalRoomUsd(w) < CARD_TEST_MAX_USD || w.sol < 2n * REHEARSAL_MIN_SOL;
export function rehearsalRefusal(appId) {
  if (!NETWORK.testMoney) return 'real money: no rehearsal';
  const st = cardStatus();
  if (!st.on || !st.sandbox) return 'card checkout is off';
  if (!st.testFunder) return 'Backd\'s test wallet is not set';
  if (appId !== DEMO_APP_ID) return 'rehearsal runs in the demo app only';
  if (process.env.VERCEL && !usingRedis()) return 'rehearsal limits need Redis'; // hosted: one shared count, never per instance
  return null;
}
export const isRehearsal = id => String(id ?? '').startsWith(REHEARSAL_PREFIX);
const rehearsalKey = id => `card:rehearsal:${id}`;
// A rehearsal order is "done" only if Backd made it (its record), on test money. Anything else: unknown.
export async function rehearsalState(id) {
  if (!NETWORK.testMoney || !SANDBOX()) throw new Error('rehearsal refused: not on test money');
  return (await kvGet(rehearsalKey(id)))?.app === DEMO_APP_ID ? 'COMPLETED' : 'UNKNOWN';
}

// What Coinbase says about an order: COMPLETED, FAILED, or its other status. Throws if Coinbase can't say.
const orderState = async id => {
  if (isRehearsal(id)) return rehearsalState(id);
  const { order } = await cb('GET', `/platform/v2/onramp/orders/${encodeURIComponent(id)}`, null, 'order status');
  const st = String(order?.status ?? '');
  return st.endsWith('COMPLETED') ? 'COMPLETED' : st.endsWith('FAILED') ? 'FAILED' : st;
};
// "Paid, not sent" records (src/cardunsent.mjs): checked by the daily sweep, and at most every 5 minutes
// when someone opens a card screen, so a reminder goes out soon after it is due when there is card traffic.
export async function cardSweep(log = console.log) {
  if (!cardStatus().on) return { off: true };
  // Coinbase's webhook (the server-side "paid" signal): made once by Backd itself if not set up yet.
  await ensureWebhook({ coinbase: (m, p, b) => coinbase(m, p, b), url: String(process.env.BACKD_PUBLIC_URL || SITE_URL).replace(/\/$/, ''), log }).catch(e => log('card: webhook setup failed:', e.message));
  if (!UNSENT_RECORDS) return { off: true };
  return sweepUnsent({
    orderStatus: orderState,
    delivered: (id, wallet, units) => deliverTest(id, wallet, units),
    held: wallet => usdcHeld(wallet),
    appName: async appId => (await developerByAppId(appId))?.name,
  }, log);
}
const maybeSweep = async () => { if (UNSENT_RECORDS && await lockOnce('card:unsentsweep', 300).catch(() => false)) await cardSweep().catch(e => console.log('card: sweep failed:', e.message)); };

// ---------- one paid order per supporter: any payment link, any device ----------
// An earlier fix stopped a second order on the SAME payment link while a paid order's USDC is on its way. A supporter could
// still be asked to pay again from a NEW link (popup closed and opened again, page reloaded) or a second device,
// because only that browser knew Apple Pay had said "paid". Now Backd's server keeps, per supporter (a hash of
// their Coinbase user id), their orders of the last hour, and a "paid" signal per order from any of:
//   - Coinbase's webhook (src/cardwebhook.mjs, signature checked): "onramp.transaction.updated" with PROCESSING
//     comes "after user has authenticated and committed payment"; success = COMPLETED; failed = FAILED
//     (Coinbase docs: headless-onramp overview "Tracking transactions"; webhooks/onramp: an order never paid
//     gets "created" and no later event);
//   - the supporter's own card screen, when Coinbase's Apple Pay says commit_success (POST /v1/card/paid). It can
//     only hold back that supporter's own next card order for a while, never unlock or send anything;
//   - Coinbase's order status COMPLETED (as before; "processing" alone is still not taken as paid).
// While one of their orders is paid and its USDC hasn't landed (and wasn't sent on), no new order is made for them:
// the same link waits for it; any other link or device is told it is on its way, no card asked.
// Each hold ends PAID_HOLD_MS after the order or its latest signal, or when Coinbase says the order FAILED.
export const PAID_HOLD_MS = ORDER_TIMEOUT_MS;
export const USER_ORDERS_KEEP_S = 3600, USER_ORDERS_MAX = 10, USER_ORDERS_CHECKED = 3;
const userOrdersKey = userId => `card:userorders:${sha('backd-card-user:' + userId)}`;
const signalKey = id => `card:signal:${id}`;
const SIGNALS = ['COMMITTED', 'PROCESSING', 'COMPLETED', 'FAILED'];
// A paid signal for one of Backd's own orders. COMPLETED and FAILED are final: a late PROCESSING never undoes them.
export async function noteSignal(orderId, status) {
  if (!SIGNALS.includes(status) || !/^[A-Za-z0-9-]{8,80}$/.test(String(orderId ?? ''))) return false;
  if (!(await kvGet(`card:order:${orderId}`))) return false; // not an order Backd made (or long gone): ignored
  const cur = await kvGet(signalKey(orderId));
  if (cur && (cur.status === 'COMPLETED' || cur.status === 'FAILED')) return true;
  if (cur && status === 'COMMITTED' && cur.status === 'PROCESSING') return true; // Coinbase's own word stays
  await kvSet(signalKey(orderId), { status, at: now() }, 3 * 3600);
  return true;
}
// Coinbase's webhook (src/cardwebhook.mjs, signature already checked): noted only for Backd's own orders, and only
// when the order went to the wallet Backd asked for.
export async function noteWebhook(orderId, status, wallet) {
  const mine = /^[A-Za-z0-9-]{8,80}$/.test(String(orderId ?? '')) ? await kvGet(`card:order:${orderId}`) : null;
  if (!mine || (wallet && wallet !== mine.wallet)) return false;
  return noteSignal(orderId, status);
}
async function rememberOrder(userId, o) {
  const k = userOrdersKey(userId);
  const list = ((await kvGet(k)) ?? []).filter(x => now() - x.at < USER_ORDERS_KEEP_S * 1e3 && x.orderId !== o.orderId).slice(-(USER_ORDERS_MAX - 1));
  await kvSet(k, [...list, o], USER_ORDERS_KEEP_S);
}
const linkPaid = async ref => (await sql('select status from pay_links where reference = $1', [String(ref ?? '')]).catch(() => []))[0]?.status === 'paid';
// Is this earlier order paid, with its USDC not yet landed or sent on? held: what their wallet holds now.
// The order (with Coinbase's status, st) when it is; false when it isn't or nothing says it was paid.
async function onItsWay(o, held) {
  const sig = await kvGet(signalKey(o.orderId));
  if (sig?.status === 'FAILED') return false;
  if (now() - Math.max(o.at, sig?.at ?? 0) > PAID_HOLD_MS) return false;
  const st = await orderState(o.orderId).catch(() => null); // Coinbase can't say: the signal alone decides
  if (st === 'FAILED') return false;
  const done = st === 'COMPLETED' || sig?.status === 'COMPLETED';
  if (!done && !sig) return false;                    // no sign it was paid ("processing" alone can be abandoned)
  if (done && held >= unitsOf(o.amount)) return false; // landed: the wallet holds it (the Send step takes it from there)
  if (await linkPaid(o.reference)) return false;      // already sent on to the app
  return { ...o, st };
}
// The newest of this supporter's paid orders whose USDC is still on its way, if any (a few looked at, newest first).
async function paidOnItsWay(userId, extra, held) {
  const list = (await kvGet(userOrdersKey(userId))) ?? [];
  const all = extra && !list.some(x => x.orderId === extra.orderId) ? [...list, extra] : list;
  const recent = all.filter(x => now() - x.at < USER_ORDERS_KEEP_S * 1e3).sort((a, b) => b.at - a.at).slice(0, USER_ORDERS_CHECKED);
  for (const o of recent) { const w = await onItsWay(o, held); if (w) return w; }
  return null;
}

// ---------- helpers ----------
const unitsOf = amount => BigInt(Math.round(Number(amount) * 10 ** USDC_DECIMALS));
const usdcHeld = async owner => chain.tokenBalance(await usdcAccountOf(owner));
// "+1" and ten digits. Sandbox numbers start +1000, so the area code isn't checked here (Coinbase checks it).
export function usPhone(raw) {
  let d = String(raw ?? '').replace(/[^\d]/g, '');
  if (d.length === 11 && d.startsWith('1')) d = d.slice(1);
  if (d.length !== 10) throw new AccessError('bad_phone', 'Enter a 10-digit US mobile number');
  return `+1${d}`;
}
const VERIFICATION_RE = /^onramp_verification_[0-9a-f-]{36}$/;
// The supporter, as Coinbase's sign-in proves them: Coinbase checks the token Backd was handed and says
// who it belongs to. Backd takes the email and wallet address from Coinbase's answer, never from the browser.
async function endUserOf(accessToken) {
  if (typeof accessToken !== 'string' || accessToken.length < 20 || accessToken.length > 8000) throw new AccessError('signed_out', 'Sign in again with the email code', 401);
  let r;
  try { r = await coinbase('POST', '/platform/v2/end-users/auth/validate-token', { accessToken }); }
  catch (e) { console.log(`card: Coinbase sign-in check did not answer (${e.name})`); throw new AccessError('coinbase_unavailable', 'Coinbase is not answering right now. Nothing was charged. Try again in a minute.', 503); }
  // Coinbase refuses an expired or made-up token with a 4xx: the supporter signs in again.
  if (r.status >= 400 && r.status < 500 && r.status !== 429) throw new AccessError('signed_out', 'Sign in again with the email code', 401);
  if (r.status < 200 || r.status >= 300) throw coinbaseError(String(r.body?.errorType ?? r.status), r.status, r.body?.errorMessage);
  const u = r.body;
  const methods = Array.isArray(u?.authenticationMethods) ? u.authenticationMethods : Object.entries(u?.authenticationMethods ?? {}).map(([type, m]) => ({ type, ...m }));
  const email = methods.find(m => m?.type === 'email' && m.email)?.email;
  const sol = u?.solanaAccountObjects?.[0]?.address ?? u?.solanaAccounts?.[0];
  if (!u?.userId || !email) throw new AccessError('signed_out', 'Sign in again with the email code', 401);
  if (!sol || !isAddress(String(sol))) throw new AccessError('no_wallet', 'Your Coinbase wallet isn\'t ready yet. Close this and tap Pay by Card again.', 409);
  return { userId: String(u.userId), email: String(email).trim().toLowerCase(), wallet: String(sol) };
}

// ---------- routes ----------
// deps from the server: ownRequest (the link this browser made, checked with its claim), callerIp
export function cardRoutes({ ownRequest, callerIp }) {
  // An open payment link of this browser, with an amount card can take.
  const openLink = async b => {
    const { dev, req } = await ownRequest(b);
    if (req.status !== 'pending' || now() > req.expiresAt) throw new AccessError('not_pending', 'This payment is no longer open. Start again');
    if (!req.amountAsked) throw new AccessError('no_amount', 'Pick an amount first');
    if (Number(req.amountAsked) < CARD_MIN_USD) throw new AccessError('bad_amount', `Paying by card starts at $${CARD_MIN_USD}. Pick a larger amount, or pay from a wallet.`);
    if (SANDBOX() && Number(req.amountAsked) > CARD_TEST_MAX_USD) throw new AccessError('bad_amount', `While Backd is on test money, paying by card goes up to $${CARD_TEST_MAX_USD}. Pick a smaller amount, or pay from a wallet.`);
    return { dev, req };
  };
  // The supporter's Coinbase sign-in, checked with Coinbase, and it must be the email this payment was
  // started with (Supporter access goes to it). Needed before any text code or order (Coinbase: "require user
  // authentication before creating onramp sessions").
  const signedIn = async (b, req) => {
    const who = await endUserOf(b.accessToken);
    if (who.email !== String(req.email).trim().toLowerCase()) throw new AccessError('other_email', 'Sign in with the email you started with', 403);
    return who;
  };
  // The signed-in supporter, from the popup (this payment's email, its link) or from your-backd.example.com/wallet (no link).
  const walletOwner = async b => {
    if (b.appId == null && b.reference == null) return { who: await endUserOf(b.accessToken), req: null };
    const { req } = await ownRequest(b);
    return { who: await signedIn(b, req), req };
  };
  const phoneKey = id => `card:phoneok:${sha('backd-sms:' + id)}`;
  // Who asked for a texted code, and for which number (keyed hashes only): the code can then only confirm
  // that number for that same Coinbase sign-in, whatever Coinbase itself ties the code to.
  const askKey = id => `card:smsask:${sha('backd-sms:' + id)}`;
  const phoneMark = async (who, phone) => ({ u: await keyed('backd-card:' + who.userId), p: await keyed('backd-phone:' + phone) });
  const limit = async (key, max, paying = true) => { if (await overLimit(key, max, 3600)) throw tooMany(paying); };
  // The rehearsal order (see "rehearsal" above): reached only after every check a real order has passed
  // (open link, Coinbase sign-in of this email, own wallet, Send usable, confirmed mobile). No Coinbase order
  // is made and nothing is charged; the card screen then waits exactly as after Apple Pay says "paid".
  const rehearse = async (req, who, ip) => {
    const no = rehearsalRefusal(req.app);
    if (no) { await securityEvent('card_rehearsal_refused', ip, no).catch(() => {}); throw new AccessError('no_rehearsal', 'Rehearsal runs on test money in Backd\'s demo app only.', 403); }
    // All three limits are looked at before any is counted, so a refusal uses up none of them.
    const userKey = `cardrehearseuser:${sha(who.userId)}`;
    if (await peekLimit('cardrehearseday', REHEARSALS_PER_DAY, 86400)) throw new AccessError('slow_down', 'Enough rehearsals for today. Try again tomorrow.', 429);
    if (await peekLimit('cardrehearseall', REHEARSALS_PER_HOUR, 3600) || await peekLimit(userKey, REHEARSALS_PER_PERSON_HOUR, 3600)) throw tooMany();
    const has = await funderHoldings().catch(e => ({ ok: false, why: `check failed (${e?.name || 'error'})` }));
    if (!has?.ok) {
      console.log(`card: rehearsal paused: ${has?.why}`);
      throw new AccessError('test_wallet_unknown', 'Backd\'s test wallet can\'t be checked right now. Nothing was charged. Try again in a minute.', 503);
    }
    if (has.usdc < unitsOf(req.amountAsked) + unitsOf(REHEARSAL_RESERVE_USD) || has.sol < REHEARSAL_MIN_SOL) {
      console.log(`card: rehearsal paused, test wallet low: ${testWalletLine(has)}`);
      // The sheet shows this with one way out, Back (to the amounts and wallets): Confirm can't work until a top-up.
      const room = rehearsalRoomUsd(has);
      throw new AccessError('test_wallet_low', room >= CARD_MIN_USD
        ? `Backd's test wallet is low on test money, so it can't cover $${fmtUsd(req.amountAsked)} right now. Nothing was charged. Tap Back to pick $${room} or less, or pay from a wallet.`
        : 'Test payments are paused: Backd\'s test wallet needs a top-up. Nothing was charged. Tap Back to pay from a wallet instead.', 503);
    }
    await overLimit('cardrehearseday', REHEARSALS_PER_DAY, 86400); await overLimit('cardrehearseall', REHEARSALS_PER_HOUR, 3600); await overLimit(userKey, REHEARSALS_PER_PERSON_HOUR, 3600);
    const id = REHEARSAL_PREFIX + crypto.randomBytes(12).toString('hex');
    await kvSet(rehearsalKey(id), { app: req.app, at: now() }, 3 * 3600);
    await kvSet(`card:order:${id}`, { reference: req.reference, wallet: who.wallet, amount: req.amountAsked, at: now() }, 3 * 3600);
    await kvSet(`card:link:${sha('backd-ref:' + req.reference)}`, { orderId: id, at: now() }, 3600);
    // (not added to the supporter's order list: no card is involved, so there is nothing to charge twice; the same
    // link still waits for it, as for any order)
    await noteOrder({ orderId: id, email: who.email, wallet: who.wallet, app: req.app, reference: req.reference, amount: req.amountAsked });
    await securityEvent('card_rehearsal', ip, req.app).catch(() => {});
    console.log('card: rehearsal order (test money, demo app; no Coinbase order, no card)');
    return { orderId: id, paid: true, rehearsal: true };
  };
  const routes = {
    // The popup asks once, before showing the option. US visitors only (Vercel's country header); a tester
    // outside the US can add #backd-card-test to the page address (sandbox only: nothing real can happen).
    'POST /v1/card/available': async (b, httpReq) => {
      const st = cardStatus();
      if (!st.on) return { card: false };
      const country = String(httpReq.headers['x-vercel-ip-country'] ?? '').toUpperCase();
      return { min: CARD_MIN_USD, ...(st.sandbox ? { max: CARD_TEST_MAX_USD } : {}), card: country === 'US' || (b.test === true && st.sandbox) || (!country && !process.env.VERCEL && process.env.BACKD_CARD_US_CHECK !== '1'), sandbox: !!st.sandbox };
    },
    'POST /v1/card/start': async b => {
      const { dev, req } = await openLink(b);
      await limit(`cardstart:${await keyed('backd-email:' + String(req.email).trim().toLowerCase())}`, STARTS_PER_EMAIL_HOUR);
      await maybeSweep();
      return { amount: req.amountAsked, email: req.email, appName: dev.name, projectId: CDP_PROJECT_ID(), sandbox: SANDBOX(), terms: COINBASE_TERMS, reminders: UNSENT_RECORDS, applePayHosts: APPLE_PAY_HOSTS(),
        ...(SANDBOX() ? { testOrderMaxUsd: SANDBOX_ORDER_MAX_USD } : {}) }; // test money: Coinbase's sandbox order ceiling (the card screen holds room for that line)
    },
    'POST /v1/card/verify-sms': async (b, httpReq) => {
      const { req } = await openLink(b);
      const phone = usPhone(b.phone);
      await limit(`cardsms:${callerIp(httpReq)}`, SMS_PER_HOUR);
      const who = await signedIn(b, req); // no text is sent for anyone not signed in to Coinbase with this email
      await limit(`cardsmsuser:${sha(who.userId)}`, SMS_PER_PERSON_HOUR);
      await limit(`cardsmsto:${await keyed('backd-phone:' + phone)}`, SMS_PER_NUMBER_HOUR); // a keyed hash only: the number itself is never kept
      await limit('cardsmsall', SMS_ALL_HOUR);
      const r = await cb('POST', '/platform/v2/onramp/verifications', { channel: 'sms', destination: phone }, 'text code');
      if (!VERIFICATION_RE.test(String(r?.verificationId ?? ''))) throw new AccessError('coinbase_refused', 'Coinbase couldn\'t send the code. Try again in a minute.', 503);
      await kvSet(askKey(r.verificationId), await phoneMark(who, phone), SMS_ASK_SECONDS);
      return { verificationId: r.verificationId, expiresAt: r.otpExpiresAt };
    },
    'POST /v1/card/verify-sms/submit': async b => {
      const { req } = await openLink(b);
      if (!VERIFICATION_RE.test(String(b.verificationId ?? ''))) throw new AccessError('bad_code', 'Ask for a new code');
      if (!/^\d{6}$/.test(String(b.otpCode ?? ''))) throw new AccessError('bad_code', 'Enter the 6-digit code');
      const phone = usPhone(b.phone);
      const who = await signedIn(b, req);
      // Only the number this code was texted to, by the person who asked for it, and only a few tries per code.
      const asked = await kvGet(askKey(b.verificationId)), mark = await phoneMark(who, phone);
      if (!asked || asked.u !== mark.u || asked.p !== mark.p) throw new AccessError('bad_code', 'Ask for a new code');
      if (await overLimit(`cardsmstry:${sha(b.verificationId)}`, SMS_TRIES_PER_CODE, SMS_ASK_SECONDS)) throw new AccessError('slow_down', 'Too many tries for this code. Tap Send a new code', 429);
      const r = await cb('POST', `/platform/v2/onramp/verifications/${b.verificationId}/submit`, { otpCode: String(b.otpCode) }, 'text code check');
      const id = String(r?.verificationId ?? '');
      if (!VERIFICATION_RE.test(id)) throw new AccessError('bad_code', 'Ask for a new code');
      // Ties this confirmed number to this Coinbase sign-in, for 24 hours: an order can only use a number
      // its own supporter confirmed through Backd, and Backd, not the browser, says when. Hashes only.
      await kvSet(phoneKey(id), { ...mark, at: now() }, PHONE_OK_SECONDS);
      return { verificationId: id, expiresAt: r.verificationExpiresAt };
    },
    'POST /v1/card/order': async (b, httpReq) => {
      const { req } = await openLink(b);
      const ip = callerIp(httpReq);
      // A test-money stand-in (rehearsal: demo app, test money, the test link's Confirm) counts only toward its own
      // limits (see "rehearsal"), never toward the card order limits: a tester 2026-12-10 used up their hour of orders
      // by testing a few times in a row, because each run counted the Coinbase order AND each Confirm (even refused
      // ones). Anywhere else, rehearsal: true changes nothing here: it counts like any order (and is then refused).
      const standIn = b.rehearsal === true && !rehearsalRefusal(req.app);
      await (standIn ? limit(`cardrehearseip:${ip}`, REHEARSAL_TRIES_PER_IP_HOUR) : limit(`cardorder:${ip}`, ORDERS_PER_HOUR));
      const who = await signedIn(b, req);
      if (!standIn) await limit(`cardorderuser:${sha(who.userId)}`, ORDERS_PER_PERSON_HOUR);
      if (who.wallet === req.recipient) throw new AccessError('own_wallet', 'This wallet is the one this app\'s payments go to.');
      const units = unitsOf(req.amountAsked);
      // A Coinbase wallet holds no SOL, so "Send" works only the fee-free way (src/feecover.mjs). Asked
      // before anything is bought: if it can't be used right now (this month's or this app's allowance is
      // used up, the service is down, the app has no USDC account yet), no order is made and no card is charged.
      const [held, canSend] = await Promise.all([usdcHeld(who.wallet).catch(() => 0n), coverAvailable(req, who.wallet).catch(() => false)]);
      // Already holds enough USDC (an earlier purchase that wasn't sent yet): skip straight to Send.
      if (held >= units) return { ready: true };
      // One paid order per supporter (see "one paid order per supporter" above): while an earlier order of theirs is
      // paid and its USDC is on its way, this link waits for it, and any other link or device is told so. No new order.
      // One order being made at a time per supporter, so two screens tapping at once can't both get through.
      const busyKey = `card:ordering:${sha('backd-card-user:' + who.userId)}`;
      if (!(await lockOnce(busyKey, 30))) throw new AccessError('order_busy', 'Your card payment is being set up on another screen. Wait a moment, then try again. Nothing was charged.', 409);
      try { return await placeOrder(b, httpReq, req, who, ip, held, canSend); } finally { await unlock(busyKey).catch(() => {}); }
    },
    'POST /v1/card/paid': async b => {
      // The card screen says Coinbase's Apple Pay reported the payment started (commit_success). Only this link's own
      // order, and it only ever holds back this supporter's own next order (see "one paid order per supporter").
      const { req } = await ownRequest(b);
      const id = String(b.orderId ?? '');
      const mine = /^[A-Za-z0-9-]{8,80}$/.test(id) ? await kvGet(`card:order:${id}`) : null;
      if (!mine || mine.reference !== req.reference) throw new AccessError('unknown_order', 'Unknown order', 404);
      await noteSignal(id, 'COMMITTED');
      return { ok: true };
    },
  };
  async function placeOrder(b, httpReq, req, who, ip, held, canSend) {
      const linkKey = `card:link:${sha('backd-ref:' + req.reference)}`;
      const before = await kvGet(linkKey); // this link's last order (also covers orders made before the supporter list existed)
      const earlier = await paidOnItsWay(who.userId, before?.orderId ? { orderId: before.orderId, reference: req.reference, amount: req.amountAsked, at: before.at } : null, held);
      if (earlier) {
        if (earlier.reference === req.reference) { if (earlier.st === 'COMPLETED') await notePaid(earlier.orderId); return { orderId: earlier.orderId, paid: true }; }
        await securityEvent('card_second_order_held', ip, req.app).catch(() => {});
        throw new AccessError('card_on_its_way', 'Your card payment from a moment ago is still on its way to your Coinbase wallet, so you aren\'t asked to pay again. Nothing new was charged. Wait a minute, then tap Pay by Card again: it goes straight to Send.', 409);
      }
      if (!canSend) throw new AccessError('card_unavailable', 'Paying by card isn\'t available for this payment right now. Nothing was charged. Pay from a wallet, or try again later.', 503);
      const phone = usPhone(b.phone);
      const smsId = String(b.smsVerificationId ?? '');
      const ok = VERIFICATION_RE.test(smsId) ? await kvGet(phoneKey(smsId)) : null;
      const mark = await phoneMark(who, phone);
      if (!ok || ok.u !== mark.u || ok.p !== mark.p || now() - ok.at > PHONE_OK_SECONDS * 1000)
        throw new AccessError('verify_phone', 'Confirm your mobile number first');
      if (b.rehearsal === true) return rehearse(req, who, ip);
      const origin = new URL(String(httpReq.headers.origin));
      // Coinbase's two sandboxes disagree: its Verification API takes only +1000... test numbers, and its
      // order API refuses those as "not a valid number" (seen live 2026-12-09) while taking any well-formed
      // US number. So a sandbox order checked with a +1000 test number is sent with Coinbase's own example
      // number and no verification id. Sandbox only: never on a real order.
      const sandboxPhone = SANDBOX() && phone.startsWith('+1000');
      const order = {
        paymentMethod: 'GUEST_CHECKOUT_APPLE_PAY',
        purchaseCurrency: 'USDC', destinationNetwork: String(process.env.BACKD_CARD_NETWORK || 'solana'),
        destinationAddress: who.wallet,          // the supporter's own wallet, as Coinbase's sign-in says: nobody else's
        // they receive exactly the amount; Coinbase's fee is added on top and shown by Apple Pay. Test money: at most
        // $5 (Coinbase's sandbox ceiling, see sandboxOrder); Backd's test wallet sends the full amount.
        purchaseAmount: SANDBOX() ? sandboxAmount(req.amountAsked) : String(req.amountAsked),
        paymentCurrency: 'USD',
        email: who.email, phoneNumber: phone, ...(sandboxPhone ? {} : { smsVerificationId: smsId }), // sandbox: a made-up number per order (sandboxOrder)
        phoneNumberVerifiedAt: new Date(ok.at).toISOString(), // when Backd saw Coinbase confirm it, never the browser's word
        agreementAcceptedAt: new Date(now()).toISOString(), // the order is made right after the supporter continued past Coinbase's terms line: on Backd's own pages by confirming both codes under it, elsewhere by tapping Pay by Card under it
        // real money: drop "sandbox-" here, deliberately, together with the funder below
        partnerUserRef: `${SANDBOX() ? 'sandbox-' : ''}${sha('backd-card:' + who.userId).slice(0, 24)}`,
        partnerOrderRef: sha('backd-ref:' + req.reference).slice(0, 24),
        domain: origin.hostname, clientIp: ip,
      };
      const r = sandboxPhone ? await sandboxOrder(order) : await cb('POST', '/platform/v2/onramp/orders', order, 'order');
      const id = String(r?.order?.orderId ?? ''), u = coinbaseLink(r?.paymentLink?.url);
      if (!/^[A-Za-z0-9-]{8,80}$/.test(id) || !u) throw new AccessError('coinbase_refused', 'Coinbase didn\'t return an Apple Pay button. Nothing was charged. Try again.', 503);
      await kvSet(`card:order:${id}`, { reference: req.reference, wallet: who.wallet, amount: req.amountAsked, at: now() }, 3 * 3600);
      await kvSet(linkKey, { orderId: id, at: now() }, 3600);
      await rememberOrder(who.userId, { orderId: id, reference: req.reference, amount: req.amountAsked, at: now() });
      // In case they leave before it is sent: what a reminder and "Send to <app>" later need (src/cardunsent.mjs).
      await noteOrder({ orderId: id, email: who.email, wallet: who.wallet, app: req.app, reference: req.reference, amount: req.amountAsked });
      if (SANDBOX()) u.searchParams.set('useApplePaySandbox', 'true');
      return { orderId: id, link: u.href, ...(SANDBOX() && order.purchaseAmount !== String(req.amountAsked) ? { testOrderUsd: Number(order.purchaseAmount) } : {}) };
  }
  return { ...routes,
    'POST /v1/card/order-status': async b => {
      const { req } = await openLink(b);
      const id = String(b.orderId ?? '');
      const mine = /^[A-Za-z0-9-]{8,80}$/.test(id) && (!isRehearsal(id) || !rehearsalRefusal(req.app)) ? await kvGet(`card:order:${id}`) : null;
      if (!mine || mine.reference !== req.reference) throw new AccessError('unknown_order', 'Unknown order', 404);
      const units = unitsOf(mine.amount);
      if (await usdcHeld(mine.wallet).catch(() => 0n) >= units) return { status: 'ready' };
      const st = await orderState(id);
      if (st === 'FAILED') return { status: 'failed', message: 'Coinbase couldn\'t finish the card payment. Nothing was sent. Try again or pay from a wallet.' };
      if (st === 'COMPLETED') {
        await notePaid(id);
        // Sandbox: Coinbase moves nothing. Backd's devnet test wallet stands in for it, once per order.
        try { if (!(await deliverTest(id, mine.wallet, units))) return { status: 'failed', message: 'Coinbase\'s test order is done. Test USDC can\'t be sent yet: Backd\'s test wallet isn\'t set (BACKD_CARD_TEST_FUNDER_KEY).' }; }
        catch (e) { console.log('card: test USDC not sent:', e.message); }
        return { status: 'arriving' };
      }
      if (now() - mine.at > ORDER_TIMEOUT_MS) return { status: 'failed', message: 'The card payment took too long, so Backd stopped waiting. If Apple Pay charged you, Coinbase refunds orders it doesn\'t finish.' };
      return { status: 'waiting' };
    },
    // ---------- never stuck: USDC from a card payment that wasn't sent on ----------
    // What waits in this supporter's own wallet: a card payment's record (when kept), else just its USDC.
    // Only Coinbase's sign-in says whose wallet it is. From the popup the sign-in must be this payment's email.
    'POST /v1/card/waiting': async b => {
      const { who, req } = await walletOwner(b);
      const held = await usdcHeld(who.wallet);
      const rec = await waitingFor(who.wallet, held);
      const name = rec ? (await developerByAppId(rec.app).catch(() => null))?.name : null;
      return { held: Number(held) / 10 ** USDC_DECIMALS, record: rec && name ? { app: rec.app, appName: name, amount: rec.amount, paidAt: rec.paidAt, here: rec.app === req?.app } : null };
    },
    // "Send to <app>" for the card payment waiting in this wallet: always to the app it was paid for, for the
    // amount paid. In that app's own popup the popup's payment link is used (so the popup unlocks as usual);
    // anywhere else a fresh link for that app and the payment's email, handed only to this signed-in supporter.
    'POST /v1/card/resume': async (b, httpReq) => {
      const { who, req } = await walletOwner(b);
      await limit(`cardresume:${sha(who.userId)}`, 10, false);
      const held = await usdcHeld(who.wallet);
      const rec = await waitingFor(who.wallet, held);
      const open = req && req.status === 'pending' && now() <= req.expiresAt;
      if (!rec) {
        if (open && held >= unitsOf(req.amountAsked)) return { same: true, amount: req.amountAsked };
        throw new AccessError('nothing_waiting', 'There\'s no card payment waiting in this wallet.', 404);
      }
      const dev = await developerByAppId(rec.app);
      if (!dev) throw new AccessError('app_gone', 'That app isn\'t on Backd any more. Take your wallet with you instead.', 404);
      if (dev.wallet === who.wallet) throw new AccessError('own_wallet', 'This wallet is the one this app\'s payments go to.');
      await refuseSanctioned(dev.wallet);
      if (open && req.app === rec.app && req.email === rec.email) {
        await sql("update pay_links set amount_asked_micro = $2 where reference = $1 and status = 'pending'", [req.reference, toMicro(rec.amount)]);
        await moveTo(rec.orderId, req.reference);
        return { same: true, amount: rec.amount };
      }
      const claim = crypto.randomBytes(24).toString('base64url');
      const r = await createRequest(rec.email, dev.wallet, String(rec.amount), { claimHash: sha(claim), app: dev.appId, minUsdc: minOf(dev) });
      await moveTo(rec.orderId, r.reference);
      return { appId: dev.appId, reference: r.reference, claim, appName: dev.name, amount: rec.amount };
    },
    'POST /v1/card/kept': async b => {
      const { who } = await walletOwner(b);
      await noteKept(who.wallet);
      return { ok: true };
    },
    'POST /v1/card/wallet-info': async () => ({ projectId: CDP_PROJECT_ID(), sandbox: SANDBOX(), terms: COINBASE_TERMS }),
  };
}

// ---------- the two pages ----------
// The card screen sits inside each developer's popup, so it alone may be framed by any site (its only
// inputs are codes, the amount is fixed by the server, and Send only pays that app's own wallet).
// The Apple Pay tab can't be framed by anyone. Neither page is indexed.
const PAGE_CSP = {
  frame: "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' https://api.cdp.coinbase.com; frame-src https://secure-wallet.cdp.coinbase.com https://pay.coinbase.com https://*.coinbase.com; frame-ancestors *; base-uri 'none'; form-action 'none'",
  pay: "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-src https://pay.coinbase.com https://*.coinbase.com; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  // your-backd.example.com/wallet: the card screen on its own page (reached from the reminder email), never framed
  wallet: "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' https://api.cdp.coinbase.com; frame-src https://secure-wallet.cdp.coinbase.com; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};
const PAGES = {
  '/card/frame': ['frame.html', 'text/html; charset=utf-8', 'frame'],
  '/card/frame.js': ['frame.js', 'text/javascript; charset=utf-8', 'frame'],
  '/card/pay': ['pay.html', 'text/html; charset=utf-8', 'pay'],
  '/card/pay.js': ['pay.js', 'text/javascript; charset=utf-8', 'pay'],
  '/wallet': ['wallet.html', 'text/html; charset=utf-8', 'wallet'],
};
export const APPLE_FILE_PATH = '/.well-known/apple-developer-merchantid-domain-association';
// Answers the card pages (or false when the path isn't one of them). 404 while the switch is off.
export function serveCardPage(urlPath, res) {
  if (urlPath === APPLE_FILE_PATH) {
    const text = String(process.env.BACKD_CARD_DOMAIN_FILE || '').trim();
    if (!text || !cardStatus().on) return false;
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
    res.end(text); return true;
  }
  const page = PAGES[urlPath];
  if (!page) return false;
  if (!cardStatus().on) {
    res.writeHead(404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(JSON.stringify({ error: 'not_found' })); return true;
  }
  const [file, type, kind] = page;
  res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
    'X-Robots-Tag': 'noindex', ...(type.startsWith('text/html') ? { 'Content-Security-Policy': PAGE_CSP[kind], 'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
      ...(kind === 'pay' || kind === 'wallet' ? { 'X-Frame-Options': 'DENY' } : {}) } : {}) });
  res.end(fs.readFileSync(path.join(CARD_DIR, file)));
  return true;
}
// Card routes are called only by Backd's own card screen: the browser's Origin must be this server itself.
// Browsers also say where a request came from (Sec-Fetch-Site): when they do, it must be this same site.
export function sameOrigin(httpReq) {
  const o = String(httpReq.headers.origin ?? ''), host = String(httpReq.headers.host ?? ''), site = httpReq.headers['sec-fetch-site'];
  if (site !== undefined && site !== 'same-origin') return false;
  try { const u = new URL(o); return !!host && u.host === host && (u.protocol === 'https:' || process.env.BACKD_CARD_HTTP_OK === '1' || /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host)); } catch { return false; }
}
export async function cardRefused(ip, name) { await securityEvent('card_origin_refused', ip, name).catch(() => {}); }
