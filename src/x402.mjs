// The agent payment door: x402 (https://x402.org), the open "402 Payment Required" handshake that AI
// agents' payment software speaks. A person tells their agent "support this app with $5"; the agent asks
//   GET or POST /api/x402/support?app=app_...&email=person@example.com&amount=5
// and Backd answers 402 with "pay 5 USDC on Solana to the developer's wallet". The agent's x402 software
// signs that USDC transfer (agent wallet -> developer wallet) and asks again with the signed payment in
// the PAYMENT-SIGNATURE header. An outside facilitator (Coinbase's or PayAI, see facilitatorChoice) checks
// it and submits it to Solana; it can't change who is paid or how much. Backd then checks the finished
// transaction on chain itself, and the email becomes an active supporter for 30 days, exactly like a
// widget payment. The app's existing access check is unchanged.
//
// Fixed rules kept here: Backd never holds, routes or signs for money, never holds keys, never converts
// currencies. The payment goes straight to the developer's own wallet, in USDC, on Solana.
// Everything in the request is untrusted: app, email and amount are checked like the widget's, the
// payment header is size-capped and decoded by the x402 library, and the result is re-checked on chain.
import crypto from 'crypto';
import { x402ResourceServer, HTTPFacilitatorClient } from '@x402/core/server';
import { encodePaymentRequiredHeader, decodePaymentSignatureHeader, encodePaymentResponseHeader } from '@x402/core/http';
import { ExactSvmScheme } from '@x402/svm/exact/server';
import { NETWORK, USDC_MINT, chain, usdcAccountOf, historyBetween } from './solana.mjs';
import { ACTIVE_DAYS, supporterKey } from './matching.mjs';
import { developerByAppId, AccessError, minOf } from './access.mjs';
import { sql, tx, now, lockOnce, unlock, overLimit, peekLimit, monthCount } from './store.mjs';
import { budgetFor } from './callers.mjs';
import { refuseSanctioned } from './sanctions.mjs';
import { supportPageUrl } from './supportpage.mjs';
import { addPayment, giveAccess, paymentOf } from './records.mjs';
import { getTransactionDecoder, getBase64Encoder, getBase58Decoder, getCompiledTransactionMessageDecoder } from '@solana/kit';

