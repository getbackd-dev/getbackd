// Test helpers: read every table back in the old one-document shape (so checks stay easy to read),
// and plant records the same way.
import { sql, tx } from '../src/store.mjs';
import { appOf, linkOf, paymentOf, supporterOf } from '../src/records.mjs';
import { importDocument, exportAll } from '../src/backup.mjs';

const by = (rows, key, map) => Object.fromEntries(rows.map(r => [key(r), map(r)]));
export async function snapshot() {
  const all = async t => sql(`select * from ${t}`);
  const limits = {};
  for (const r of await sql('select key, at from limit_hits order by at')) (limits[r.key] ??= []).push(r.at);
  return {
    developers: by(await all('apps'), r => r.app_id, appOf),
    requests: by(await all('pay_links'), r => r.reference, linkOf),
    payments: by(await all('payments'), r => r.signature, paymentOf),
    supporters: by(await all('supporters'), r => `${r.scope}:${r.email}`, supporterOf),
    rejected: by(await all('rejected'), r => r.signature, r => ({ reference: r.reference, email: r.email, why: r.why, at: r.at })),
    codes: by(await all('codes'), r => r.key, r => ({ codeHash: r.code_hash, expiresAt: r.expires_at, attempts: r.attempts, used: r.used, sends: r.sends, wrong: r.wrong })),
    limits,
    x402pending: by(await all('x402_pending'), r => r.signature, r => ({ app: r.app, email: r.email, micro: r.micro, at: r.at, bind: r.bind })),
    x402lost: by(await all('x402_lost'), r => r.key, r => ({ app: r.app, email: r.email, micro: r.micro, at: r.at })),
  };
}
// plant({ supporters: { 'app_x:sam@example.com': {...} }, ... }) in the old shape
export const plant = doc => tx(q => importDocument(q, doc));
export const clearLimits = (prefix = '') => sql('delete from limit_hits where left(key, length($1)) = $1', [prefix]);
// Everything stored, as one string (to check that no secret is kept in plain form)
export const allText = async () => JSON.stringify(await exportAll()) + JSON.stringify(await sql('select * from limit_hits'));
