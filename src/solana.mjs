// Backd's one link to the Solana network, built on Solana's current official JavaScript SDK (Kit).
// Everything else in Backd talks to the chain through `chain` below, so tests can swap in a fake
// chain by replacing its methods, and the network is set in one place.
//
// Settings (environment variables):
//   BACKD_NETWORK    devnet (default, test money) | mainnet (real USDC). THE real-money switch: it sets
//                    the USDC address, the network every answer names, the agent door's network, and
//                    which records are used (real money keeps its own database and Redis keys, store.mjs).
//   BACKD_COMMITMENT confirmed (default) | finalized: how settled a payment must be before it counts.
//                    "confirmed" (about 1 second, the usual choice for small payments) or "finalized"
//                    (about 13 seconds, the strictest).
//   HELIUS_API_KEY   a free Helius key: Backd then reads the chain through Helius, which is faster and
//                    steadier than the public endpoint. Without it Backd uses the public endpoint.
//   BACKD_RPC        any other RPC address (overrides Helius). Mostly for tests.
// Whatever the main connection is, the public endpoint stays as a fallback: if a call to it fails
// (down, rate-limited, out of free credits, key refused), the same call is retried on the public endpoint.
import {
  address, isAddress, createSolanaRpcFromTransport, createDefaultRpcTransport, generateKeyPairSigner,
} from '@solana/kit';
import { findAssociatedTokenPda, TOKEN_PROGRAM_ADDRESS } from '@solana-program/token';

const NETWORKS = {
  devnet: {
    label: 'solana-devnet', chain: 'solana:devnet', name: 'Solana devnet (test money)', testMoney: true,
    usdcMint: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU', // Circle's devnet USDC
    publicRpc: 'https://api.devnet.solana.com', heliusRpc: 'https://devnet.helius-rpc.com',
  },
  mainnet: {
    label: 'solana-mainnet', chain: 'solana:mainnet', name: 'Solana mainnet (real USDC)', testMoney: false,
    usdcMint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', // Circle's mainnet USDC
    publicRpc: 'https://api.mainnet-beta.solana.com', heliusRpc: 'https://mainnet.helius-rpc.com',
  },
};
const netName = String(process.env.BACKD_NETWORK || 'devnet').trim().toLowerCase();
if (!NETWORKS[netName]) throw new Error(`BACKD_NETWORK must be devnet or mainnet, not "${netName}"`);
export const NETWORK = { id: netName, ...NETWORKS[netName] };
export const USDC_MINT = address(NETWORK.usdcMint);
export const COMMITMENT = String(process.env.BACKD_COMMITMENT || 'confirmed').trim().toLowerCase();
if (!['confirmed', 'finalized'].includes(COMMITMENT)) throw new Error(`BACKD_COMMITMENT must be confirmed or finalized, not "${COMMITMENT}"`);
export const USDC_DECIMALS = 6;
export const TOKEN_2022_PROGRAM_ADDRESS = address('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb');

// ---------- the connection, with the public endpoint as a fallback ----------
const helius = (process.env.HELIUS_API_KEY || '').trim();
const primaryUrl = process.env.BACKD_RPC
  || (helius ? `${NETWORK.heliusRpc}/?api-key=${encodeURIComponent(helius)}` : NETWORK.publicRpc);
