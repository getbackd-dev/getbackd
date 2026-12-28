// Paying from a phone's own browser (Safari, Chrome) with a wallet app, without leaving that browser.
//
// A phone browser has no wallet inside it. Before, the Phantom and Solflare buttons opened the page
// inside the wallet app's own browser. Now the wallet app is asked through its documented deeplinks
// and sends the supporter back to the page they were on:
//   1. "connect": the wallet shares its public address (first time only, see "remembered" below)
//   2. "signTransaction": the wallet shows the payment (supporter -> developer, the usual transfer built
//      by paytx.mjs), the supporter approves, and the wallet hands back the SIGNED transaction
//   3. Backd sends that signed transaction to the Solana network, exactly as signed. When the fee-free way is
//      on (src/feecover.mjs), the transfer names Coinbase's x402 facilitator as fee payer instead, and
//      Backd hands the signed transfer to the facilitator, which pays the SOL fee and sends it: the
//      supporter needs no SOL. If the facilitator is not answering, the next approval is the usual one.
// Phantom: https://docs.phantom.com/phantom-deeplinks (connect, signTransaction; its signAndSendTransaction
// deeplink is deprecated, which is why Backd sends the signed transaction itself).
// Solflare uses the same scheme: https://docs.solflare.com/solflare/technical/deeplinks
//
// Money: the transfer goes straight from the supporter's wallet to the developer's wallet. Backd builds it
// unsigned, never holds a key and can't change it after the wallet signs (any change breaks the signature);
// it only passes the signed transaction on to the network, which anyone could do.
//
// By the book (same rules as the dashboard's phone sign-in, src/dash.mjs):
//  - each payment flow lives on the server for as long as its payment link (30 minutes), found by a random
//    token that only the browser that started it holds (in that site's storage), and every call must also
//    carry the payment's claim secret: a flow can't be continued from another browser
//  - a fresh encryption key per flow (the docs advise a new key per connect); answers are NaCl boxes
//  - the way back is the page the supporter was on, and only on the site that asked (its Origin)
//  - the signed transaction must be the supporter's (fee payer = the connected wallet, signature checked)
//    and carry this payment's reference; Backd sends nothing else
//  - after a payment, the phone remembers the wallet (90 days) so the next payment is ONE trip
//    (signTransaction only). What is remembered (address, the connect's key, the wallet's session) is
//    stored here encrypted with a key that only that browser holds; neither side alone can use it,
//    and it can't pay anything by itself: the wallet still shows and asks for every payment.
import crypto from 'crypto';
import nacl from 'tweetnacl';
import {
  isAddress, getBase58Encoder, getBase58Decoder, getBase64Encoder,
  getTransactionDecoder, getCompiledTransactionMessageDecoder,
} from '@solana/kit';
import { kvSet, kvGet, kvDel, now, securityEvent } from './store.mjs';
import { chain, NETWORK } from './solana.mjs';
import { buildPayTx } from './paytx.mjs';
import { buildCoveredTx, settleCovered } from './feecover.mjs';
import { AccessError } from './access.mjs';

export const WALLETS = {
  phantom: { name: 'Phantom', base: 'https://phantom.com/ul/v1/', keyParam: 'phantom_encryption_public_key' },
  solflare: { name: 'Solflare', base: 'https://solflare.com/ul/v1/', keyParam: 'solflare_encryption_public_key' },
};
export const REMEMBER_DAYS = 90;
export const STEP_PARAM = 'backd_wallet';
// what the wallets add to the way back; the widget hands exactly these on, nothing else
export const ANSWER_PARAMS = ['errorCode', 'errorMessage', 'nonce', 'data', ...Object.values(WALLETS).map(w => w.keyParam)];
const CLUSTER = NETWORK.id === 'mainnet' ? 'mainnet-beta' : 'devnet';

