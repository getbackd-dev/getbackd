// The hosted demo: a made-up app ("Acme") that takes Support through Backd, so anyone can try
// the whole flow on the test network. It is registered like any developer app, with the public
// wallet address in BACKD_DEMO_WALLET. Its "server check" runs inside Backd, because the demo has
// no server of its own; a real app does this check from its own server with its secret key.
import crypto from 'crypto';
import { address } from '@solana/kit';
import { sql } from './store.mjs';
import { NETWORK } from './solana.mjs';
import { toMicro } from './records.mjs';
import { DEMO_WALLET } from '../site.config.mjs';
import { checkAccessFor, developerByAppId, AccessError, parseMinimum, DEFAULT_MIN_USDC } from './access.mjs';

export const DEMO_APP_ID = 'app_demo';
// Used on Railway or Vercel when BACKD_DEMO_WALLET is not set, so the hosted test version works with no
// settings. It lives in site.config.mjs (hosted Backd's own settings); the public template has none.
export const DEVNET_DEMO_WALLET = DEMO_WALLET || null;

export async function ensureDemoApp(log = console.log) {
  // The demo is for test money only: on real money it would take real USDC for a made-up app, and the
  // fallback wallet is a test wallet whose key is not kept like a real one.
  if (!NETWORK.testMoney) return null;
  const wallet = process.env.BACKD_DEMO_WALLET || (process.env.RAILWAY_ENVIRONMENT || process.env.VERCEL ? DEVNET_DEMO_WALLET : null);
  if (!wallet) return null;
  const w = address(String(wallet).trim());
  const name = process.env.BACKD_DEMO_NAME || 'Acme';
  const minUsdc = process.env.BACKD_DEMO_MIN ? parseMinimum(process.env.BACKD_DEMO_MIN) : DEFAULT_MIN_USDC;
  const cur0 = await developerByAppId(DEMO_APP_ID);
  if (cur0 && cur0.wallet === w && cur0.name === name && cur0.minUsdc === minUsdc) return DEMO_APP_ID; // already there
  // nobody holds this key: the demo's check runs inside Backd (demoCheck below)
  const unusedKeyHash = crypto.createHash('sha256').update(crypto.randomBytes(32)).digest('hex');
  await sql(`insert into apps (app_id, name, wallet, min_micro, api_key_hash, created_at, demo) values ($1, $2, $3, $4, $5, $6, true)
    on conflict (app_id) do update set name = excluded.name, wallet = excluded.wallet, min_micro = excluded.min_micro, demo = true`,
  [DEMO_APP_ID, name, w, toMicro(minUsdc), unusedKeyHash, Date.now()]);
  log(`demo app ${DEMO_APP_ID} pays ${w}`);
  return DEMO_APP_ID;
}

export async function demoCheck(body) {
  const dev = await developerByAppId(DEMO_APP_ID);
  if (!dev) throw new AccessError('no_demo', 'The demo is not switched on here', 404);
  return checkAccessFor(dev, body.unlockToken);
}
