// Backd step 1: payment matching on Solana (devnet by default; BACKD_NETWORK in src/solana.mjs).
// Backd never holds funds or keys of the developer: it only creates a payment
// request (a Solana Pay link) and watches the public chain.
import { chain, rpc, USDC_MINT, NETWORK, usdcAccountOf, newReference, solanaPayUrl } from './solana.mjs';

export { chain, rpc, USDC_MINT, NETWORK };
export const ACTIVE_DAYS = 30;
export const REQUEST_TTL_MIN = 30; // a request link is valid this long
export const LATE_DAYS = 2;        // a payment that lands after that still counts, for as long as the link is kept (prune)
export const LATE_MAX = 100;       // how many such links one look covers

import { sql, tx, now, allowErase, SECURITY_EVENTS_KEEP_DAYS, TOOL_CALLS_KEEP_DAYS } from './store.mjs';
import { linkOf, toMicro, addPayment, giveAccess, supporterOf } from './records.mjs';
// Supporter access is per app: paying app A does not unlock app B, even when both send money to
// the same wallet. (Anyone can register an app with any public wallet address, so keying by wallet
// would let a stranger's app see, and count, another developer's supporters.)
// The scope is the app id; the bare step-1 prototype, which has no apps, uses the wallet.
export const supporterKey = (scope, email) => `${String(scope)}:${email.trim().toLowerCase()}`;
const scopeOf = req => req.app ?? req.recipient;

// ---------- 1. create a payment request for an email ----------
// amount (optional, in USDC) is the price the supporter named in the widget. It goes into
// the link so the wallet opens with it filled in. Any amount that arrives still counts.
// extra: { app, minUsdc, claimHash, renew }. guard(q) runs in the same transaction (e.g. a rate limit).
export async function createRequest(email, developer, amount = null, extra = {}, guard = async () => {}) {
  const reference = await newReference(); // one-time, random, holds nothing
  const recipient = String(developer);
  const t = now();
  await tx(async q => {
    await guard(q);
    await q(`insert into pay_links (reference, email, recipient, mint, app, status, created_at, expires_at, amount_asked_micro, min_micro, claim_hash, renew)
      values ($1, $2, $3, $4, $5, 'pending', $6, $7, $8, $9, $10, $11)`,
    [reference, email.trim().toLowerCase(), recipient, String(USDC_MINT), extra.app ?? null, t, t + REQUEST_TTL_MIN * 60e3,
      amount != null ? toMicro(amount) : null, extra.minUsdc != null ? toMicro(extra.minUsdc) : null, extra.claimHash ?? null, !!extra.renew]);
  });
  // without an amount the supporter names their price in the wallet instead
  const url = solanaPayUrl({ recipient, splToken: USDC_MINT, reference, amount,
    label: 'Backd', message: NETWORK.testMoney ? 'Support this app (test money)' : 'Support this app' });
  return { reference, url };
}

// ---------- 2. verify one transaction against a request ----------
export async function verify(signature, req) {
  const tx = await chain.getTransaction(signature);
  if (!tx) return { ok: false, why: 'transaction not found yet' };
  if (tx.err) return { ok: false, why: 'transaction failed on chain' };
  const keys = tx.accountKeys;
  if (!keys.includes(req.reference)) return { ok: false, why: 'reference not in transaction' };
  // What did the developer's USDC account actually receive? Use balance change,
  // which works whatever instruction shape the wallet used.
  const devAta = await usdcAccountOf(req.recipient);
  const idx = keys.indexOf(devAta);
  const bal = (arr) => arr?.find(b => b.accountIndex === idx && b.mint === USDC_MINT);
  const pre = idx < 0 ? null : bal(tx.preTokenBalances);
  const post = idx < 0 ? null : bal(tx.postTokenBalances);
  const received = post ? BigInt(post.amount) - BigInt(pre?.amount ?? '0') : 0n;
  if (received <= 0n) {
    const otherMints = [...new Set((tx.postTokenBalances || []).map(b => b.mint))].filter(m => m !== USDC_MINT);
    return { ok: false, why: otherMints.length ? `not USDC (token ${otherMints[0]})` : 'developer received no USDC' };
  }
  return { ok: true, amountUsdc: Number(received) / 1e6, blockTime: tx.blockTime,
    payer: keys[0] };
}

