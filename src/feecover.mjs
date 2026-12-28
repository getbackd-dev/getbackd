// Support-button payments with no SOL needed: Coinbase pays the network fee.
//
// A Solana payment needs a tiny network fee paid in SOL (well under a cent). Many supporters hold only
// USDC, so the normal payment stops at "your wallet needs a little SOL". This uses the same open x402
// "exact" payment that AI agents already use at Backd's agent door (src/x402.mjs):
//   1. Backd builds the usual USDC transfer, supporter's wallet -> developer's wallet, but names the
//      facilitator (Coinbase's, or PayAI on test money) as the fee payer. Nothing else is in it but the
//      compute budget and a short memo tied to this payment (memoFor).
//   2. The supporter's wallet signs it (sign only, not send). That signature covers the whole transfer:
//      who pays, who is paid, how much. Nobody can change it afterwards without breaking it.
//   3. Backd hands the signed transfer to the facilitator, which checks it, adds its own signature as
//      fee payer, pays the SOL fee and sends it to Solana. Backd then reads the finished transaction on
//      chain itself before the supporter gets access, exactly like an agent payment.
// Backd signs nothing, holds nothing and pays nothing. The money goes straight from supporter to developer.
//
// When it is not used (the popup then builds today's payment, where the supporter's wallet pays the fee):
//  - the facilitator is not switched on or not answering
//  - this month already sent BACKD_FEE_COVER_MONTHLY payments through it (default 1,000: Coinbase's free
//    allowance; above it Coinbase charges US$0.001 each, which needs the owner's OK first)
//  - this app already used its share this month (BACKD_FEE_COVER_PER_APP, default 250), or this paying wallet
//    its share today (BACKD_FEE_COVER_PER_WALLET_DAY, default 5): see FEE_COVER_PER_APP below
//  - the developer's USDC account doesn't exist yet (the facilitator won't pay to create it)
//  - BACKD_FEE_COVER=off
// The wallet must also be able to sign without sending (the widget checks; most current wallets can).
import {
  address, isAddress, pipe, createTransactionMessage, setTransactionMessageFeePayer, createNoopSigner,
  setTransactionMessageLifetimeUsingBlockhash, appendTransactionMessageInstructions, compileTransaction,
  getBase64EncodedWireTransaction, getBase64Encoder, getBase58Encoder, getTransactionDecoder,
  getCompiledTransactionMessageDecoder, getBase58Decoder, setTransactionMessageComputeUnitLimit, setTransactionMessageComputeUnitPrice,
} from '@solana/kit';
import { getTransferCheckedInstruction } from '@solana-program/token';
import crypto from 'crypto';
import nacl from 'tweetnacl';
import { chain, USDC_MINT, USDC_DECIMALS, NETWORK, usdcAccountOf } from './solana.mjs';
import { AccessError, developerByAppId } from './access.mjs';
import { sql, now, lockOnce, unlock, securityEvent, overLimit, peekLimit } from './store.mjs';
import { refuseSanctioned } from './sanctions.mjs';
import {
  x402Server, facilitatorChoice, X402_NETWORK, PAY_WINDOW_SEC, MAX_PAYMENT_HEADER, payerSignatures, receivedOnChain,
  recordPayment, countSettle, settlesThisMonth, finishPending, finishLost, saveClaim, claimFailed, claimSent, CONFIRM_TRIES, FAILED_ON_CHAIN, PER_APP_MONTHLY, appShareUsed, countAppShare,
} from './x402.mjs';
import { pickPriorityFee, ownWallet } from './paytx.mjs';

