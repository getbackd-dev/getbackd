// Sanctions check of developers' receiving wallets (free, no sign-up). Backd refuses to set up or take
// payments for a wallet on the US Treasury's sanctions list (OFAC SDN, "Digital Currency Address"
// entries). Checked when an app is registered, when its payout wallet changes, and before every
// payment link or agent payment, so a wallet added to the list later is stopped too.
//
// The list: Solana addresses from OFAC's own SDN file, through the public daily mirror
// github.com/0xB10C/ofac-sanctioned-digital-currency-addresses (one text file per currency, rebuilt
// from OFAC's sdn_advanced.xml every night). A copy ships in src/data/ofac-solana.json; the daily
// sweep fetches the fresh one and keeps it in the database. Agent payments through Coinbase's
// facilitator are also screened by Coinbase (payer and receiver).
import fs from 'fs';
import { isAddress } from '@solana/kit';
import { sql, now } from './store.mjs';
import { AccessError } from './access.mjs';

export const sanctionedError = () => new AccessError('sanctioned_wallet', 'This wallet is on the US sanctions list (OFAC), so Backd can\'t be used with it.', 403);
// Throws when the wallet is listed.
export async function refuseSanctioned(wallet) { if (await isSanctioned(wallet)) throw sanctionedError(); }

const MIRROR = 'https://raw.githubusercontent.com/0xB10C/ofac-sanctioned-digital-currency-addresses/lists/sanctioned_addresses_';
// Solana addresses can be listed under SOL or under the token (USDC, USDT); only Solana-shaped ones are kept.
const FILES = ['SOL', 'USDC', 'USDT'];
const SNAPSHOT = JSON.parse(fs.readFileSync(new URL('./data/ofac-solana.json', import.meta.url), 'utf8'));

let cache = null; // { addresses: Set, at, source }
const CACHE_MS = 3600e3;

async function current() {
  if (cache && cache.loadedAt > now() - CACHE_MS) return cache;
  let saved = null;
  try { saved = JSON.parse((await sql("select v from meta where k = 'ofac_solana'"))[0]?.v ?? 'null'); } catch { /* no table yet / bad row: use the copy */ }
  const use = saved?.addresses?.length ? saved : { addresses: SNAPSHOT.addresses, at: Date.parse(SNAPSHOT.fetchedAt), source: 'snapshot' };
  cache = { addresses: new Set(use.addresses), at: use.at, source: use.source ?? 'daily', loadedAt: now() };
  return cache;
}

export async function isSanctioned(wallet) {
  return (await current()).addresses.has(String(wallet ?? '').trim());
}
// For /health: how many addresses and how old the list is (no addresses shown).
export async function sanctionsListInfo() {
  const c = await current();
  return { addresses: c.addresses.size, updated: c.at ? new Date(c.at).toISOString() : null, source: c.source };
}

// Daily: fetch the fresh list. Keeps the old one if the fetch fails or the new list looks broken
// (empty, or less than half the size of the last one).
export async function refreshSanctionsList(fetchFn = fetch) {
  const found = new Set();
  for (const f of FILES) {
    const r = await fetchFn(`${MIRROR}${f}.txt`, { signal: AbortSignal.timeout(10_000) });
    if (!r.ok) throw new Error(`sanctions list ${f}: HTTP ${r.status}`);
    for (const line of (await r.text()).split(/\s+/)) if (line && line.length <= 44 && isAddress(line)) found.add(line);
  }
  const before = (await current()).addresses.size;
  if (!found.size || found.size < before / 2) throw new Error(`sanctions list looks broken (${found.size} addresses, had ${before}); kept the old one`);
  const v = JSON.stringify({ addresses: [...found].sort(), at: now(), source: 'daily' });
  await sql("insert into meta (k, v) values ('ofac_solana', $1) on conflict (k) do update set v = excluded.v", [v]);
  cache = null;
  return { addresses: found.size };
}
export const _forgetSanctions = () => { cache = null; };
