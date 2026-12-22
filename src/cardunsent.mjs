// Pay by Card, "never stuck": a card payment whose USDC isn't sent on to the app.
//
// After Apple Pay the USDC lands in the supporter's own wallet; sending it to the app is their own separate tap on the
// card screen (src/card/frame-src.mjs, "two separate flows", 2026-12-21). That needs their Coinbase sign-in in that
// screen: Backd can't send for them later (no delegated signing, by rule). If they leave first, the USDC waits in their own wallet. This
// file keeps a small record of such a payment so Backd can send ONE reminder email, and so the card screen (or
// your-backd.example.com/wallet) can offer "Send to <app>" for the payment that was made, or "Take My Wallet With Me".
//
// The record (table card_unsent): Coinbase's order id, the email Coinbase's sign-in proved, the supporter's own
// wallet (public address), the app, the payment link and the amount. Made when Coinbase is asked for the order;
// counts as "paid" only once Coinbase says the order is COMPLETED. Removed when it is sent, when the wallet no
// longer holds the USDC, when Coinbase never finishes the order, on a privacy request, and after 30 days.
//
// Switch: UNSENT_RECORDS (on; privacy policy line approved by the owner 2026-12-09). Off: no record is made and no
// reminder is sent (the card screen still offers what the wallet holds, from the chain alone).
// The record is a note, never money: the USDC stays in the supporter's own Coinbase wallet, which Backd's servers can't sign for.
import { sql, now, lockOnce, unlock } from './store.mjs';
import { toMicro, toUsdc } from './records.mjs';
import { sendCardReminder } from './email.mjs';
import { SITE_URL } from '../site.config.mjs';

export let UNSENT_RECORDS = true; // on since 2026-12-09, with the privacy policy line the owner approved
export const _unsentRecords = on => { UNSENT_RECORDS = !!on; };
export const UNSENT_KEEP_DAYS = 30;
export const REMIND_AFTER_MS = 30 * 60e3;   // the one reminder goes out no sooner than this after Coinbase said "done"
export const ORDER_GIVE_UP_MS = 2 * 3600e3; // an order Coinbase hasn't finished by then is forgotten (no card was charged for it)
export const SWEEP_EACH = 20;               // rows looked at per run (each can cost a Coinbase or Solana call)
const walletLink = () => `${(process.env.BACKD_PUBLIC_URL || SITE_URL).replace(/\/$/, '')}/wallet`;

export async function noteOrder({ orderId, email, wallet, app, reference, amount }) {
  if (!UNSENT_RECORDS) return;
  await sql(`insert into card_unsent (order_id, email, wallet, app, reference, amount_micro, created_at)
    values ($1, $2, $3, $4, $5, $6, $7) on conflict (order_id) do nothing`,
  [orderId, String(email).trim().toLowerCase(), wallet, app, reference, toMicro(amount), now()]);
}
// Coinbase said the order is done (seen by the card screen's check, the order route, or the sweep).
export async function notePaid(orderId) {
  if (!UNSENT_RECORDS) return;
  await sql('update card_unsent set paid_at = coalesce(paid_at, $2) where order_id = $1', [orderId, now()]);
}
// The fee-free payment for this payment link went through: nothing is waiting any more.
export async function noteSent(reference) {
  if (!UNSENT_RECORDS) return;
  await sql('delete from card_unsent where reference = $1', [String(reference ?? '')]);
}
// They took the wallet with them (Coinbase's export frame): no reminder, nothing to offer.
export async function noteKept(wallet) {
  if (!UNSENT_RECORDS) return;
  await sql('update card_unsent set kept_at = coalesce(kept_at, $2) where wallet = $1', [wallet, now()]);
}
// The card payment waiting in this wallet, oldest first, if its USDC is still there (else it is forgotten).
// held: what the wallet holds now, in micro-USDC (BigInt).
export async function waitingFor(wallet, held) {
  if (!UNSENT_RECORDS) return null;
  const rows = await sql(`select * from card_unsent where wallet = $1 and paid_at is not null and kept_at is null
    and created_at > $2 order by paid_at asc`, [wallet, now() - UNSENT_KEEP_DAYS * 864e5]);
  for (const r of rows) {
    if (BigInt(r.amount_micro) <= held) return { orderId: r.order_id, email: r.email, app: r.app, reference: r.reference, amount: toUsdc(r.amount_micro), paidAt: Number(r.paid_at) };
    await sql('delete from card_unsent where order_id = $1', [r.order_id]); // moved elsewhere: nothing to remind about
  }
  return null;
}
// The payment link this record is now being sent with (a fresh one, or the popup's own).
export async function moveTo(orderId, reference) {
  if (!UNSENT_RECORDS) return;
  await sql('update card_unsent set reference = $2 where order_id = $1', [orderId, reference]);
}

