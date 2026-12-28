// Step 2: supporter access check.
// 1) Supporter proves they own an email with a one-time code (only at unlock, never at payment).
// 2) Backd hands the supporter's browser a signed "unlock token" for that email + app.
// 3) The developer's server asks Backd, with its secret API key: "is this token's email an
//    active supporter?" and gets yes/no. Active = paid this developer within the last 30 days.
import { NETWORK } from './solana.mjs';
import crypto from 'crypto';
import { sql, tx, now, keptSecret, hit, hits, securityEvent } from './store.mjs';
import { appOf, getApp, toMicro } from './records.mjs';
import { supporterStatus, checkRequests } from './matching.mjs';
import { sendCode } from './email.mjs';

export const CODE_TTL_MIN = 10;        // a code works for 10 minutes
export const MAX_ATTEMPTS = 5;         // 5 wrong tries and the code is dead
export const RESEND_COOLDOWN_SEC = 60; // at most one new code per email per minute
export const MAX_CODES_PER_HOUR = 5;   // and at most 5 per hour
export const TOKEN_DAYS = 30;          // the unlock token lasts 30 days; access is re-checked live every time
// Limits that hold across apps (anyone can register an app, so per-app limits alone aren't enough):
export const CODES_PER_EMAIL_HOUR = 8;  // codes sent to one inbox per hour, all apps together
export const CODES_PER_EMAIL_DAY = 20;  // and per day: Backd's mail can't be used to flood an inbox
export const CODES_PER_IP_HOUR = 15;    // codes asked for from one place per hour
export const WRONG_PER_KEY_DAY = 15;    // wrong codes for one email in one app per day (then wait)
export const WRONG_PER_IP_HOUR = 30;    // wrong codes from one place per hour, whatever the email

// BACKD_SECRET if set; otherwise one random secret made on first use and kept with the data
// (Redis on Vercel, or a file on the Railway volume), so nothing has to be typed in.
let secret = null;
export const _forgetSecret = () => { secret = null; };
export async function loadSecret() { secret ??= process.env.BACKD_SECRET || await keptSecret('backd-secret'); return secret; }
const SECRET = () => {
  if (process.env.BACKD_SECRET) return process.env.BACKD_SECRET;
  if (!secret) throw new Error('secret not loaded (call loadSecret first)');
  return secret;
};
const hmac = s => crypto.createHmac('sha256', SECRET()).update(s).digest('hex');
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const norm = e => String(e ?? '').trim().toLowerCase();
const looksLikeEmail = e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) && e.length <= 254;
export class AccessError extends Error { constructor(code, msg, status = 400) { super(msg); this.code = code; this.status = status; } }

// ---------- developers: a public app id + a secret API key (stored only as a hash) ----------
// Smallest payment that gives Supporter access. Each app can set its own; $1 unless it does.
export const DEFAULT_MIN_USDC = 1;
export const minOf = dev => dev?.minUsdc ?? DEFAULT_MIN_USDC;
export const MAX_MIN_USDC = 10000;
// "1", 1, "0.5" -> a number between 0.01 and 10000 (USDC), or an error
export function parseMinimum(raw) {
  const str = String(raw ?? '').trim();
  if (!/^\d{1,5}(\.\d{1,2})?$/.test(str) || Number(str) < 0.01 || Number(str) > MAX_MIN_USDC)
    throw new AccessError('bad_minimum', `Pick a minimum between 0.01 and ${MAX_MIN_USDC} USDC`);
  return Number(str);
}
// secret, stays on the dev's server; 192 random bits, so a fast hash is enough to store it
// sk_test_ on test money, sk_live_ on real money: a developer can tell from the key which money it is for.
export const newApiKey = () => { const apiKey = (NETWORK.testMoney ? 'sk_test_' : 'sk_live_') + crypto.randomBytes(24).toString('hex'); return { apiKey, apiKeyHash: sha(apiKey) }; };
export async function registerDeveloper({ name, wallet, minUsdc = DEFAULT_MIN_USDC }) {
  const appId = 'app_' + crypto.randomBytes(8).toString('hex');      // public, goes in the widget
  const { apiKey, apiKeyHash } = newApiKey();
  await sql('insert into apps (app_id, name, wallet, min_micro, api_key_hash, created_at) values ($1, $2, $3, $4, $5, $6)',
    [appId, name, wallet, toMicro(minUsdc), apiKeyHash, now()]);
  return { appId, apiKey }; // the key is shown once and never stored in plain form
}
export async function developerByApiKey(apiKey) {
  if (!apiKey) return null;
  const h = sha(apiKey);
  return appOf((await sql('select * from apps where api_key_hash = $1', [h]))[0]) ?? null;
}
export async function developerByAppId(appId) {
  return (await getApp(appId)) ?? null;
}