// Shown on /health so we can see which connection is in use. Never the address itself: it holds the key.
export const RPC_PROVIDER = process.env.BACKD_RPC ? 'custom' : helius ? 'helius' : 'public';
const urls = primaryUrl === NETWORK.publicRpc ? [primaryUrl] : [primaryUrl, NETWORK.publicRpc];
const names = urls.length > 1 ? [RPC_PROVIDER, 'public'] : [RPC_PROVIDER];
const transports = urls.map(url => createDefaultRpcTransport({ url }));
export const RPC_WAIT_MS = 4000; // a service that takes longer is treated as down, so the public one gets its turn in time
// A service in trouble doesn't always fail the HTTP request: it can answer "200 OK" with an error inside (key refused,
// too many requests, internal error). Those codes differ per service, so every error counts as "this service has a
// problem, ask the next one" except these: Solana's own answers about the question, the same whoever is asked.
const ANSWERS = new Set([
  -32602, // invalid params, also "there is no such token account"
  -32002, // the transaction fails its trial run
  -32003, -32006, -32013, // a signature on it is wrong
  -32015, // a transaction version the caller didn't ask for
]);
// One try at one service: its answer, or an error whose `reason` says what went wrong. The reason is only ever a
// number or a fixed word: a service's own words could repeat the RPC address, and the key in it.
async function ask(transport, config) {
  const late = AbortSignal.timeout(RPC_WAIT_MS);
  let r, reason;
  try {
    r = await transport({ ...config, signal: config.signal ? AbortSignal.any([config.signal, late]) : late });
    const code = Number(r?.error?.code); // the SDK reads whole numbers as BigInt
    if (r?.error ? ANSWERS.has(code) : r?.result !== undefined) return r;
    reason = r?.error ? `error ${Number.isFinite(code) ? code : 'without a code'}` : 'not a Solana answer';
  } catch (e) {
    const status = e?.context?.statusCode;
    reason = status ? `HTTP ${status}` : late.aborted ? 'too slow' : 'network error';
  }
  throw Object.assign(new Error('Solana RPC failed'), { reason });
}
const BUSY = new Set(['HTTP 429', 'error 429', 'error -32429']); // "too many requests": worth a short wait and one more try
// Say in the log that a service failed and why, at most once a minute for each reason.
const said = new Map();
function sayFailed(name, method, reason) {
  const k = `${name} ${reason}`;
  if (Date.now() - (said.get(k) ?? 0) < 60_000) return;
  said.set(k, Date.now());
  console.log(`solana: the ${name} connection failed (${reason}) on ${method}`);
}
async function failoverTransport(config) {
  let last;
  for (const [i, t] of transports.entries()) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try { return await ask(t, config); } catch (e) { last = e.reason; }
      if (!BUSY.has(last) || attempt === 2) break;
      await new Promise(r => setTimeout(r, 400 * 2 ** attempt)); // 0.4s, then 0.8s
    }
    sayFailed(names[i], config.payload?.method, last);
  }
  // Keep the error plain: never pass on anything that could carry the RPC address (and its key).
  throw new Error(`Solana RPC unavailable (${last})`);
}
// For /health: each connection asked on its own, so a broken main one shows even while the public one covers for it.
// { helius: 'ok', public: 'HTTP 429' }. Kept for 30 seconds, so opening /health a lot doesn't use up the free allowance.
let checked = { at: 0 };
export function rpcCheck() {
  if (Date.now() - checked.at > 30_000) {
    const payload = { jsonrpc: '2.0', id: 'health', method: 'getLatestBlockhash', params: [{ commitment: 'confirmed' }] };
    checked = { at: Date.now(), result: Promise.all(transports.map((t, i) => ask(t, { payload }).then(r => [names[i], r.error ? `error ${Number(r.error.code)}` : 'ok'], e => [names[i], e.reason]))).then(Object.fromEntries) };
  }
  return checked.result;
}
export const rpc = createSolanaRpcFromTransport(failoverTransport);
// How settled a payment must be to count (reading the chain). New transactions always take a
// "confirmed" blockhash: the usual choice, and it leaves the most time to sign and send.
const C = COMMITMENT;

// ---------- the few chain questions Backd asks (tests replace these with a fake chain) ----------
export const chain = {
  // signatures of transactions that touched an address, newest first: [{signature, err, blockTime}]. before: only older than that one
  async signaturesFor(addr, { limit, before } = {}) {
    const list = await rpc.getSignaturesForAddress(address(String(addr)), { commitment: C, ...(limit ? { limit } : {}), ...(before ? { before } : {}) }).send();
    return list.map(s => ({ signature: s.signature, err: s.err, blockTime: s.blockTime == null ? null : Number(s.blockTime) }));
  },
  // one transaction in a small, plain shape, or null if not found (yet)
  async getTransaction(signature) {
    const tx = await rpc.getTransaction(signature, { commitment: C, encoding: 'jsonParsed', maxSupportedTransactionVersion: 1 }).send();
    if (!tx) return null;
    const bal = arr => (arr ?? []).map(b => ({ accountIndex: b.accountIndex, mint: b.mint, amount: b.uiTokenAmount.amount }));
    return {
      err: tx.meta?.err ?? null,
      blockTime: tx.blockTime == null ? null : Number(tx.blockTime),
      accountKeys: tx.transaction.message.accountKeys.map(k => String(k.pubkey)),
      signatures: (tx.transaction.signatures ?? []).map(String),
      preTokenBalances: bal(tx.meta?.preTokenBalances), postTokenBalances: bal(tx.meta?.postTokenBalances),
    };
  },
  async solBalance(addr) { return BigInt((await rpc.getBalance(address(String(addr)), { commitment: C }).send()).value); },
  // token units in a token account, 0n if the account doesn't exist
  async tokenBalance(tokenAccount) {
    try { return BigInt((await rpc.getTokenAccountBalance(address(String(tokenAccount)), { commitment: C }).send()).value.amount); }
    catch { return 0n; }
  },
  // the program that owns an account, or null if there is no account. Throws if the chain can't be reached.
  async accountOwner(addr) {
    const { value } = await rpc.getAccountInfo(address(String(addr)), { commitment: C, encoding: 'base64' }).send();
    return value ? String(value.owner) : null;
  },
  // send a transaction the supporter's wallet already signed (phone payments, src/payphone.mjs); its signature
  async sendRaw(base64Tx) {
    return String(await rpc.sendTransaction(base64Tx, { encoding: 'base64', preflightCommitment: 'confirmed', maxRetries: 5n }).send());
  },
  // what the network would do with a transaction, without sending it (signatures not checked): for logs
  async simulate(base64Tx) {
    const { value } = await rpc.simulateTransaction(base64Tx, { encoding: 'base64', sigVerify: false, replaceRecentBlockhash: false, commitment: 'confirmed' }).send();
    return { err: value.err ?? null, units: value.unitsConsumed == null ? null : Number(value.unitsConsumed), logs: (value.logs ?? []).slice(-12) };
  },
  async latestBlockhash() { return (await rpc.getLatestBlockhash({ commitment: 'confirmed' }).send()).value; },
  // recent priority fees (micro-lamports per compute unit) paid by transactions touching these accounts
  async recentPriorityFees(addrs) {
    const list = await rpc.getRecentPrioritizationFees(addrs.map(a => address(String(a)))).send();
    return list.map(f => Number(f.prioritizationFee));
  },
};