export const MEMO_PROGRAM = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';
const setting = (raw, dflt) => { const n = Number(raw ?? dflt); return Number.isFinite(n) && n >= 0 ? n : dflt; };
export const FEE_COVER_MONTHLY = () => setting(process.env.BACKD_FEE_COVER_MONTHLY, 1000);
// A fair share of that monthly allowance, so no one can use it all up for everyone else. Without these,
// anyone could register an app with a $0.01 minimum and send a cent back and forth between two of their
// own wallets 1,000 times (Coinbase pays the fee, the cent comes back): every other app's supporters would
// then need SOL until the month ends. Above a share, that app's (or that wallet's) supporters simply get
// the usual payment, where their wallet pays the tiny fee. Each try handed to the facilitator counts,
// paid or not (security review 2026-12-08).
export const FEE_COVER_PER_APP = PER_APP_MONTHLY; // per app, per month, shared with that app's agent payments (src/x402.mjs)
export const FEE_COVER_PER_WALLET_DAY = () => setting(process.env.BACKD_FEE_COVER_PER_WALLET_DAY, 5); // per paying wallet, per day
// the paying wallet is counted by a scrambled form only (the counter lives a day or two, like the per-IP limits)
const walletShareKey = payer => `cover-wallet:${crypto.createHash('sha256').update(`cover:${payer}`).digest('hex').slice(0, 32)}`;
export async function overShare(req, payer) {
  const [app, wallet] = await Promise.all([
    appShareUsed(req.app ?? req.recipient),
    peekLimit(walletShareKey(payer), FEE_COVER_PER_WALLET_DAY(), 86400).catch(() => false),
  ]);
  return app >= FEE_COVER_PER_APP() || wallet;
}
const countShare = (req, payer) => Promise.all([
  countAppShare(req.app ?? req.recipient),
  overLimit(walletShareKey(payer), Infinity, 86400).catch(() => false),
]);
// Room for the transfer + memo (about 7,500 units, measured on devnet) AND for what the wallet adds:
// Phantom adds its own "Lighthouse" safety checks to transactions it signs (docs.phantom.com/
// developer-powertools/lighthouse). The x402 client's 20,000 was too tight: with a 44-character memo
// (17,600 units) Phantom's additions ran out of room and the facilitator's simulation failed
// (the owner's phone test, 2026-12-08). x402 facilitators accept up to 400,000.
export const COVERED_COMPUTE_UNITS = 60_000;
// The facilitator pays the priority fee, so keep it modest: floor as usual, capped at 300,000
// micro-lamports per unit (0.000018 SOL in all at 60,000 units), well under the 5,000,000 x402 allows.
export const COVERED_PRICE_CAP = 300_000;
// The memo that ties a transfer to its payment link. The Memo program costs about 360 compute units per
// character, so it is 16 characters derived from the link's reference, not the 44-character reference.
export const memoFor = reference => crypto.createHash('sha256').update(`backd-pay:${reference}`).digest('hex').slice(0, 16);

// Is the fee-free way on, and the facilitator answering? Returns the x402 server, or null.
// After the facilitator failed to answer, the usual payment is used for a minute without asking again,
// so a supporter never waits on a service that is down.
let downUntil = 0;
export const DOWN_PAUSE_MS = 60e3;
export const _coverUp = () => { downUntil = 0; };
export async function coverOn() {
  if (String(process.env.BACKD_FEE_COVER ?? '').trim().toLowerCase() === 'off') return null;
  if (!facilitatorChoice().url || Date.now() < downUntil) return null;
  if ((await settlesThisMonth()) >= FEE_COVER_MONTHLY()) return null;
  try { return await withTimeout(x402Server(), 6000); }
  catch (e) { downUntil = Date.now() + DOWN_PAUSE_MS; console.log('feecover: facilitator not reachable:', e.message); return null; }
}
const withTimeout = (p, ms) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error(`no answer in ${ms / 1000}s`)), ms).unref?.())]);
export function coverStatus() {
  const f = facilitatorChoice();
  if (String(process.env.BACKD_FEE_COVER ?? '').trim().toLowerCase() === 'off') return 'off';
  return f.url ? f.name : 'off';
}

// The payment's terms, in x402's words, rebuilt from Backd's own record of the payment link (never
// from what the browser sends): USDC to the developer's own wallet, the amount named, this link's memo.
async function termsFor(srv, req) {
  const [r] = await srv.buildPaymentRequirements({ scheme: 'exact', network: X402_NETWORK, payTo: req.recipient,
    price: { amount: String(Math.round(req.amountAsked * 10 ** USDC_DECIMALS)), asset: String(USDC_MINT) },
    maxTimeoutSeconds: PAY_WINDOW_SEC, extra: { memo: memoFor(req.reference) } });
  const feePayer = String(r?.extra?.feePayer ?? '');
  const versions = r?.extra?.transactionVersions ?? [0];
  if (!isAddress(feePayer) || feePayer === req.recipient || !Array.isArray(versions) || !versions.includes(0)) return null;
  return r;
}

