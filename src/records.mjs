// Turning database rows into the objects the rest of Backd uses (and back), plus the queries
// several files share. Money: micro-USDC in the database, USDC numbers in the app.
import { sql, forgetAppInfo } from './store.mjs';

export const toMicro = usdc => usdc == null ? null : Math.round(Number(usdc) * 1e6);
export const toUsdc = micro => micro == null ? null : Number(micro) / 1e6;
const opt = (k, v) => (v == null ? {} : { [k]: v });

export const appOf = r => r && {
  appId: r.app_id, name: r.name, wallet: r.wallet, minUsdc: toUsdc(r.min_micro), apiKeyHash: r.api_key_hash,
  createdAt: r.created_at, ...opt('accent', r.accent), ...(r.demo ? { demo: true } : {}), ...(r.wallet_proven ? { walletProven: true } : {}),
  ...opt('keyRotatedAt', r.key_rotated_at), ...opt('walletChangedAt', r.wallet_changed_at),
};
export const linkOf = r => r && {
  reference: r.reference, email: r.email, recipient: r.recipient, mint: r.mint, createdAt: r.created_at, expiresAt: r.expires_at,
  status: r.status, ...opt('app', r.app), ...opt('amountAsked', toUsdc(r.amount_asked_micro)), ...opt('minUsdc', toUsdc(r.min_micro)),
  ...opt('claimHash', r.claim_hash), ...opt('signature', r.signature), ...(r.renew ? { renew: true } : {}),
};
export const paymentOf = r => r && {
  signature: r.signature, reference: r.reference, email: r.email, ...opt('app', r.app), ...opt('via', r.via),
  amountUsdc: toUsdc(r.amount_micro), payer: r.payer, paidAt: r.paid_at, seq: r.seq, recordedAt: r.recorded_at,
};
export const supporterOf = r => r && {
  email: r.email, developer: r.developer, ...opt('app', r.app), activeUntil: r.active_until, ...opt('lastPayment', r.last_payment),
};

export async function getApp(appId) {
  return appOf((await sql('select * from apps where app_id = $1', [String(appId ?? '')]))[0]);
}
export async function countActiveSupporters(appId, t) {
  return (await sql('select count(*)::int as n from supporters where app = $1 and active_until > $2', [appId, t]))[0].n;
}
// Add one payment to the log and give its supporter 30 days, in the caller's transaction. Returns
// false when this transaction was already recorded (nothing changes then: one transfer counts once).
export async function addPayment(q, p, now, supporter) {
  const added = await q(`insert into payments (signature, reference, email, app, via, amount_micro, payer, paid_at, recorded_at)
    values ($1, $2, $3, $4, $5, $6, $7, $8, $9) on conflict (signature) do nothing returning signature`,
  [p.signature, p.reference, p.email, p.app ?? null, p.via ?? null, toMicro(p.amountUsdc), p.payer ?? null, p.paidAt, now]);
  return added.length === 1;
}
// Supporter access until `until` (never shortened by an older payment).
export async function giveAccess(q, { scope, email, app, developer, until, lastPayment }) {
  const [r] = await q(`insert into supporters (scope, email, app, developer, active_until, last_payment) values ($1, $2, $3, $4, $5, $6)
    on conflict (scope, email) do update set app = excluded.app, developer = excluded.developer,
      active_until = greatest(supporters.active_until, excluded.active_until),
      last_payment = case when excluded.active_until >= supporters.active_until then excluded.last_payment else supporters.last_payment end
    returning *`, [scope, email, app ?? null, developer, until, lastPayment ?? null]);
  await forgetAppInfo(app); // the Support button's supporter count changes
  return supporterOf(r);
}