// CAIP-2 ids that x402 v2 uses for Solana (the genesis hash of each network).
export const X402_NETWORKS = { devnet: 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1', mainnet: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp' };
export const X402_NETWORK = X402_NETWORKS[NETWORK.id];
// The facilitator: the outside service that checks the agent's signed payment and submits it to Solana
// (x402 "exact" scheme). It can't change who is paid or how much: the agent signed the exact transfer.
//   BACKD_X402_FACILITATOR  cdp | payai | an https address. Unset: Coinbase's (cdp) when its key is set,
//                           else PayAI on test money, else the door stays shut on real money.
//   CDP_API_KEY_ID, CDP_API_KEY_SECRET  a free Coinbase Developer Platform key, for cdp. Coinbase's
//                           facilitator screens every payment against sanctions lists (OFAC, KYT).
// Real money never falls back to a service nobody chose: without a working choice the agent door
// answers 503 "not switched on" and nothing is charged. The Support button is not affected.
export const CDP_FACILITATOR_URL = 'https://api.cdp.coinbase.com/platform/v2/x402';
export const PAYAI_FACILITATOR_URL = 'https://facilitator.payai.network';
// Keys as people paste them into a host's settings: stray spaces or quotes around them, line breaks
// written out as \n, or Coinbase's whole downloaded key file ({"id": ..., "privateKey": ...}).
export function cdpKey(id = process.env.CDP_API_KEY_ID, secret = process.env.CDP_API_KEY_SECRET) {
  const clean = v => String(v ?? '').trim().replace(/^(["'])([\s\S]*)\1$/, '$2').trim();
  let keyId = clean(id), keySecret = clean(secret).replace(/\\n/g, '\n');
  try { const j = JSON.parse(keySecret); if (j && typeof j.privateKey === 'string') { keySecret = j.privateKey.trim(); keyId ||= String(j.id ?? j.name ?? '').trim(); } } catch { /* not a key file */ }
  return { keyId, keySecret };
}
const cdpKeys = () => { const k = cdpKey(); return !!(k.keyId && k.keySecret); };
export function facilitatorChoice() {
  const raw = String(process.env.BACKD_X402_FACILITATOR || '').trim().replace(/\/$/, '');
  const pick = raw.toLowerCase();
  if (pick === 'cdp' || (!raw && cdpKeys())) return cdpKeys() ? { name: 'cdp', url: CDP_FACILITATOR_URL } : { name: 'off', why: 'CDP_API_KEY_ID and CDP_API_KEY_SECRET are not set' };
  if (pick === 'payai') return { name: 'payai', url: PAYAI_FACILITATOR_URL };
  if (raw) return /^https:\/\/[^\s/]+/i.test(raw) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(raw) ? { name: 'custom', url: raw } : { name: 'off', why: 'BACKD_X402_FACILITATOR must be cdp, payai or an https address' };
  return NETWORK.testMoney ? { name: 'payai', url: PAYAI_FACILITATOR_URL } : { name: 'off', why: 'no payment service chosen for real money (set the CDP key)' };
}
export const FACILITATOR_URL = () => facilitatorChoice().url ?? null;
// Coinbase's sign-in for its facilitator: a short-lived token per request, made with Coinbase's own SDK
// (the same as their @coinbase/x402 package does), keyed by facilitator path as @x402/core expects.
export function cdpAuthHeaders(id = process.env.CDP_API_KEY_ID, secret = process.env.CDP_API_KEY_SECRET) {
  const { keyId, keySecret } = cdpKey(id, secret);
  const u = new URL(CDP_FACILITATOR_URL);
  return async () => {
    const { generateJwt } = await import('@coinbase/cdp-sdk/auth');
    const bearer = async (method, path) => `Bearer ${await generateJwt({ apiKeyId: keyId, apiKeySecret: keySecret, requestMethod: method, requestHost: u.host, requestPath: `${u.pathname}/${path}` })}`;
    return {
      verify: { Authorization: await bearer('POST', 'verify') },
      settle: { Authorization: await bearer('POST', 'settle') },
      supported: { Authorization: await bearer('GET', 'supported') },
    };
  };
}
export const X402_PER_HOUR = 120;       // per caller IP: each paid try costs a facilitator call and Solana questions
export const X402_SHARED_PER_HOUR = 3000; // per Anthropic outbound address, shared by every Claude user (callers.mjs)
// Counts one try at the agent door from `ip` (the HTTP door and the plug-in's backd_support_app share it).
export const overX402Limit = ip => overLimit(`x402:${ip}`, budgetFor(ip, X402_PER_HOUR, X402_SHARED_PER_HOUR), 3600);
export const MAX_PAYMENT_HEADER = 8 * 1024;  // a signed Solana transaction is ~1-2 KB; anything far bigger is junk
export const X402_MAX_AMOUNT = 1000;    // USDC, a sanity cap for one agent payment (agents' own caps are usually far lower)
export const PAY_WINDOW_SEC = 120;      // how long the agent has to pay after the 402

const looksLikeEmail = e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) && e.length <= 254;
const sha = s => crypto.createHash('sha256').update(s).digest('hex');

// ---------- the facilitator (swappable in tests) ----------
let facilitator = null, server = null, ready = null;
export function setFacilitator(f) { facilitator = f; server = null; ready = null; }
// Every payment handed to the facilitator to send (agent door and Support button) is counted per month:
// Coinbase's facilitator is free for the first 1,000 a month, then US$0.001 each. Backd never runs up a
// bill by itself: at the cap the Support button goes back to the usual payment (src/feecover.mjs) and the
// agent door, when it uses Coinbase, pauses until the 1st (503, nothing charged). Raising
// BACKD_FEE_COVER_MONTHLY above 1,000 means agreeing to Coinbase's charge: the owner's call.
export const countSettle = () => monthCount('settles').catch(() => 0);
// Redis not answering: counted as used up. Without the count Backd could run up a bill, and without Redis's one-at-a-time
// lock nothing is sent this way anyway: the Support button goes back to the usual payment, the agent door says "in a minute".
export const settlesThisMonth = () => monthCount('settles', 0).catch(() => Infinity);
export const SETTLES_MONTHLY = () => {
  const n = Number(process.env.BACKD_FEE_COVER_MONTHLY ?? 1000);
  return Number.isFinite(n) && n >= 0 ? n : 1000;
};
// One app's share of that monthly total, counted for agent payments and fee-free Support payments together,
// so no one app (an abuser's own, with a $0.01 minimum) can use up the month for every other app
// (security review 2026-12-08). Past it: the agent door pauses for that app; the Support button goes back
// to the usual payment. BACKD_FEE_COVER_PER_APP, default 250.
export const PER_APP_MONTHLY = () => {
  const n = Number(process.env.BACKD_FEE_COVER_PER_APP ?? 250);
  return Number.isFinite(n) && n >= 0 ? n : 250;
};
const appShareKey = appId => `settles:app:${appId}`;
export const appShareUsed = appId => monthCount(appShareKey(appId), 0).catch(() => 0);
export const countAppShare = appId => monthCount(appShareKey(appId)).catch(() => 0);
export const overAppShare = async appId => (await appShareUsed(appId)) >= PER_APP_MONTHLY();
// One agent wallet: at most BACKD_AGENT_PER_WALLET_DAY agent payments a day (default 20), counted by a
// scrambled form of the address, so many apps can't be used to get round the share above with one wallet.
export const AGENT_PER_WALLET_DAY = () => {
  const n = Number(process.env.BACKD_AGENT_PER_WALLET_DAY ?? 20);
  return Number.isFinite(n) && n >= 0 ? n : 20;
};
const agentWalletKey = w => `agent-wallet:${sha(`agent:${w}`).slice(0, 32)}`;
// The wallet that signed an agent's payment: the signer that isn't the facilitator (fee payer). null if unreadable.
export function agentWalletOf(payload, feePayer) {
  try {
    const t = getTransactionDecoder().decode(getBase64Encoder().encode(String(payload?.payload?.transaction ?? '')));
    const m = getCompiledTransactionMessageDecoder().decode(t.messageBytes);
    return m.staticAccounts.slice(0, m.header.numSignerAccounts).map(String).find(k => k !== String(feePayer ?? '')) ?? null;
  } catch { return null; }
}
export const overFreeSettles = async () => facilitatorChoice().name === 'cdp' && (await settlesThisMonth()) >= SETTLES_MONTHLY();
export const x402Server = () => resourceServer();
async function resourceServer() {
  if (!server) {
    if (!facilitator) {
      const f = facilitatorChoice();
      if (!f.url) throw Object.assign(new Error(f.why), { doorOff: true });
      facilitator = new HTTPFacilitatorClient({ url: f.url, timeoutMs: 12_000, /* asked twice in one request (check, then send), and Vercel stops us at 30 seconds */ ...(f.name === 'cdp' ? { createAuthHeaders: cdpAuthHeaders() } : {}) });
    }
    server = new x402ResourceServer(facilitator).register(X402_NETWORK, new ExactSvmScheme());
  }
  // Asks the facilitator once what it supports (its fee payer for Solana). Retried after a failure.
  ready ??= server.initialize().catch(e => { ready = null; throw e; });
  await ready;
  return server;
}

// "5", 5, "12.50" -> "5000000" (USDC's 6 decimals), or an error.
export function microUsdc(raw) {
  const str = String(raw ?? '').trim();
  if (!/^\d{1,6}(\.\d{1,6})?$/.test(str) || Number(str) <= 0 || Number(str) > X402_MAX_AMOUNT)
    throw new AccessError('bad_amount', `Name your price: an amount in USDC between 0.01 and ${X402_MAX_AMOUNT}, e.g. amount=5`);
  const [whole, frac = ''] = str.split('.');
  return (BigInt(whole) * 1_000_000n + BigInt(frac.padEnd(6, '0'))).toString();
}

// What the agent asked for, checked. Same rules as the widget: known app, an email, at least the minimum.
async function checkAsk({ app, email, amount }) {
  const dev = await developerByAppId(String(app ?? '').trim());
  if (!dev) throw new AccessError('unknown_app', 'Unknown app id (it looks like app_ followed by 16 characters)', 404);
  await refuseSanctioned(dev.wallet);
  const e = String(email ?? '').trim().toLowerCase();
  if (!looksLikeEmail(e)) throw new AccessError('bad_email', 'Give the email of the person who is supporting (email=...)');
  const micro = microUsdc(amount), min = minOf(dev);
  if (Number(micro) / 1e6 + 1e-9 < min) throw new AccessError('below_minimum', `The minimum for this app is $${min} USDC`);
  return { dev, email: e, micro };
}

const description = dev => `Support ${dev.name} (name your price). Supporter access for 30 days. Paid in USDC straight to the developer's wallet. Payments are final.`;

// The app's public door with no email or amount: what an agent arriving cold needs to know.
export async function appDoor(app, base) {
  const dev = await developerByAppId(String(app ?? '').trim());
  if (!dev) throw new AccessError('unknown_app', 'Unknown app id (it looks like app_ followed by 16 characters)', 404);
  const min = minOf(dev), door = `${base}/api/x402/support?app=${dev.appId}`, page = supportPageUrl(base, dev.appId);
  return { app: dev.appId, name: dev.name, accepts: 'x402', network: X402_NETWORK, networkName: NETWORK.name, testMoney: NETWORK.testMoney,
    agentPaymentsOn: !!FACILITATOR_URL(), currency: 'USDC', minAmount: min,
    howToSupport: `Ask your person how much (at least $${min} USDC) and confirm before paying: payments are final. Then GET ${door}&email=<their email>&amount=<USDC> with an x402 client. The first answer is 402 (pay the developer's wallet directly); pay it and the email gets Supporter access in ${dev.name} for 30 days.`,
    noWallet: `If you can't pay with an x402 wallet, give your person this link instead: ${page}?amount=<USDC>. They check it and approve in their own wallet. Don't put their email in it.`,
    supportPage: page,
    example: `${door}&email=person@example.com&amount=${Math.max(5, min)}`, mcp: `${base}/mcp (tool backd_support_app)`, docs: `${base}/docs#agents-can-pay-x402` };
}

// The signatures the agent put on the payment it sent (base58), read from the signed transaction.
// The facilitator's own signature is still blank at this point, so these belong to the payer. The
// finished transaction on Solana must carry one of them: that ties what settled to what the agent signed.
export function payerSignatures(payload) {
  const t = payload?.payload?.transaction;
  if (typeof t !== 'string' || t.length < 100 || t.length > MAX_PAYMENT_HEADER) return [];
  try {
    const tx = getTransactionDecoder().decode(getBase64Encoder().encode(t));
    return Object.values(tx.signatures).filter(s => s && s.some(b => b !== 0)).map(s => b58.decode(s));
  } catch { return []; }
}
const b58 = getBase58Decoder();

// ---------- payments written down before they are sent ----------
// From the moment a signed payment is handed to the facilitator the money can move, whatever happens to Backd next: the
// server stopped at its time limit, the database gone, no answer. So the claim (table x402_lost, found again by the payer's
// own signature) is saved first, and leaves in the same transaction that records the payment.
export async function saveClaim({ key, app, email, micro, wallet, reference = null }) {
  await sql(`insert into x402_lost (key, app, email, micro, at, wallet, reference) values ($1, $2, $3, $4, $5, $6, $7)
    on conflict (key) do update set app = excluded.app, email = excluded.email, micro = excluded.micro, at = excluded.at, wallet = excluded.wallet,
      reference = excluded.reference, failed = false`, [key, app, email, String(micro), now(), wallet, reference]);
}
// The facilitator says it wasn't sent, or what landed isn't the price: not counted as unfinished, but still looked for until
// it can no longer land, because the facilitator can be wrong.
export const claimFailed = key => sql('update x402_lost set failed = true where key = $1', [key]).catch(() => {});
// Sent, with a transaction id, but not on Solana yet: from here on it is found by that id.
export const claimSent = (key, signature, bind) => tx(async q => {
  await q(`insert into x402_pending (signature, app, email, micro, at, bind, reference, wallet)
    select $2, app, email, micro, $3, $4, reference, wallet from x402_lost where key = $1 on conflict (signature) do nothing`, [key, signature, now(), JSON.stringify(bind)]);
  await q('delete from x402_lost where key = $1', [key]);
});

// Finish a payment that was sent but not yet confirmed when the agent was answered. Only a claim Backd
// itself saved (after its facilitator settled it, for this app and email) can be finished: nobody can
// claim someone else's transfer by quoting its transaction id.
export async function finishPending(signature, only = null) {
  const sig = String(signature ?? '').trim();
  const p = (await sql('select * from x402_pending where signature = $1', [sig]))[0] ?? null;
  if (!p || (only && (only.app !== p.app || only.email !== p.email))) return null;
  const dev = await developerByAppId(p.app); if (!dev) return null;
  const got = await receivedOnChain(sig, p.wallet ?? dev.wallet, 1, p.bind);
  if (got.why === 'transaction not found') return { pending: true };
  if (got.micro < BigInt(p.micro)) { await sql('delete from x402_pending where signature = $1', [sig]); return { failed: true }; }
  const record = await recordPayment({ dev, email: p.email, signature: sig, micro: got.micro, blockTime: got.blockTime, payer: got.payer, reference: p.reference }).catch(async e => {
    if (e.code === 'payment_used') await sql('delete from x402_pending where signature = $1', [sig]); // someone else's already: this claim can never finish
    throw e; // anything else (the database dropped out): the claim stays for next time
  });
  await sql('delete from x402_pending where signature = $1', [sig]);
  return { record, dev, email: p.email, micro: got.micro, transaction: sig };
}

// A payment whose sending broke off (timeout, network, Backd's server stopped): Backd never learned its transaction id.
// Look for it in the developer's USDC history by the payer's own signature. Found and paid in full -> recorded; not found
// -> still pending, or dropped once it can no longer land (Solana transactions expire about 90 seconds after they are
// signed). "Not found" only counts when Solana answered every question and the history reached back far enough.
export async function finishLost(key) {
  const o = (await sql('select * from x402_lost where key = $1', [String(key)]))[0] ?? null;
  if (!o) return null;
  const dev = await developerByAppId(o.app); if (!dev) return null;
  const ata = await usdcAccountOf(o.wallet ?? dev.wallet);
  // it can only have landed around the time it was sent; Solana not answering counts as "not sure"
  let { signatures: around, whole: sure } = await historyBetween(ata, o.at / 1000 - 120, (o.at + LOST_GIVE_UP_MS) / 1000).catch(() => ({ signatures: [], whole: false }));
  const known = new Set((await sql('select signature from payments where signature = any($1)', [around])).map(r => r.signature));
  for (const signature of around) {
    if (known.has(signature)) continue;
    const t = await chain.getTransaction(signature).catch(() => null);
    if (!t) { sure = false; continue; }
    if (!t.signatures?.includes(key)) continue;
    const got = readTransfer(t, ata, [key]);
    if (got.micro < BigInt(o.micro)) { await sql('delete from x402_lost where key = $1', [key]); return { failed: true }; }
    return { record: await recordPayment({ dev, email: o.email, signature, micro: got.micro, blockTime: got.blockTime, payer: got.payer, reference: o.reference, claim: key }), dev, email: o.email, micro: got.micro, transaction: signature };
  }
  const age = now() - o.at;
  if ((sure && age > LOST_GIVE_UP_MS) || age > 2 * 864e5) { await sql('delete from x402_lost where key = $1', [key]); return { expired: true }; }
  return { pending: true };
}
export const LOST_GIVE_UP_MS = 10 * 60e3;

// Daily sweep: finish (or drop, after 2 days) claims still waiting. Claims for an app that no longer
// exists can never finish: drop them (they hold an email).
export async function sweepPending() {
  await sql('delete from x402_pending p where not exists (select 1 from apps a where a.app_id = p.app)');
  await sql('delete from x402_lost l where not exists (select 1 from apps a where a.app_id = l.app)');
  for (const p of await sql('select signature, at from x402_pending order by at')) {
    const r = await finishPending(p.signature).catch(() => null);
    if (r?.pending && p.at < now() - 2 * 864e5) await sql('delete from x402_pending where signature = $1', [p.signature]);
  }
  for (const { key } of await sql('select key from x402_lost order by at')) await finishLost(key).catch(() => null);
}

const doorOff = () => new AccessError('agent_payments_off', 'Agent payments are not switched on for this Backd yet. Nothing was charged. The app\'s Support button still works.', 503);
const appPaused = () => new AccessError('agent_payments_paused', 'Agent payments for this app are paused until the 1st of next month (this app\'s share of the payment service\'s free monthly allowance is used up). Nothing was charged. The app\'s Support button still works.', 503);
const walletDayFull = () => new AccessError('agent_wallet_limit', 'This wallet has made the most agent payments Backd takes from one wallet in a day. Nothing was charged. Try again tomorrow.', 429);
const pausedThisMonth = () => new AccessError('agent_payments_paused', 'Agent payments through this Backd are paused until the 1st of next month (the payment service\'s free monthly allowance is used up). Nothing was charged. The app\'s Support button still works.', 503);
const unavailable = () => new AccessError('facilitator_unavailable', 'The payment service Backd uses is not answering right now. Nothing was charged. Try again in a few minutes.', 503);

// One agent request. Returns { status, headers, body } for the HTTP route (the MCP tool reuses it).
//   ask     = { app, email, amount } from the query or body
//   payment = the PAYMENT-SIGNATURE header (base64 JSON), or the already-decoded payload (MCP), or null
export async function agentSupport(ask, payment, { resourceUrl, ip = 'unknown' } = {}) {
  const { dev, email, micro } = await checkAsk(ask);
  if (ask.transaction) {
    const r = await finishPending(ask.transaction, { app: dev.appId, email });
    if (!r) throw new AccessError('unknown_transaction', 'Backd has no unfinished payment with that transaction for this app and email', 404);
    if (r.pending) return pendingAnswer(String(ask.transaction), 'Still waiting for Solana to confirm it. Try again in a minute.');
    if (r.failed) throw new AccessError('not_confirmed', 'Backd could not confirm this payment on Solana: the developer did not receive the price.', 502);
    return { status: 200, headers: {}, body: doneBody(dev, email, r.record, r.micro, String(ask.transaction)) };
  }
  if (await overFreeSettles()) throw (await settlesThisMonth()) === Infinity ? unavailable() : pausedThisMonth();
  if (await overAppShare(dev.appId)) throw appPaused();
  const srv = await resourceServer().catch(e => {
    if (e.doorOff) throw doorOff();
    console.log('x402: facilitator not reachable:', e.message); throw unavailable();
  });
  // The price is the amount the person named, in USDC (the exact mint Backd uses), paid to the
  // developer's own wallet. Built fresh on every request from Backd's data, never from the payment.
  const accepts = await srv.buildPaymentRequirements({ scheme: 'exact', network: X402_NETWORK, payTo: dev.wallet,
    price: { amount: micro, asset: String(USDC_MINT) }, maxTimeoutSeconds: PAY_WINDOW_SEC });
  const resource = { url: resourceUrl, description: description(dev), mimeType: 'application/json' };
  const askForPayment = async (error, payload, settle) => {
    const pr = await srv.createPaymentRequiredResponse(accepts, resource, error, undefined, undefined, payload);
    return { status: 402, paymentRequired: pr, body: pr, settle,
      headers: { 'PAYMENT-REQUIRED': encodePaymentRequiredHeader(pr), ...(settle ? { 'PAYMENT-RESPONSE': encodePaymentResponseHeader(settle) } : {}) } };
  };
  if (payment == null || payment === '') return askForPayment();

  let payload;
  if (typeof payment === 'string') {
    if (payment.length > MAX_PAYMENT_HEADER) throw new AccessError('bad_payment', 'Payment header too big', 413);
    try { payload = decodePaymentSignatureHeader(payment); } catch { return askForPayment('invalid_payment: could not read the PAYMENT-SIGNATURE header'); }
  } else payload = payment;
  if (JSON.stringify(payload ?? null).length > MAX_PAYMENT_HEADER) throw new AccessError('bad_payment', 'Payment too big', 413);

  // x402 version 2 only: it matches the payment against every field of the price (wallet, amount,
  // token, network), where version 1 matched only scheme and network.
  if (payload?.x402Version !== 2) return askForPayment('invalid_payment: use x402 version 2', null);
  const match = srv.findMatchingRequirements(accepts, payload);
  if (!match) return askForPayment('invalid_payment: the payment does not match this app, wallet, amount or network', payload);
  const bind = payerSignatures(payload);
  if (!bind.length) return askForPayment('invalid_payment: no signed Solana transaction in the payment', payload);

  // This app's share or this wallet's day may have run out since the 402 (nothing has been sent yet)
  const agentWallet = agentWalletOf(payload, match.extra?.feePayer);
  if (await overAppShare(dev.appId)) throw appPaused();
  if (agentWallet && await peekLimit(agentWalletKey(agentWallet), AGENT_PER_WALLET_DAY(), 86400).catch(() => false)) throw walletDayFull();

  // One settle at a time per signed payment, across every server copy (x402 "duplicate settlement").
  const lockKey = `x402:${bind[0]}`;
  if (!(await lockOnce(lockKey, 150).catch(() => { throw unavailable(); }))) throw new AccessError('payment_in_progress', 'This payment is already being processed. Wait a minute, then ask again with the same payment.', 409);
  try {
    // A payment whose settle broke off earlier: find it on chain instead of sending it again.
    if ((await sql('select 1 from x402_lost where key = $1 and not failed', [bind[0]])).length) {
      const r = await finishLost(bind[0]);
      if (r?.record) return { status: 200, headers: {}, body: doneBody(r.dev, r.email, r.record, r.micro, r.transaction) };
      if (r?.pending) return pendingAnswer(null, 'This payment may already have been sent. Do not pay again: Backd is checking Solana for it. Ask again in a minute with the same payment.');
      if (r?.failed) throw new AccessError('not_confirmed', 'Backd could not confirm this payment on Solana: the developer did not receive the price.', 502);
      // expired: it never landed, so it can't be charged any more; carry on and let the facilitator judge it
    }
    let v;
    try { v = await srv.verifyPayment(payload, match); }
    catch (e) {
      if (e?.name === 'VerifyError') v = { isValid: false, invalidReason: e.invalidReason || e.message };
      else { console.log('x402: verify failed:', e.message); throw unavailable(); }
    }
    if (v && v.isValid === false) return askForPayment(`invalid_payment: ${v.invalidReason || 'rejected by the facilitator'}`, payload);
    let s;
    await saveClaim({ key: bind[0], app: dev.appId, email, micro, wallet: dev.wallet });
    await Promise.all([countSettle(), countAppShare(dev.appId),
      agentWallet ? overLimit(agentWalletKey(agentWallet), Infinity, 86400).catch(() => false) : null]);
    try { s = await srv.settlePayment(payload, match); }
    catch (e) {
      if (e?.name === 'SettleError') s = { success: false, errorReason: e.errorReason, transaction: e.transaction ?? '', network: e.network ?? X402_NETWORK, payer: e.payer };
      else {
        // Timeout or broken connection: the payment may or may not have been sent. The claim stays, so
        // the agent is not asked to pay twice, and it is found on chain later by the agent's signature.
        console.log('x402: settle broke off:', e.message);
        return pendingAnswer(null, 'The payment service did not answer in time, so this payment may or may not have gone through. Do not pay again. Ask again in a minute with the same payment and Backd will check Solana.');
      }
    }
    const sent = String(s?.transaction ?? '');
    const failedAnswer = () => askForPayment(`payment_failed: ${s?.errorReason || 'the facilitator could not submit it'}`, payload, { ...s, success: false });
    // Whatever it says, a transaction id means something was sent: Solana decides, before the agent is asked to pay again.
    if (!s?.success && !sent) { await claimFailed(bind[0]); return failedAnswer(); }

    // Don't take the facilitator's word for it: read the transaction from Solana and check that it is
    // the one the agent signed and that the developer's USDC account received at least the price.
    const got = await receivedOnChain(sent, dev.wallet, CONFIRM_TRIES, bind);
    if (got.micro < BigInt(micro)) {
      console.log('x402: settled but not confirmed on chain:', got.why);
      if (got.why === 'transaction not found') { // slow network: keep the claim and finish it later
        await claimSent(bind[0], sent, bind).catch(() => {}); // not saved: the first claim is still there
        return pendingAnswer(sent, 'The payment was sent but Solana has not confirmed it yet. Do not pay again. Backd will finish it on its own; or ask again in a minute with the same app, email and amount plus transaction=<this transaction>.');
      }
      await claimFailed(bind[0]);
      if (got.why === FAILED_ON_CHAIN) return failedAnswer(); // Solana refused it: nothing was paid
      throw new AccessError('not_confirmed', 'Backd could not confirm this payment on Solana: the developer did not receive the price.', 502);
    }
    let record;
    try { record = await recordPayment({ dev, email, signature: sent, micro: got.micro, blockTime: got.blockTime, payer: s.payer ?? got.payer, claim: bind[0] }); }
    catch (e) { // paid, but the database dropped out: the claim is saved, so this is "wait", never "pay again"
      if (e instanceof AccessError) throw e;
      console.log('x402: paid, not recorded yet:', e.message);
      return pendingAnswer(sent, 'The payment went through, but Backd could not write it down yet. Do not pay again: Backd will finish it on its own.');
    }
    const settle = { ...s, success: true };
    return { status: 200, headers: { 'PAYMENT-RESPONSE': encodePaymentResponseHeader(settle) }, settle,
      body: doneBody(dev, email, record, got.micro, sent) };
  } finally { await unlock(lockKey).catch(() => {}); }
}
const pendingAnswer = (transaction, message) => ({ status: 202, headers: {}, body: { ok: false, pending: true, ...(transaction ? { transaction } : {}), message } });
const doneBody = (dev, email, record, micro, transaction) => ({ ok: true, app: dev.appId, appName: dev.name, email, supporter: true,
  activeUntil: new Date(record.activeUntil).toISOString(), amountUsdc: Number(micro) / 1e6, transaction, network: X402_NETWORK,
  note: 'Payment is final. The person now has Supporter access in this app for 30 days, the same as paying with the Support button.' });

// USDC (Backd's mint) that the developer's account received in one transaction, by balance change.
// `bind`: the agent's signatures; the transaction must carry one of them (else it is someone else's).
export const FAILED_ON_CHAIN = 'transaction failed on chain';
function readTransfer(tx, ata, bind) {
  if (tx.err) return { micro: 0n, why: FAILED_ON_CHAIN };
  if (bind?.length && !bind.some(s => tx.signatures?.includes(s))) return { micro: 0n, why: 'not the transaction the agent signed' };
  const idx = tx.accountKeys.indexOf(String(ata));
  const bal = arr => arr?.find(b => b.accountIndex === idx && b.mint === String(USDC_MINT));
  const pre = idx < 0 ? null : bal(tx.preTokenBalances), post = idx < 0 ? null : bal(tx.postTokenBalances);
  const micro = post ? BigInt(post.amount) - BigInt(pre?.amount ?? '0') : 0n;
  return { micro, blockTime: tx.blockTime, payer: tx.accountKeys[0], why: micro > 0n ? null : 'developer received no USDC' };
}
export const CONFIRM_TRIES = 5; // about 6 seconds; after that the claim waits and the page or the agent asks again
export async function receivedOnChain(signature, wallet, tries = CONFIRM_TRIES, bind = null) {
  if (!signature) return { micro: 0n, why: 'no transaction id from the facilitator' };
  const ata = await usdcAccountOf(wallet);
  for (let i = 0; i < tries; i++) {       // "confirmed" can lag the facilitator's answer by a moment
    const tx = await chain.getTransaction(signature).catch(() => null);
    if (tx) return readTransfer(tx, ata, bind);
    if (i < tries - 1) await new Promise(r => setTimeout(r, 600 * (i + 1)));
  }
  return { micro: 0n, why: 'transaction not found' };
}

// Same records as a widget payment: one payment per transaction (so one transfer can never be used
// twice), and the supporter's 30 days, per app. `reference`: a Support-button payment link whose fee
// Coinbase paid (src/feecover.mjs): the payment is logged under that link and the link is marked paid.
export async function recordPayment({ dev, email, signature, micro, blockTime, payer, reference = null, claim = null }) {
  const paidAt = (blockTime ?? Math.floor(now() / 1000)) * 1000, until = paidAt + ACTIVE_DAYS * 864e5;
  return tx(async q => {
    await addPayment(q, { signature, reference: reference ?? `x402:${sha(signature).slice(0, 16)}`, email, app: dev.appId, via: reference ? 'feecover' : 'x402',
      amountUsdc: Number(micro) / 1e6, payer, paidAt }, now());
    if (reference) await q("update pay_links set status = 'paid', signature = coalesce(signature, $2) where reference = $1 and app = $3", [reference, signature, dev.appId]);
    // the row now in the log (ours, or one saved earlier): it must be for this person and app
    const seen = paymentOf((await q('select * from payments where signature = $1', [signature]))[0]);
    if (claim) await q('delete from x402_lost where key = $1', [claim]); // written down now: nothing left to look for
    if (seen.email !== email || seen.app !== dev.appId) throw new AccessError('payment_used', 'This payment was already used for someone else', 409);
    return giveAccess(q, { scope: dev.appId, email, app: dev.appId, developer: dev.wallet, until, lastPayment: signature });
  });
}