// ---------- unlock, part 1: send a code ----------
export async function startUnlock(appId, rawEmail, ip = 'local') {
  const dev = await developerByAppId(appId);
  if (!dev) throw new AccessError('unknown_app', 'Unknown app id', 404);
  return startCode(appId, rawEmail, ip, () => ({ appName: dev.name }));
}
// One 6-digit code for <scope>:<email>. scope = an app id (unlock), or "portal" (the supporter page, src/supporter.mjs).
// All the limits hold across scopes (per inbox, per place), so the supporter page can't be used to flood an inbox either.
export async function startCode(scope, rawEmail, ip, mailOpts) {
  await loadSecret();
  const email = norm(rawEmail);
  if (!looksLikeEmail(email)) throw new AccessError('bad_email', 'That does not look like an email');
  const key = `${scope}:${email}`;
  const code = String(crypto.randomInt(0, 1e6)).padStart(6, '0');
  let sentAt;
  await tx(async q => {
    await q('insert into codes (key) values ($1) on conflict (key) do nothing', [key]);
    const [row] = await q('select sends from codes where key = $1 for update', [key]);
    const t = sentAt = now();
    const sends = row.sends.filter(x => t - x < 3600e3);
    if (sends.length && t - sends.at(-1) < RESEND_COOLDOWN_SEC * 1e3)
      throw new AccessError('too_soon', `Wait ${RESEND_COOLDOWN_SEC} seconds before asking for a new code`, 429);
    if (sends.length >= MAX_CODES_PER_HOUR)
      throw new AccessError('too_many', 'Too many codes this hour. Try again later', 429);
    const tooMany = () => new AccessError('too_many', 'Too many codes asked for. Try again later', 429);
    await hit(q, `code-ip:${ip}`, CODES_PER_IP_HOUR, 3600e3, tooMany);
    await hit(q, `code-email-h:${email}`, CODES_PER_EMAIL_HOUR, 3600e3, tooMany);
    await hit(q, `code-email-d:${email}`, CODES_PER_EMAIL_DAY, 864e5, tooMany);
    await q('update codes set code_hash = $2, expires_at = $3, attempts = 0, used = false, sends = $4 where key = $1',
      [key, hmac(`${key}:${code}`), t + CODE_TTL_MIN * 60e3, JSON.stringify([...sends, t])]);
  });
  const o = mailOpts(email);
  try { await sendCode(email, code, o.appName, o.purpose); }
  catch (e) { // the email service is down or slow: say so, and don't make them wait a minute for a code that never came
    console.log('unlock code not sent:', String(e.message).split(':')[0]); // not the whole answer: it can repeat the address
    await tx(async q => {
      const [row] = await q('select sends from codes where key = $1 for update', [key]);
      if (row) await q('update codes set sends = $2 where key = $1', [key, JSON.stringify(row.sends.filter(x => x !== sentAt))]);
    }).catch(() => {});
    throw new AccessError('email_down', 'The email with your code couldn\'t be sent just now. Try again in a minute', 503);
  }
  // Same answer whether or not the email has ever paid: no leaking who supports whom.
  return { sent: true, expiresInMin: CODE_TTL_MIN };
}

