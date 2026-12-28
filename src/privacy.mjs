// Privacy requests: what Backd holds about one email, and deleting it.
// Used by tools/privacy.mjs when someone writes to the privacy email. Blockchain records can't be
// deleted (they are public and permanent); this removes Backd's own copy and its email-to-wallet link.
import { sql, tx, now, allowErase } from './store.mjs';
import { linkOf, paymentOf, supporterOf } from './records.mjs';

const norm = e => String(e ?? '').trim().toLowerCase();
// table name in the export -> [database table, row mapper]
const TABLES = { requests: ['pay_links', linkOf], payments: ['payments', paymentOf], supporters: ['supporters', supporterOf],
  rejected: ['rejected', r => ({ signature: r.signature, reference: r.reference, email: r.email, why: r.why, at: r.at })],
  // agent (x402) payments still being confirmed on Solana: they hold the email until they finish
  agentPending: ['x402_pending', r => ({ transaction: r.signature, app: r.app, email: r.email, usdc: Number(r.micro) / 1e6, at: r.at })],
  agentLost: ['x402_lost', r => ({ app: r.app, email: r.email, usdc: Number(r.micro) / 1e6, at: r.at })],
  // Pay by Card: a card payment not yet sent on to the app (kept at most 30 days, for one reminder email)
  // Backd's own newsletter list (pending or confirmed)
  newsletter: ['newsletter', r => ({ status: r.status, via: r.via, askedAt: Number(r.asked_at), confirmedAt: r.confirmed_at == null ? null : Number(r.confirmed_at) })],
  // "Email me when it's time to renew", per app
  reminders: ['renew_reminders', r => ({ app: r.app, on: r.is_on, changedAt: Number(r.changed_at), lastSentAt: r.sent_at == null ? null : Number(r.sent_at) })],
  cardUnsent: ['card_unsent', r => ({ app: r.app, wallet: r.wallet, usdc: Number(r.amount_micro) / 1e6, orderedAt: r.created_at, paidAt: r.paid_at, remindedAt: r.reminded_at })] };
// codes are keyed "<appId>:<email>"; some rate-limit keys end with the email (per-inbox limits)
const endsWith = e => `%:${e.replace(/[\\%_]/g, c => '\\' + c)}`;

export async function exportEmail(raw) {
  const e = norm(raw), out = { email: e };
  for (const [name, [table, map]] of Object.entries(TABLES)) out[name] = (await sql(`select * from ${table} where email = $1`, [e])).map(map);
  out.codes = (await sql('select key, sends, expires_at from codes where key like $1', [endsWith(e)]))
    .map(c => ({ app: c.key.slice(0, -(e.length + 1)), sentAt: c.sends ?? [], expiresAt: c.expires_at })); // the code itself is only stored scrambled
  const names = Object.fromEntries((await sql('select app_id, name from apps')).map(x => [x.app_id, x.name]));
  for (const s of out.supporters) s.appName = names[s.app] ?? null;
  return out;
}

// Returns how many records were removed from each table.
export async function forgetEmail(raw) {
  const e = norm(raw);
  if (!e.includes('@')) throw new Error('give an email address');
  return tx(async q => {
    const n = {};
    const pays = (await q('select count(*)::int as n from payments where email = $1', [e]))[0].n;
    await allowErase(q, 'privacy request', { payments: pays });
    for (const [name, [table]] of Object.entries(TABLES))
      n[name] = (await q(`with gone as (delete from ${table} where email = $1 returning 1) select count(*)::int as n from gone`, [e]))[0].n;
    n.codes = (await q('with gone as (delete from codes where key like $1 returning 1) select count(*)::int as n from gone', [endsWith(e)]))[0].n;
    n.limits = (await q('with gone as (delete from limit_hits where key like $1 returning 1) select count(*)::int as n from gone', [endsWith(e)]))[0].n;
    for (const t of ['requests', 'supporters', 'rejected', 'codes', 'agentPending', 'agentLost', 'cardUnsent', 'newsletter', 'reminders']) if (n[t]) await q("insert into data_changes (at, action, tbl, count, reason) values ($1, 'delete', $2, $3, 'privacy request')", [now(), t, n[t]]);
    return n;
  });
}