// Runs with the daily sweep and, at most every 5 minutes, when someone opens a card screen.
// deps: { orderStatus(orderId) -> 'COMPLETED' | 'FAILED' | other (throws if Coinbase can't say),
//         delivered(orderId, wallet, micro) (sandbox only: Backd's devnet wallet stands in for Coinbase),
//         held(wallet) -> micro-USDC (BigInt), appName(appId) -> name }
export async function sweepUnsent(deps, log = console.log) {
  if (!UNSENT_RECORDS) return { off: true };
  const t = now(), out = { dropped: 0, paid: 0, reminded: 0 };
  out.dropped += (await sql('with gone as (delete from card_unsent where created_at < $1 returning 1) select count(*)::int as n from gone', [t - UNSENT_KEEP_DAYS * 864e5]))[0].n;
  // 1. orders not yet known to be paid: ask Coinbase
  for (const r of await sql('select * from card_unsent where paid_at is null and created_at < $1 order by created_at asc limit $2', [t - 5 * 60e3, SWEEP_EACH])) {
    const st = await deps.orderStatus(r.order_id).catch(() => null);
    if (st === 'COMPLETED') { await notePaid(r.order_id); await deps.delivered?.(r.order_id, r.wallet, BigInt(r.amount_micro)).catch(e => log('card: test USDC not sent:', e.message)); out.paid++; }
    else if (st === 'FAILED' || (st !== null && t - r.created_at > ORDER_GIVE_UP_MS)) { await sql('delete from card_unsent where order_id = $1', [r.order_id]); out.dropped++; }
  }
  // 2. paid, not sent, not reminded: one email, only if the USDC is still in their wallet
  for (const r of await sql(`select * from card_unsent where paid_at is not null and paid_at < $1 and reminded_at is null and kept_at is null
    order by paid_at asc limit $2`, [t - REMIND_AFTER_MS, SWEEP_EACH])) {
    const held = await deps.held(r.wallet).catch(() => null);
    if (held === null) continue; // Solana didn't answer: next time
    if (held < BigInt(r.amount_micro)) { await sql('delete from card_unsent where order_id = $1', [r.order_id]); out.dropped++; continue; }
    if (!(await lockOnce(`card:remind:${r.order_id}`, 600))) continue;
    try {
      // marked first: a reminder is never sent twice, even if the email provider answers late
      const marked = await sql('update card_unsent set reminded_at = $2 where order_id = $1 and reminded_at is null returning 1', [r.order_id, now()]);
      if (!marked.length) continue;
      await sendCardReminder(r.email, { amount: fmt(toUsdc(r.amount_micro)), appName: await deps.appName(r.app).catch(() => 'the app') || 'the app', link: walletLink() });
      out.reminded++;
    } catch (e) { log('card: reminder not sent:', e.message); } // not retried: one email at most
    finally { await unlock(`card:remind:${r.order_id}`).catch(() => {}); }
  }
  return out;
}
const fmt = n => Number.isInteger(n) ? String(n) : n.toFixed(2);