// 1. The unsigned transfer for the supporter's wallet to sign, with the facilitator as fee payer.
// null when the fee-free way can't be used for this payment (the caller then builds the normal one).
export async function buildCoveredTx(req, account) {
  const raw = String(account ?? '').trim();
  if (!isAddress(raw)) throw new AccessError('bad_wallet', 'Could not read your wallet address');
  if (!req.amountAsked) throw new AccessError('no_amount', 'Pick an amount first');
  const payer = address(raw), recipient = address(req.recipient);
  if (payer === recipient) throw ownWallet();
  await refuseSanctioned(payer);
  if (await overShare(req, payer)) return null;
  const srv = await coverOn();
  if (!srv) return null;
  const [from, to] = await Promise.all([usdcAccountOf(payer), usdcAccountOf(recipient)]);
  const units = BigInt(Math.round(req.amountAsked * 10 ** USDC_DECIMALS));
  const [usdc, toOwner, fees, terms] = await Promise.all([
    chain.tokenBalance(from),
    chain.accountOwner(to).catch(() => null),
    chain.recentPriorityFees([from, to]).catch(() => []),
    termsFor(srv, req).catch(e => { console.log('feecover: no terms:', e.message); return null; }),
  ]);
  if (usdc < units) throw new AccessError('not_enough_usdc', `Your wallet has ${Number(usdc) / 1e6} USDC on this network. You need ${req.amountAsked}.`);
  if (!toOwner || !terms || terms.extra.feePayer === raw) return null; // no developer USDC account yet, or the facilitator can't take it
  const { blockhash, lastValidBlockHeight } = await chain.latestBlockhash();
  const supporter = createNoopSigner(payer); // marks the supporter as a signer; Backd can't sign for them
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    m => setTransactionMessageFeePayer(address(terms.extra.feePayer), m),
    m => setTransactionMessageComputeUnitLimit(COVERED_COMPUTE_UNITS, m),
    m => setTransactionMessageComputeUnitPrice(BigInt(Math.min(COVERED_PRICE_CAP, pickPriorityFee(fees))), m),
    m => appendTransactionMessageInstructions([
      getTransferCheckedInstruction({ source: from, mint: USDC_MINT, destination: to, authority: supporter, amount: units, decimals: USDC_DECIMALS }),
      { programAddress: address(MEMO_PROGRAM), accounts: [], data: new TextEncoder().encode(memoFor(req.reference)) },
    ], m),
    m => setTransactionMessageLifetimeUsingBlockhash({ blockhash, lastValidBlockHeight }, m),
  );
  const tx = compileTransaction(message);
  return { transaction: getBase64EncodedWireTransaction(tx), message: getBase58Decoder().decode(tx.messageBytes),
    chain: NETWORK.chain, covered: true, feePayer: terms.extra.feePayer };
}

// Could the fee-free transfer be built for this payment from this wallet right now? The same checks as
// buildCoveredTx (all but the wallet's USDC balance), building nothing. Pay by Card (src/card.mjs) asks
// before any card is charged: a supporter's Coinbase wallet holds no SOL, so the fee-free way is the only
// way it can send, and USDC bought while it can't be used would sit in that wallet.
// Keep in step with buildCoveredTx (test/step17-card.mjs checks the two agree).
export async function coverAvailable(req, account) {
  const raw = String(account ?? '').trim();
  if (!isAddress(raw) || !req?.amountAsked || raw === req.recipient) return false;
  const payer = address(raw);
  await refuseSanctioned(payer);
  if (await overShare(req, payer)) return false;
  const srv = await coverOn();
  if (!srv) return false;
  const to = await usdcAccountOf(address(req.recipient));
  const [toOwner, terms] = await Promise.all([
    chain.accountOwner(to).catch(() => null),
    termsFor(srv, req).catch(e => { console.log('feecover: no terms:', e.message); return null; }),
  ]);
  return !!(toOwner && terms && terms.extra.feePayer !== raw);
}