// Successful transactions of one token account between two moments (seconds), newest first, a page of 1,000 at a time.
// whole: false when it didn't reach back to `from` (too many transactions, or the time is missing). Throws like the rest.
export const HISTORY_PAGES = 5;
export async function historyBetween(tokenAccount, from, to = Infinity) {
  const found = []; let before;
  for (let page = 0; page < HISTORY_PAGES; page++) {
    const list = await chain.signaturesFor(tokenAccount, { limit: 1000, ...(before ? { before } : {}) });
    found.push(...list.filter(s => !s.err && (s.blockTime == null || (s.blockTime >= from && s.blockTime <= to))).map(s => s.signature));
    const last = list.at(-1);
    if (list.length < 1000 || (last.blockTime != null && last.blockTime < from)) return { signatures: found, whole: true };
    before = last.signature;
  }
  return { signatures: found, whole: false };
}

// ---------- small helpers ----------
export const isWalletAddress = s => typeof s === 'string' && isAddress(s.trim());
// The developer's (or supporter's) USDC account: the standard "associated token account".
export async function usdcAccountOf(owner) {
  const [ata] = await findAssociatedTokenPda({ owner: address(String(owner)), mint: USDC_MINT, tokenProgram: TOKEN_PROGRAM_ADDRESS });
  return ata;
}
// A one-time Solana Pay reference: a fresh random public key that holds nothing.
export const newReference = async () => (await generateKeyPairSigner()).address;

// A Solana Pay "transfer request" link, exactly as the spec writes it (https://docs.solanapay.com/spec):
//   solana:<recipient>?amount=<decimal>&spl-token=<mint>&reference=<ref>&label=<..>&message=<..>
// (Backd used @solana/pay's encodeURL for this; that package is pinned to an older Kit, so it was
// dropped and this follows the same rules: plain decimal amount, values percent-encoded.)
export function solanaPayUrl({ recipient, amount = null, splToken = USDC_MINT, reference, label, message }) {
  const q = [];
  if (amount != null) q.push(['amount', decimalString(amount)]);
  if (splToken) q.push(['spl-token', String(splToken)]);
  for (const r of [].concat(reference ?? [])) q.push(['reference', String(r)]);
  if (label) q.push(['label', label]);
  if (message) q.push(['message', message]);
  return `solana:${encodeURIComponent(String(recipient))}` + (q.length ? '?' + q.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&') : '');
}
// 2.5 -> "2.5", 0.1 -> "0.1", 1000 -> "1000": no exponent, at most 6 decimals (USDC's precision)
export function decimalString(n) {
  const x = Number(n);
  if (!Number.isFinite(x) || x < 0) throw new Error('amount must be a positive number');
  return x.toFixed(USDC_DECIMALS).replace(/\.?0+$/, '') || '0';
}
// The reverse, for wallets and test tools.
export function parseSolanaPayUrl(url) {
  const u = new URL(url);
  if (u.protocol !== 'solana:') throw new Error('not a solana: link');
  const p = u.searchParams;
  return { recipient: decodeURIComponent(u.pathname), amount: p.get('amount'), splToken: p.get('spl-token'),
    reference: p.getAll('reference'), label: p.get('label'), message: p.get('message') };
}