const sha = x => crypto.createHash('sha256').update(x).digest('hex');
const toB58 = b => getBase58Decoder().decode(Uint8Array.from(b));
const fromB58 = (s, max) => {
  s = String(s ?? '');
  if (!s || s.length > max || !/^[1-9A-HJ-NP-Za-km-z]+$/.test(s)) return null;
  try { return Uint8Array.from(getBase58Encoder().encode(s)); } catch { return null; }
};
const b64 = b => Buffer.from(b).toString('base64');
const short = a => `${a.slice(0, 4)}…${a.slice(-4)}`;
const gone = () => new AccessError('no_phone_payment', 'This payment was started in another browser or took too long. Start again here', 409);
const cancelled = () => new AccessError('cancelled', 'Payment cancelled in the wallet. Nothing was paid', 400);
const badAnswer = () => new AccessError('bad_answer', 'The wallet app sent back something Backd could not read. Try again', 400);

// The page to come back to: the one the supporter was on, on the site that asked.
export function wayBack(back, origin) {
  let u;
  try { u = new URL(String(back ?? '')); } catch { throw new AccessError('bad_back', 'Could not read this page\'s address'); }
  const local = u.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(u.hostname);
  if ((u.protocol !== 'https:' && !local) || u.username || u.password || String(back).length > 1500)
    throw new AccessError('bad_back', 'Paying through a wallet app needs a secure (https) page');
  if (origin && origin !== 'null' && u.origin !== origin) throw new AccessError('bad_back', 'The page address must be on the site that asks');
  u.hash = '';
  for (const k of [STEP_PARAM, ...ANSWER_PARAMS]) u.searchParams.delete(k);
  return u;
}
const backTo = (back, step) => { const u = new URL(back); u.searchParams.set(STEP_PARAM, step); return u.href; };

const flowKey = token => `pphone:${sha(String(token))}`;
async function loadFlow(token, req) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) throw gone();
  const f = await kvGet(flowKey(token));
  if (!f || f.reference !== req.reference || f.exp <= now()) throw gone();
  return f;
}
const saveFlow = (token, f) => kvSet(flowKey(token), f, Math.max(1, Math.ceil((f.exp - now()) / 1e3)));