// ---------- 3. the watcher: check open payment requests on chain ----------
// Runs on a timer on an always-on server, and on demand on a host without one (Vercel): when the
// widget asks "paid yet?", when a supporter is checked, and once a day as a sweep.
// The chain lookups are slow, so it works on a snapshot and writes its results back into a
// fresh copy at the end. Anything the API saved meanwhile (new links, codes) is kept.
export const watchOnce = (log = console.log) => checkRequests({}, log);
// which: {} for every open link, or { reference } / { email, scope } / { references: [...] }.
// late: true also looks again at links that ran out in the last LATE_DAYS (newest first, LATE_MAX at most): a wallet
// can send the payment after the link's 30 minutes, and that person paid. Not on every check (each link is a question
// to Solana): once a day in the sweep, and when someone types an email code.
// The chain lookups are slow, so they run outside any transaction; each result is then saved in a
// short transaction of its own (a payment already saved by someone else is simply skipped).
export async function checkRequests(which = {}, log = () => {}) {
  const where = [which.late ? "status in ('pending', 'expired')" : "status = 'pending'"], args = [];
  if (which.late) { args.push(now() - LATE_DAYS * 864e5); where.push(`created_at > $${args.length}`); }
  if (which.reference) { args.push(which.reference); where.push(`reference = $${args.length}`); }
  if (which.references) { args.push(which.references); where.push(`reference = any($${args.length})`); }
  if (which.email) { args.push(which.email); where.push(`email = $${args.length}`); }
  if (which.scope) { args.push(which.scope); where.push(`coalesce(app, recipient) = $${args.length}`); }
  const open = (await sql(`select * from pay_links where ${where.join(' and ')} order by created_at${which.late ? ` desc limit ${LATE_MAX}` : ''}`, args)).map(linkOf);
  for (const req of open) {
    let sigs;
    try {
      // every tx that included this reference key
      sigs = await chain.signaturesFor(req.reference);
    } catch (e) { log(`  rpc error for ${req.email}: ${e.message}`); continue; }
    if (!sigs.length) {
      if (req.status === 'pending' && now() > req.expiresAt) {
        await sql("update pay_links set status = 'expired' where reference = $1 and status = 'pending'", [req.reference]);
        log(`  ${req.email}: request expired, nothing paid`);
      }
      continue;
    }
    const list = sigs.reverse().map(s => s.signature);  // oldest first
    const seen = new Set((await sql('select signature from payments where signature = any($1) union select signature from rejected where signature = any($1)', [list])).map(r => r.signature));
    for (const sig of list) {
      if (seen.has(sig)) continue; // idempotent
      const v = await verify(sig, req);
      // Below the app's minimum (only possible by changing the amount by hand): no access.
      if (v.ok && req.minUsdc && v.amountUsdc + 1e-9 < req.minUsdc) Object.assign(v, { ok: false, why: `below the minimum of ${req.minUsdc} USDC` });
      if (!v.ok) {
        if (v.why === 'transaction not found yet') continue;
        await sql('insert into rejected (signature, reference, email, why, at) values ($1, $2, $3, $4, $5) on conflict (signature) do nothing',
          [sig, req.reference, req.email, v.why, now()]);
        log(`  REJECTED ${req.email}: ${v.why} (${sig.slice(0, 12)}…)`);
        continue;
      }
      const until = v.blockTime * 1000 + ACTIVE_DAYS * 864e5;
      await tx(async q => {
        const added = await addPayment(q, { signature: sig, reference: req.reference, email: req.email, app: req.app,
          amountUsdc: v.amountUsdc, payer: v.payer, paidAt: v.blockTime * 1000 }, now());
        if (!added) return; // another server copy saved it a moment ago
        await q("update pay_links set status = 'paid', signature = $2 where reference = $1", [req.reference, sig]);
        await giveAccess(q, { scope: scopeOf(req), email: req.email, app: req.app, developer: req.recipient, until, lastPayment: sig });
      });
      log(`  MATCHED ${req.email}: ${v.amountUsdc} USDC, active until ${new Date(until).toISOString().slice(0, 10)}`);
      break;
    }
  }
}