// cover_unavailable: nothing was sent; the popup then asks the wallet for the usual payment instead.
const unavailable = (down = true) => { if (down) downUntil = Date.now() + DOWN_PAUSE_MS;
  return new AccessError('cover_unavailable', 'The service that pays the network fee could not take this payment. Nothing was paid. Try again, and this time your wallet pays the tiny network fee itself.', 503); };
const badTx = () => new AccessError('bad_payment', 'The wallet sent back a payment Backd could not use. Nothing was paid. Try again', 400);

// Read a signed transfer and check it is this supporter's payment for this link, as Backd built it:
// facilitator pays the fee, this link's memo, and every other signer has really signed it.
export function readSigned(base64, req, feePayer) {
  const b64 = String(base64 ?? '');
  if (!b64 || b64.length > MAX_PAYMENT_HEADER) return null;
  let tx, msg;
  try { tx = getTransactionDecoder().decode(getBase64Encoder().encode(b64)); msg = getCompiledTransactionMessageDecoder().decode(tx.messageBytes); }
  catch { return null; }
  const keys = msg.staticAccounts.map(String);
  if (keys[0] !== feePayer) return null;
  const signers = keys.slice(0, msg.header.numSignerAccounts);
  const others = signers.filter(k => k !== feePayer);
  if (others.length !== 1) return null; // exactly one: the supporter
  const sig = tx.signatures[others[0]];
  if (!sig || !nacl.sign.detached.verify(Uint8Array.from(tx.messageBytes), Uint8Array.from(sig), Uint8Array.from(getBase58Encoder().encode(others[0])))) return null;
  const memoIdx = keys.indexOf(MEMO_PROGRAM);
  const memos = msg.instructions.filter(i => i.programAddressIndex === memoIdx);
  if (memos.length !== 1 || new TextDecoder().decode(Uint8Array.from(memos[0].data ?? [])) !== memoFor(req.reference)) return null;
  return { payer: others[0] };
}