// The remembered wallet: "<record id>.<key>", held by the supporter's browser; the record is sealed with the key.
async function loadRemembered(value) {
  const m = /^([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/.exec(String(value ?? ''));
  if (!m) return null;
  const rec = await kvGet(`pwlink:${sha(m[1])}`);
  const key = Buffer.from(m[2], 'base64url');
  if (!rec || key.length !== 32) return null;
  const out = nacl.secretbox.open(Buffer.from(rec.box, 'base64'), Buffer.from(rec.n, 'base64'), key);
  if (!out) return null;
  try {
    const j = JSON.parse(Buffer.from(out).toString('utf8'));
    if (!WALLETS[j.wallet] || !isAddress(String(j.address ?? '')) || !j.shared || !j.session || !j.pub) return null;
    return { wallet: j.wallet, address: j.address, pub: j.pub, shared: j.shared, session: j.session, rid: m[1], key: m[2] };
  } catch { return null; }
}
async function remember(c, old) {
  const rid = old?.rid ?? crypto.randomBytes(16).toString('base64url'), key = old?.key ?? crypto.randomBytes(32).toString('base64url');
  const n = nacl.randomBytes(24);
  const box = nacl.secretbox(Buffer.from(JSON.stringify({ wallet: c.wallet, address: c.address, pub: c.pub, shared: c.shared, session: c.session })), n, Buffer.from(key, 'base64url'));
  await kvSet(`pwlink:${sha(rid)}`, { n: b64(n), box: b64(box) }, REMEMBER_DAYS * 86400);
  return `${rid}.${key}`;
}
async function forget(value) {
  const m = /^([A-Za-z0-9_-]{22})\./.exec(String(value ?? ''));
  if (m) await kvDel(`pwlink:${sha(m[1])}`);
}

// Open the wallet's encrypted answer (NaCl box, as in the wallets' docs).
async function openAnswer(a, shared, ip) {
  const nonce = fromB58(a?.nonce, 64), data = fromB58(a?.data, 8000);
  const out = nonce?.length === 24 && data ? nacl.box.open.after(data, nonce, Buffer.from(shared, 'base64')) : null;
  if (out) try { const j = JSON.parse(Buffer.from(out).toString('utf8')); if (j && typeof j === 'object') return j; } catch {}
  await securityEvent('bad_signature', ip, 'phone-pay');
  throw badAnswer();
}
const answerOf = raw => Object.fromEntries(ANSWER_PARAMS.filter(k => raw?.[k] != null).map(k => [k, String(raw[k]).slice(0, 8000)]));

// 1. A phone browser starts paying with a wallet app: a connect link per wallet. If this browser paid with
// a wallet before (remembered), that wallet goes straight to the payment instead: one trip.
export async function phoneStart(req, b, origin) {
  const back = wayBack(b.back, origin);
  const keys = nacl.box.keyPair();
  const token = crypto.randomBytes(32).toString('base64url');
  const rem = await loadRemembered(b.remembered);
  const f = { reference: req.reference, back: back.href, secret: b64(keys.secretKey), pub: toB58(keys.publicKey),
    exp: Math.min(req.expiresAt, now() + 30 * 60e3), conn: rem ? { ...rem, quick: true } : null };
  await saveFlow(token, f);
  const q = new URLSearchParams({ app_url: back.origin, dapp_encryption_public_key: f.pub, redirect_link: backTo(back, 'connect'), cluster: CLUSTER });
  const links = Object.fromEntries(Object.entries(WALLETS).map(([id, w]) => [id, `${w.base}connect?${q}`]));
  return { token, links, remembered: rem ? { wallet: rem.wallet, name: WALLETS[rem.wallet].name, address: short(rem.address) } : null,
    forget: b.remembered && !rem ? true : undefined };
}

// The "sign this payment" link for a connected wallet. Made fresh each time it is asked for: the transfer
// carries a recent blockhash, which the network accepts for about a minute, so the page asks again
// every so often while it waits for a tap.
export async function phoneSignLink(req, b) {
  const f = await loadFlow(b.token, req);
  if (!f.conn) throw gone();
  // fee-free first (the facilitator pays the SOL fee); the usual transfer when that can't be used
  const built = (!f.noCover && await buildCoveredTx(req, f.conn.address)) || await buildPayTx(req, f.conn.address);
  const txBytes = getBase64Encoder().encode(built.transaction);
  const nonce = nacl.randomBytes(24);
  const payload = nacl.box.after(Buffer.from(JSON.stringify({ transaction: toB58(txBytes), session: f.conn.session })), nonce, Buffer.from(f.conn.shared, 'base64'));
  const q = new URLSearchParams({ dapp_encryption_public_key: f.conn.pub, nonce: toB58(nonce),
    redirect_link: backTo(f.back, 'sign'), payload: toB58(payload) });
  return { link: `${WALLETS[f.conn.wallet].base}signTransaction?${q}`, wallet: f.conn.wallet, name: WALLETS[f.conn.wallet].name, address: short(f.conn.address) };
}

// 2. The wallet app came back from "connect" with its address: keep the connection, answer with the payment link.
export async function phoneConnect(req, b, ip) {
  const f = await loadFlow(b.token, req);
  const a = answerOf(b.answer);
  if (a.errorCode !== undefined) throw cancelled();
  const id = Object.keys(WALLETS).find(k => a[WALLETS[k].keyParam] !== undefined);
  const theirs = id && fromB58(a[WALLETS[id].keyParam], 64);
  if (!theirs || theirs.length !== 32) throw badAnswer();
  const shared = b64(nacl.box.before(theirs, Buffer.from(f.secret, 'base64')));
  const got = await openAnswer(a, shared, ip);
  const address = String(got.public_key ?? got.address ?? ''), session = String(got.session ?? '');
  if (!isAddress(address) || !session || session.length > 2000) throw badAnswer();
  f.conn = { wallet: id, address, pub: f.pub, shared, session };
  await saveFlow(b.token, f);
  return phoneSignLink(req, b);
}

// 3. The wallet app came back with the signed payment: check it is this supporter's payment, send it as signed.
export async function phoneFinish(req, b, ip, resourceUrl) {
  const f = await loadFlow(b.token, req);
  if (!f.conn) throw gone();
  const a = answerOf(b.answer);
  if (a.errorCode !== undefined) {
    // the wallet refused a remembered connection (not a plain "cancel"): forget it, the next payment connects again
    if (f.conn.quick && String(a.errorCode) !== '4001') { await forget(b.remembered); f.conn = null; await saveFlow(b.token, f); return { forget: true, error: 'reconnect' }; }
    throw cancelled();
  }
  const got = await openAnswer(a, f.conn.shared, ip);
  const raw = fromB58(got.transaction, 4000);
  let tx, msg;
  try { tx = getTransactionDecoder().decode(raw); msg = getCompiledTransactionMessageDecoder().decode(tx.messageBytes); } catch { throw badAnswer(); }
  const keys = msg.staticAccounts.map(String);
  if (keys[0] !== f.conn.address) return finishCovered(req, b, f, raw, ip, resourceUrl); // fee-free: someone else pays the fee
  const sig = tx.signatures[f.conn.address];
  const signedByPayer = keys[0] === f.conn.address && sig && nacl.sign.detached.verify(Uint8Array.from(tx.messageBytes), Uint8Array.from(sig), Uint8Array.from(getBase58Encoder().encode(f.conn.address)));
  if (!signedByPayer || !keys.includes(req.reference)) { await securityEvent('bad_signature', ip, 'phone-pay-tx'); throw badAnswer(); }
  const { signature = toB58(sig) } = await sendSigned(Buffer.from(raw).toString('base64'));
  return { sent: true, signature, remembered: await rememberAfter(b, f).catch(() => undefined) }; // sent is sent, whatever else fails
}
// Send a signed payment. "Not sent" is only said when that is certain: told so by mistake, a supporter pays twice.
export async function sendSigned(base64) {
  try { return { sent: true, signature: await chain.sendRaw(base64) }; }
  catch (e) {
    const why = `${e?.message} ${e?.cause?.message ?? ''}`; // Solana's reason is in the cause: the message only says "simulation failed"
    if (/already been processed/i.test(why)) return { sent: true }; // the first try did arrive
    if (/RPC unavailable/i.test(why)) return { sent: true };        // no answer: it may have, so the page keeps watching for it
    if (/blockhash/i.test(why)) throw new AccessError('too_slow', 'That took a little too long. Tap the wallet again to approve a fresh payment', 409);
    throw new AccessError('send_failed', 'The payment could not be sent. Check your wallet has the USDC and a little SOL, then try again', 400);
  }
}
// After a payment was sent: remember this wallet on this browser (one trip next time), and end the flow.
async function rememberAfter(b, f) {
  const old = f.conn.quick ? await loadRemembered(b.remembered) : null;
  const same = old && old.address === f.conn.address && old.wallet === f.conn.wallet;
  if (b.remembered && !same) await forget(b.remembered);
  const rememberAs = await remember(f.conn, same ? old : null);
  await kvDel(flowKey(b.token));
  return rememberAs;
}
// The wallet signed the fee-free transfer: the facilitator checks it, pays the fee and sends it
// (settleCovered also checks it is this link's payment and that the connected wallet signed it).
// Facilitator not answering: nothing was sent; the next approval is the usual payment.
async function finishCovered(req, b, f, raw, ip, resourceUrl) {
  try {
    const r = await settleCovered(req, Buffer.from(raw).toString('base64'), { ip, resourceUrl, payer: f.conn.address });
    return { sent: true, pending: !!r.pending, remembered: await rememberAfter(b, f).catch(() => undefined) };
  } catch (e) {
    if (e.code === 'cover_unavailable') { f.noCover = true; await saveFlow(b.token, f); }
    throw e;
  }
}
