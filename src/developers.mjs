// Step 4: what a developer (or their AI coding agent, through the Backd MCP plug-in) calls
// to set Backd up. Backd only ever sees the developer's PUBLIC wallet address: no keys, no funds.
//   POST /v1/register         {name, wallet}             -> {appId, apiKey, wallet check}
//   POST /v1/app-check        Bearer sk_...  {}          -> app details + setup health
//   POST /v1/supporter-status Bearer sk_...  {email}     -> {email, active, activeUntil}
import { address, isAddress, isOffCurveAddress } from '@solana/kit';
import { TOKEN_PROGRAM_ADDRESS } from '@solana-program/token';
import { supporterStatus } from './matching.mjs';
import { chain, NETWORK, TOKEN_2022_PROGRAM_ADDRESS, usdcAccountOf } from './solana.mjs';
import { registerDeveloper, developerByApiKey, AccessError, parseMinimum, minOf, DEFAULT_MIN_USDC, newApiKey } from './access.mjs';
import { sql, tx, now, hit, hits, forgetAppInfo } from './store.mjs';
import { countActiveSupporters, toMicro } from './records.mjs';
import { budgetFor } from './callers.mjs';
import { refuseSanctioned } from './sanctions.mjs';
import { SITE_URL } from '../site.config.mjs';

export const REGISTER_PER_HOUR = 10; // per caller address, so the open sign-up can't be spammed
export const REGISTER_SHARED_PER_HOUR = 300; // per Anthropic outbound address: every Claude web/API user shares those (callers.mjs)
export const REGISTER_PER_WALLET_PER_HOUR = 10; // per receiving wallet, whatever the address

const looksLikeEmail = e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) && e.length <= 254;
// kept in the database so it holds across serverless instances
export const _resetRegisterLimit = () => sql('delete from limit_hits');

// Checks a pasted wallet address. Refuses what can't receive USDC the normal way.
export async function checkWallet(raw) {
  const str = String(raw ?? '').trim();
  if (!isAddress(str))
    throw new AccessError('bad_wallet', 'That is not a Solana address. Paste your wallet\'s public address (it is safe to share).');
  const key = address(str);
  if (isOffCurveAddress(key))
    throw new AccessError('bad_wallet', 'That address is a program account, not a wallet. Paste the public address of your normal Solana wallet.');
  await refuseSanctioned(key);
  const owner = await chain.accountOwner(key).catch(() => undefined);
  if (owner === TOKEN_PROGRAM_ADDRESS || owner === TOKEN_2022_PROGRAM_ADDRESS)
    throw new AccessError('bad_wallet', 'That is a token account, not a wallet. Paste your main wallet address instead (the one your wallet app shows).');
  const ata = await usdcAccountOf(key);
  const usdcAccount = owner === undefined ? null : !!(await chain.accountOwner(ata).catch(() => null));
  return { wallet: key, usdcAccountReady: usdcAccount };
}

const usdcNote = ready => ready === false
  ? 'This wallet has no USDC account yet. That is fine: the first supporter\'s wallet creates it automatically.'
  : ready === null ? 'Could not reach Solana to check the wallet\'s USDC account. Try backd_verify_setup later.' : null;