const programsIn = b64 => {
  try {
    const m = getCompiledTransactionMessageDecoder().decode(getTransactionDecoder().decode(getBase64Encoder().encode(String(b64))).messageBytes);
    return m.instructions.map(i => String(m.staticAccounts[i.programAddressIndex] ?? '?').slice(0, 8));
  } catch { return []; }
};
// 2. The supporter's wallet signed it: hand it to the facilitator, then check Solana and record it.
// Returns { sent: true, signature } once the developer is seen to have received the price,
// { sent: true, pending: true } when it was sent but Solana hasn't shown it yet (the popup keeps
// checking; the daily sweep finishes it too).
// opts: { ip, resourceUrl (what the facilitator is told the payment is for), payer (the wallet that must have signed) }
export async function settleCovered(req, transaction, { ip, resourceUrl, payer = null } = {}) {
  const dev = await developerByAppId(req.app);
  if (!dev || dev.wallet !== req.recipient) throw new AccessError('unknown_request', 'Unknown payment request', 404);
  if (!req.amountAsked) throw new AccessError('no_amount', 'Pick an amount first');
  const srv = await x402Server().catch(() => { throw unavailable(); });
  const terms = await termsFor(srv, req).catch(() => null);
  if (!terms) throw unavailable();
  const seen = readSigned(transaction, req, terms.extra.feePayer);
  if (!seen || (payer && seen.payer !== payer)) { await securityEvent('bad_signature', ip, 'feecover-tx'); throw badTx(); }
  await refuseSanctioned(seen.payer);
  if (await overShare(req, seen.payer)) throw unavailable(false); // this app's or wallet's share is used up: the usual payment instead
  const payload = { x402Version: 2, accepted: terms, payload: { transaction: String(transaction) },
    resource: { url: resourceUrl, description: `Support ${dev.name} (name your price)`, mimeType: 'application/json' } };
  const bind = payerSignatures(payload);
  if (!bind.length) throw badTx();
  const micro = BigInt(Math.round(req.amountAsked * 10 ** USDC_DECIMALS));

  const lockKey = `feecover:${req.reference}`;
  if (!(await lockOnce(lockKey, 150).catch(() => { throw unavailable(); }))) throw new AccessError('payment_in_progress', 'This payment is already being sent. Wait a moment', 409);
  try {
    let v;
    try { v = await srv.verifyPayment(payload, terms); }
    catch (e) {
      if (e?.name === 'VerifyError') v = { isValid: false, invalidReason: e.invalidReason || e.message };
      else { console.log('feecover: verify failed:', e.message); throw unavailable(); }
    }
    if (v && v.isValid === false) {
      // Say why, in the log: what the network itself says about this transaction, and which programs are
      // in it (a wallet may have added its own). Program ids and numbers only, nothing personal.
      const sim = await chain.simulate(String(transaction)).catch(e => ({ err: `simulate failed: ${e.message}` }));
      console.log('feecover: refused by the facilitator:', v.invalidReason, '| network says:', JSON.stringify(sim.err, (k, x) => typeof x === 'bigint' ? String(x) : x),
        '| units:', sim.units, '| programs:', programsIn(transaction).join(','), '| log:', (sim.logs ?? []).slice(-3).join(' / '));
      if (/insufficient|balance|funds/i.test(String(v.invalidReason))) throw new AccessError('not_enough_usdc', `Your wallet doesn't have ${req.amountAsked} USDC on this network.`);
      if (/blockhash/i.test(JSON.stringify(sim.err ?? '')) || /blockhash|expired/i.test(String(v.invalidReason))) throw new AccessError('too_slow', 'That took a little too long. Nothing was paid. Approve once more for a fresh payment', 409);
      throw new AccessError('cover_refused', 'That payment didn\'t go through. Nothing was paid. Approve once more to try again', 502);
    }
    let s;
    await saveClaim({ key: bind[0], app: dev.appId, email: req.email, micro, wallet: dev.wallet, reference: req.reference }); // before it is sent (src/x402.mjs)
    await Promise.all([countSettle(), countShare(req, seen.payer)]);
    try { s = await srv.settlePayment(payload, terms); }
    catch (e) {
      if (e?.name === 'SettleError') s = { success: false, errorReason: e.errorReason, transaction: e.transaction ?? '' };
      else {
        // Timeout or broken connection: it may or may not have been sent. The claim finds it later by the
        // supporter's signature (finishLost); the popup says "don't pay again".
        console.log('feecover: settle broke off:', e.message);
        return { sent: true, pending: true };
      }
    }
    const sent = String(s?.transaction ?? '');
    if (!s?.success && s?.errorReason !== 'settlement_pending') console.log('feecover: not sent:', s?.errorReason, sent ? '(but it names a transaction)' : '');
    if (!s?.success && !sent) { await claimFailed(bind[0]); throw unavailable(); }
    // Whatever it says, a transaction id means something was sent: Solana decides, before anyone is asked to pay again.
    const got = await receivedOnChain(sent, dev.wallet, CONFIRM_TRIES, bind);
    if (got.micro < micro) {
      if (got.why === 'transaction not found') {
        await claimSent(bind[0], sent, bind).catch(() => {}); // not saved: the first claim is still there
        return { sent: true, pending: true, signature: sent };
      }
      await claimFailed(bind[0]);
      console.log('feecover: sent but not confirmed on chain:', got.why);
      if (got.why === FAILED_ON_CHAIN) throw unavailable(false); // Solana refused it: nothing was paid
      throw new AccessError('not_confirmed', 'Backd could not confirm this payment on Solana. If USDC left your wallet, contact the app.', 502);
    }
    try { await recordPayment({ dev, email: req.email, signature: sent, micro: got.micro, blockTime: got.blockTime, payer: seen.payer, reference: req.reference, claim: bind[0] }); }
    catch (e) { // paid, but the database dropped out: the claim is saved, so the popup waits instead of asking to pay again
      if (e instanceof AccessError) throw e;
      console.log('feecover: paid, not recorded yet:', e.message);
      return { sent: true, pending: true, signature: sent };
    }
    return { sent: true, signature: sent };
  } finally { await unlock(lockKey).catch(() => {}); }
}

// A fee-free payment for this link that was sent but not yet seen on chain: try to finish it now
// (the popup asks while it waits). Nothing to do for normal payments.
export async function finishCoveredFor(reference) {
  const ref = String(reference ?? '');
  for (const { signature } of await sql('select signature from x402_pending where reference = $1', [ref])) await finishPending(signature).catch(() => null);
  for (const { key } of await sql('select key from x402_lost where reference = $1', [ref])) await finishLost(key).catch(() => null);
}