// ---------- unlock, part 2: check the code, hand back a signed unlock token ----------
export async function finishUnlock(appId, rawEmail, rawCode, ip = 'local') {
  const email = await checkCode(appId, rawEmail, rawCode, ip, 'unlock code');
  await checkRequests({ email, scope: appId, late: true, waitMs: 10_000 }); // someone who paid just after their link ran out finds their access here
  // active: whether this email supports the app now, so the popup never says "unlocked" to someone who isn't a supporter.
  // The code just proved it's their inbox, so this tells nobody else anything.
  return { unlockToken: makeToken(appId, email), email, active: (await supporterStatus(email, appId)).active };
}
// Check a code for <scope>:<email> (used once). Returns the email it proved, or throws.
export async function checkCode(scope, rawEmail, rawCode, ip, what) {
  await loadSecret();
  const email = norm(rawEmail), code = String(rawCode ?? '').trim();
  const key = `${scope}:${email}`;
  // Decide inside the write, so two guesses at the same moment can't both count as the first.
  const outcome = await tx(async q => {
    const [rec] = await q('select * from codes where key = $1 for update', [key]);
    if (!rec || rec.used || !rec.code_hash) return ['no_code', 'No active code. Ask for a new one'];
    if (now() > rec.expires_at) return ['expired', 'Code expired. Ask for a new one'];
    if (rec.attempts >= MAX_ATTEMPTS) return ['locked', 'Too many wrong tries. Ask for a new one'];
    const t = now();
    const wrongToday = (rec.wrong ?? []).filter(x => x > t - 864e5);
    if (wrongToday.length >= WRONG_PER_KEY_DAY) return ['locked', 'Too many wrong codes today. Try again tomorrow'];
    await q('select pg_advisory_xact_lock(hashtext($1))', [`limit:wrong-ip:${ip}`]);
    if (await hits(q, `wrong-ip:${ip}`, 3600e3) >= WRONG_PER_IP_HOUR)
      return ['slow_down', 'Too many wrong codes from here. Wait a little and try again'];
    if (!same(rec.code_hash, hmac(`${key}:${code}`))) {
      const attempts = rec.attempts + 1;
      await q('update codes set attempts = $2, wrong = $3 where key = $1', [key, attempts, JSON.stringify([...wrongToday, t])]);
      await q('insert into limit_hits (key, at) values ($1, $2)', [`wrong-ip:${ip}`, t]);
      return ['wrong_code', `Wrong code. ${Math.max(0, MAX_ATTEMPTS - attempts)} tries left`];
    }
    await q('update codes set used = true where key = $1', [key]); // a code works once
    return null;
  });
  if (outcome) {
    if (outcome[0] !== 'no_code' && outcome[0] !== 'expired') await securityEvent(outcome[0], ip, what);
    throw new AccessError(outcome[0], outcome[1], outcome[0] === 'slow_down' ? 429 : 400);
  }
  return email;
}

// token = base64url(payload).signature ; payload says which app, which email, until when
// via: 'email' (a code was typed) or 'payment' (straight after paying in the same browser)
export function makeToken(appId, email, via = 'email') {
  const body = Buffer.from(JSON.stringify({ app: appId, email, via, exp: now() + TOKEN_DAYS * 864e5 })).toString('base64url');
  return `ut_${body}.${hmac('token:' + body)}`;
}
function readToken(token) {
  const m = /^ut_([A-Za-z0-9_-]+)\.([0-9a-f]{64})$/.exec(String(token ?? ''));
  if (!m || !same(m[2], hmac('token:' + m[1]))) return null;
  const p = JSON.parse(Buffer.from(m[1], 'base64url').toString());
  return p.exp > now() ? p : null;
}

// ---------- the developer's question: is this verified email an active supporter? ----------
export async function checkAccess(apiKey, unlockToken) {
  const dev = await developerByApiKey(apiKey);
  if (!dev) throw new AccessError('bad_api_key', 'Missing or wrong API key', 401);
  return checkAccessFor(dev, unlockToken);
}
// Same check for an app Backd itself runs (the hosted demo), which has no outside server.
export async function checkAccessFor(dev, unlockToken) {
  await loadSecret();
  const p = readToken(unlockToken);
  if (!p) throw new AccessError('bad_token', 'Unlock token is invalid or expired. Verify the email again', 401);
  if (p.app !== dev.appId) throw new AccessError('wrong_app', 'This unlock token belongs to another app', 403);
  const s = await supporterStatus(p.email, dev.appId);
  // emailVerified: false when the token came straight from paying in this browser (no code was
  // typed), so it shows who PAID, not that this person owns the inbox. Don't use it as a login.
  return { email: p.email, active: s.active, activeUntil: s.activeUntil ? new Date(s.activeUntil).toISOString() : null,
    emailVerified: p.via !== 'payment' };
}