export async function register(body, ip = 'local') {
  const name = String(body.name ?? '').trim().replace(/\s+/g, ' ');
  if (!name || name.length > 60) throw new AccessError('bad_name', 'Give the app a name (1 to 60 characters)');
  // The name goes into the code emails Backd sends, so it can't carry a link or markup.
  // Invisible and direction-changing characters are refused too: they can make a name read differently
  // from what it is (in emails, wallet sign-in messages and agents' tool results).
  if (/[<>{}\\\u0000-\u001f\u007f-\u009f\u00ad\u061c\u115f\u1160\u180e\u200b\u200c\u200e\u200f\u2028-\u202e\u2060-\u206f\u3164\ufeff\ufff0-\uffff]|:\/\/|www\.|@/i.test(name))
    throw new AccessError('bad_name', 'Use a plain app name: no links, email addresses or < > { } characters');
  const key = `register:${ip}`, perIp = budgetFor(ip, REGISTER_PER_HOUR, REGISTER_SHARED_PER_HOUR);
  const tooMany = () => new AccessError('slow_down', 'Too many sign-ups from here. Try again in an hour', 429);
  const tooManyWallet = () => new AccessError('slow_down', 'Too many sign-ups for this wallet. Try again in an hour', 429);
  if (await hits(sql, key, 3600e3) >= perIp) throw tooMany();
  const minUsdc = body.minAmount == null || body.minAmount === '' ? DEFAULT_MIN_USDC : parseMinimum(body.minAmount);
  const w = await checkWallet(body.wallet);
  await tx(async q => {
    await hit(q, key, perIp, 3600e3, tooMany);
    await hit(q, `register-wallet:${w.wallet}`, REGISTER_PER_WALLET_PER_HOUR, 3600e3, tooManyWallet);
  });
  const { appId, apiKey } = await registerDeveloper({ name, wallet: w.wallet, minUsdc });
  return { appId, apiKey, name, wallet: w.wallet, minAmount: minUsdc, network: NETWORK.label, usdcAccountReady: w.usdcAccountReady,
    note: usdcNote(w.usdcAccountReady), terms: termsUrl() };
}
// Registering means accepting Backd's terms of use; the reply says where they are so the agent can show the developer.
const termsUrl = () => `${(process.env.BACKD_PUBLIC_URL || SITE_URL).replace(/\/$/, '')}/terms`;

async function devOf(req) {
  const dev = await developerByApiKey((req.headers.authorization ?? '').replace(/^Bearer\s+/i, ''));
  if (!dev) throw new AccessError('bad_api_key', 'Missing or wrong API key', 401);
  return dev;
}

// `known` = the developer already identified by the caller (the hosted MCP plug-in checks the key itself).
export async function appCheck(body, req, known) {
  const dev = known ?? await devOf(req);
  if (body.appId && body.appId !== dev.appId) throw new AccessError('wrong_app', 'This API key belongs to another app id', 403);
  const t = now();
  const supporters = await countActiveSupporters(dev.appId, t);
  const w = await checkWallet(dev.wallet).catch(() => ({ usdcAccountReady: null }));
  return { appId: dev.appId, name: dev.name, wallet: dev.wallet, minAmount: minOf(dev), network: NETWORK.label, activeSupporters: supporters,
    usdcAccountReady: w.usdcAccountReady, note: usdcNote(w.usdcAccountReady) };
}

// The developer changes their app's minimum payment (for new payment links; earlier ones keep theirs).
export async function appSettings(body, req, known) {
  const dev = known ?? await devOf(req);
  const minUsdc = parseMinimum(body.minAmount);
  await sql('update apps set min_micro = $2 where app_id = $1', [dev.appId, toMicro(minUsdc)]);
  await forgetAppInfo(dev.appId);
  return { appId: dev.appId, minAmount: minUsdc };
}

// For the developer's own checks (dashboard, support questions, testing). To gate a feature,
// use the unlock token (/v1/access): it proves the person in the browser owns the email.
export async function supporterLookup(body, req, known) {
  const dev = known ?? await devOf(req);
  const email = String(body.email ?? '').trim().toLowerCase();
  if (!looksLikeEmail(email)) throw new AccessError('bad_email', 'That does not look like an email');
  const s = await supporterStatus(email, dev.appId);
  return { email, active: s.active, activeUntil: s.activeUntil ? new Date(s.activeUntil).toISOString() : null };
}

// A leaked or old key: swap it for a new one. The old key stops working straight away. The app id,
// wallet and supporters stay the same, so only the server's BACKD_API_KEY has to change.
export async function rotateKey(body, req, known) {
  const dev = known ?? await devOf(req);
  const { apiKey, apiKeyHash } = newApiKey();
  // only if nobody rotated it meanwhile
  const done = await sql('update apps set api_key_hash = $3, key_rotated_at = $4 where app_id = $1 and api_key_hash = $2 returning app_id',
    [dev.appId, dev.apiKeyHash, apiKeyHash, now()]);
  if (!done.length) throw new AccessError('bad_api_key', 'Missing or wrong API key', 401);
  return { appId: dev.appId, apiKey, note: 'Put this new key in the server\'s .env as BACKD_API_KEY and restart. The old key no longer works. It is shown only this once.' };
}