// How long Backd keeps personal data (these numbers are promised in the privacy policy):
export const KEEP_AFTER_ACCESS_DAYS = 365; // payments + supporter records: 12 months after access ends
export const KEEP_REJECTED_DAYS = 30;      // notes on payments that didn't count
// Housekeeping, run by the daily sweep: drop finished payment links and spent codes after a couple
// of days, notes on rejected payments after 30 days, and payment + supporter records 12 months
// after the access they gave has ended.
export async function prune() {
  const t = now(), old = t - 2 * 864e5, keepFrom = t - KEEP_AFTER_ACCESS_DAYS * 864e5;
  await tx(async q => {
    const n = async (text, args) => (await q(`with gone as (${text} returning 1) select count(*)::int as n from gone`, args))[0].n;
    // links live 30 minutes; after 2 days drop them whatever happened (a link whose only payment was
    // rejected stays "pending", and would otherwise keep its email forever)
    const links = await n('delete from pay_links where created_at < $1', [old]);
    const codes = await n(`delete from codes where coalesce(expires_at, 0) < $1
      and not exists (select 1 from jsonb_array_elements_text(sends) s where s::bigint > $2)`, [old, t - 3600e3]);
    await q('delete from limit_hits where at < $1', [t - 864e5]);
    const supporters = await n('delete from supporters where active_until < $1', [keepFrom]);
    // a payment's own access ended ACTIVE_DAYS after it was made
    const oldPays = (await q('select count(*)::int as n from payments where paid_at + $2 < $1', [keepFrom, ACTIVE_DAYS * 864e5]))[0].n;
    if (oldPays) {
      await allowErase(q, 'retention: 12 months after access ended', { payments: oldPays });
      await q('delete from payments where paid_at + $2 < $1', [keepFrom, ACTIVE_DAYS * 864e5]);
    }
    const rejected = await n('delete from rejected where at < $1', [t - KEEP_REJECTED_DAYS * 864e5]);
    // newsletter sign-ups never confirmed: gone once the 2-day link has expired
    const unconfirmed = await n("delete from newsletter where status = 'pending' and asked_at < $1", [old]);
    await q('delete from security_events where at < $1', [t - SECURITY_EVENTS_KEEP_DAYS * 864e5]);
    await q('delete from tool_calls where at < $1', [t - TOOL_CALLS_KEEP_DAYS * 864e5]);
    await q(`insert into data_changes (at, action, tbl, count, reason) select $1, 'delete', tbl, c, 'retention'
      from (values ('pay_links', $2::int), ('codes', $3::int), ('supporters', $4::int), ('rejected', $5::int), ('newsletter', $6::int)) v(tbl, c) where c > 0`,
    [t, links, codes, supporters, rejected, unconfirmed]);
  });
}

// ---------- 4. the yes/no question: paid this app in the last 30 days? ----------
// Settles this email's open payment links first, so a payment is never missed just because
// nothing was watching (e.g. the supporter closed the page while the wallet was sending).
// scope = the app id (or, for the bare step-1 prototype, the developer's wallet).
export async function supporterStatus(email, scope) {
  const e = String(email).trim().toLowerCase(), sc = String(scope);
  await checkRequests({ email: e, scope: sc });
  const s = supporterOf((await sql('select * from supporters where scope = $1 and email = $2', [sc, e]))[0]);
  return { active: !!s && s.activeUntil > now(), activeUntil: s?.activeUntil ?? null };
}
export const isActive = async (email, developer) => (await supporterStatus(email, developer)).active;

// Supporters saved before access was per app were keyed by wallet. Give each such record to the
// apps that already existed with that wallet when it was paid, then drop the old key. Runs once.
export async function migrateSupporters() {
  const legacy = await sql(`select s.* from supporters s where s.app is null and left(s.scope, 4) <> 'app_'
    and exists (select 1 from apps a where a.wallet = s.developer)`);
  if (!legacy.length) return;
  await tx(async q => {
    for (const s of legacy) {
      const paidAt = (await q('select paid_at from payments where signature = $1', [s.last_payment]))[0]?.paid_at ?? Infinity;
      const apps = await q('select app_id, created_at from apps where wallet = $1', [s.developer]);
      let moved = false;
      for (const a of apps) if ((a.created_at ?? 0) <= paidAt) {
        await giveAccess(q, { scope: a.app_id, email: s.email, app: a.app_id, developer: s.developer, until: s.active_until, lastPayment: s.last_payment });
        moved = true;
      }
      if (moved) await q('delete from supporters where scope = $1 and email = $2', [s.scope, s.email]);
    }
  });
}

// ---------- 5. orphans: USDC that reached the developer but matched no request ----------
export async function orphans(developer) {
  const sigs = (await chain.signaturesFor(await usdcAccountOf(developer), { limit: 100 })).filter(s => !s.err).map(s => s.signature);
  const known = new Set((await sql('select signature from payments where signature = any($1)', [sigs])).map(r => r.signature));
  return sigs.filter(s => !known.has(s));
}
