// The supporter page (served at /me, API under /v1/me/*): every app this email backs, in one place.
//
// Supporters have no account and no password. They sign in with the email they paid with: Backd emails a
// 6-digit code (the same codes, limits and lockouts as unlocking in an app, src/access.mjs, scope "portal"),
// and a correct code starts a session. The page then lists, for that email only: each app, Supporter access
// until when, what they paid and when (with a link to the payment on Solana), and lets them support again
// (the usual Support popup), download everything Backd holds about their email, or remove themselves from one app.
//
// By the book (OWASP ASVS 2 authentication, 3 sessions, 4 access control; API1/API4), like the dashboard (src/dash.mjs):
//  - asking for a code answers the same whether or not the email ever paid (no leaking who supports whom)
//  - session: random 256-bit token in an HttpOnly, Secure, SameSite=Strict, __Host- cookie; only its hash is
//    stored (7 days); a new sign-in ends the browser's old session; sign-out ends it on the server
//  - every call must come from this site's own Origin, as JSON (no cross-site requests, no CORS)
//  - every query is scoped to the session's email: there is no way to name another email or app list
//  - removing yourself from an app needs a fresh sign-in (a code typed in the last 15 minutes), so a
//    forgotten signed-in browser can't be used to delete things
//  - per-IP limits on every route; no emails, codes or tokens in logs (the security log notes sign-ins without the email)
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { sql, tx, now, overLimit, kvSet, kvGet, kvDel, usingPostgres, usingRedis, allowErase, noteChange, securityEvent, forgetAppInfo } from './store.mjs';
import { toUsdc } from './records.mjs';
import { AccessError, startCode, checkCode } from './access.mjs';
import { exportEmail } from './privacy.mjs';
import { siteOf } from './dash.mjs';
import { remindersOn, setReminder } from './renewal.mjs';
import { NETWORK } from './solana.mjs';
import { SWIRL_CSS } from './widget/swirl.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PAGE_DIR = path.join(HERE, 'portal');
const sha = x => crypto.createHash('sha256').update(x).digest('hex');

export const SCOPE = 'portal';               // codes are kept as "portal:<email>"
export const SESSION_DAYS = 7;
export const FRESH_MIN = 15;                 // removing yourself needs a sign-in this recent
export const COOKIE = '__Host-backd_supporter';
export const ME_PER_HOUR = 600;              // all supporter-page calls from one place
export const MAX_APPS = 200;                 // apps listed at most
export const MAX_PAYMENTS = 50;              // payments listed per app at most
export const ACTIVE_DAYS = 30;

const SECURITY = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin' };
// The page loads Backd's own Support widget (same origin) for "Support again". The widget draws its look with
// <style> elements inside its own shadow root, hence 'unsafe-inline' for styles only; scripts stay 'self'.
// The card screen is an iframe on Backd's own address (frame-src 'self').
export const ME_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; "
  + "img-src 'self' data:; connect-src 'self'; frame-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'";
const PAGE = { 'X-Frame-Options': 'DENY', 'Content-Security-Policy': ME_CSP, 'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Cross-Origin-Opener-Policy': 'same-origin' };

const slowDown = () => new AccessError('slow_down', 'Too many tries from here. Wait a little and try again', 429);
const signedOut = () => new AccessError('signed_out', 'Sign in again', 401);

// ---------- sessions ----------
const cookieOf = req => /(?:^|;\s*)__Host-backd_supporter=([A-Za-z0-9_-]{43})(?:;|$)/.exec(String(req.headers.cookie ?? ''))?.[1] ?? null;
const setCookie = (token, maxAge) => `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;
async function sessionOf(req) {
  const token = cookieOf(req);
  const s = token ? await kvGet(`msess:${sha(token)}`) : null;
  if (!s || s.exp <= now() || typeof s.email !== 'string') throw signedOut();
  return s;
}

// What one email backs: each app with its access and payments. Older payments saved without an app id
// count through the supporter record that points at them (same rule as the dashboard).
export async function backedBy(email) {
  const t = now();
  const sup = await sql(`select s.app, s.active_until, s.last_payment, a.name from supporters s join apps a on a.app_id = s.app
    where s.email = $1 and s.app is not null order by s.active_until desc limit ${MAX_APPS}`, [email]);
  if (!sup.length) return [];
  const pays = await sql(`select signature, app, via, amount_micro, paid_at from payments
    where email = $1 and (app = any($2) or (app is null and signature = any($3))) order by paid_at desc`,
  [email, sup.map(r => r.app), sup.map(r => r.last_payment).filter(Boolean)]);
  const appOfOld = Object.fromEntries(sup.filter(r => r.last_payment).map(r => [r.last_payment, r.app]));
  const remind = await remindersOn(email);
  const cluster = NETWORK.testMoney ? '?cluster=devnet' : '';
  return sup.map(r => {
    const mine = pays.filter(p => (p.app ?? appOfOld[p.signature]) === r.app);
    const until = Number(r.active_until);
    return {
      appId: r.app, name: r.name, active: until > t, activeUntil: new Date(until).toISOString(),
      daysLeft: until > t ? Math.ceil((until - t) / 864e5) : 0, remind: remind.has(r.app),
      totalUsdc: toUsdc(mine.reduce((s, p) => s + Number(p.amount_micro), 0)),
      payments: mine.slice(0, MAX_PAYMENTS).map(p => ({
        at: new Date(Number(p.paid_at)).toISOString(), usdc: toUsdc(p.amount_micro), byAgent: p.via === 'x402',
        // a link to the payment on Solana's explorer, only for a real transaction signature
        link: /^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(p.signature) ? `https://explorer.solana.com/tx/${p.signature}${cluster}` : null,
      })),
    };
  });
}

// Remove this email from one app: its supporter record, payments kept by Backd, open links, codes and agent
// payments for that app. The payments themselves stay on Solana (public and permanent).
export async function removeFromApp(email, appId) {
  return tx(async q => {
    const [s] = await q('select last_payment from supporters where email = $1 and app = $2 for update', [email, appId]);
    if (!s) throw new AccessError('unknown_app', 'You are not a supporter of that app', 404);
    const old = s.last_payment ? [s.last_payment] : [];
    const pays = 'email = $1 and (app = $2 or (app is null and signature = any($3)))';
    const nPays = (await q(`select count(*)::int as n from payments where ${pays}`, [email, appId, old]))[0].n;
    await allowErase(q, 'supporter removed themselves from an app', { payments: nPays });
    await q(`delete from payments where ${pays}`, [email, appId, old]);
    const count = async (text, args) => (await q(`with gone as (${text} returning 1) select count(*)::int as n from gone`, args))[0].n;
    const removed = {
      supporters: await count('delete from supporters where email = $1 and app = $2', [email, appId]),
      pay_links: await count('delete from pay_links where email = $1 and app = $2', [email, appId]),
      codes: await count('delete from codes where key = $1', [`${appId}:${email}`]),
      x402_pending: await count('delete from x402_pending where email = $1 and app = $2', [email, appId]),
      x402_lost: await count('delete from x402_lost where email = $1 and app = $2', [email, appId]),
      renew_reminders: await count('delete from renew_reminders where email = $1 and app = $2', [email, appId]),
    };
    for (const [tbl, n] of Object.entries(removed)) await noteChange(q, 'delete', tbl, n, 'supporter removed themselves from an app');
    return { removed: appId, payments: nPays, ...removed };
  });
}

// ---------- routes ----------
const routes = {
  // 1. Email a code. Same answer whether or not this email ever paid.
  async start(b, ctx) {
    return startCode(SCOPE, b.email, ctx.ip, () => ({ purpose: 'portal' }));
  },
  // 2. Check the code: a session starts for that email.
  async verify(b, ctx) {
    const email = await checkCode(SCOPE, b.email, b.code, ctx.ip, 'supporter page code');
    const old = cookieOf(ctx.req);
    if (old) await kvDel(`msess:${sha(old)}`);
    const token = crypto.randomBytes(32).toString('base64url');
    const t = now();
    await kvSet(`msess:${sha(token)}`, { email, created: t, exp: t + SESSION_DAYS * 864e5 }, SESSION_DAYS * 86400);
    ctx.cookies.push(setCookie(token, SESSION_DAYS * 86400));
    await securityEvent('supporter_signin', ctx.ip, null);
    return { email };
  },
  // Who is signed in, and every app they back.
  async list(b, ctx) {
    const s = await sessionOf(ctx.req);
    return { email: s.email, network: NETWORK.label, testMoney: NETWORK.testMoney, apps: await backedBy(s.email),
      fresh: now() - s.created < FRESH_MIN * 60e3 };
  },
  // "Email me when it's time to renew", for one app they back now.
  async remind(b, ctx) {
    const s = await sessionOf(ctx.req), appId = String(b.appId ?? '');
    if (typeof b.on !== 'boolean') throw new AccessError('bad_choice', 'Say on or off');
    if (!(await sql('select 1 from supporters where scope = $1 and email = $2', [appId, s.email])).length) throw new AccessError('unknown_app', 'You are not a supporter of that app', 404);
    await setReminder(appId, s.email, b.on);
    return { on: b.on };
  },
  // Everything Backd holds about this email, across all apps (the same export as a privacy request).
  async export(b, ctx) {
    const s = await sessionOf(ctx.req);
    return exportEmail(s.email);
  },
  async remove(b, ctx) {
    const s = await sessionOf(ctx.req);
    if (now() - s.created >= FRESH_MIN * 60e3) throw new AccessError('not_fresh', 'For your safety, sign in again before removing anything', 401);
    const appId = String(b.appId ?? '');
    if (!/^app_[A-Za-z0-9]{1,32}$/.test(appId)) throw new AccessError('unknown_app', 'You are not a supporter of that app', 404);
    const out = await removeFromApp(s.email, appId);
    await forgetAppInfo(appId); // the Support button's supporter count changes
    await securityEvent('supporter_removed_self', ctx.ip, appId);
    return out;
  },
  async signout(b, ctx) {
    const token = cookieOf(ctx.req);
    if (token) await kvDel(`msess:${sha(token)}`);
    ctx.cookies.push(setCookie('', 0));
    return { ok: true };
  },
};

async function readJson(req) {
  if (req.body !== undefined && req.body !== null && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return req.body;
  let raw = typeof req.body === 'string' ? req.body : Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
  if (req.body === undefined) for await (const c of req) { raw += c; if (raw.length > 4_000) return undefined; }
  if (raw.length > 4_000) return undefined;
  try { return raw ? JSON.parse(raw) : {}; } catch { return null; }
}

// /v1/me/<name>
export async function handleMe(req, res, urlPath, ip, log = console.log) {
  const ctx = { req, ip, site: siteOf(req), cookies: [] };
  const send = (status, obj) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...SECURITY,
      ...(ctx.cookies.length ? { 'Set-Cookie': ctx.cookies } : {}), ...(status === 429 ? { 'Retry-After': '600' } : {}) });
    res.end(JSON.stringify(obj));
  };
  try {
    const name = urlPath.slice('/v1/me/'.length);
    if (req.method !== 'POST') return send(405, { error: 'method_not_allowed', message: 'Use POST' });
    if (!Object.hasOwn(routes, name)) return send(404, { error: 'not_found' });
    if (process.env.VERCEL && (!usingPostgres() || !usingRedis())) return send(503, { error: 'no_database' });
    // Only Backd's own page may call these (CSRF): same Origin, JSON body.
    if (req.headers.origin !== ctx.site.origin) return send(403, { error: 'bad_origin', message: 'Open this page from Backd itself' });
    if (!/^application\/json\b/i.test(String(req.headers['content-type'] ?? ''))) return send(415, { error: 'json_only' });
    if (await overLimit(`me:${ip}`, ME_PER_HOUR, 3600)) throw slowDown();
    const body = await readJson(req);
    if (body === undefined) return send(413, { error: 'too_big' });
    if (body === null || typeof body !== 'object' || Array.isArray(body)) return send(400, { error: 'bad_json' });
    send(200, await routes[name](body, ctx));
  } catch (e) {
    if (e instanceof AccessError) return send(e.status, { error: e.code, message: e.message });
    log('supporter page error:', e.message); send(500, { error: 'server_error' });
  }
}

// GET /me (the page) and /me/<file>.
const FILES = { 'portal.mjs': 'text/javascript; charset=utf-8', 'water.mjs': 'text/javascript; charset=utf-8', 'portal.css': 'text/css; charset=utf-8' };
const SHARED = { 'geist.woff2': 'font/woff2' }; // the site's font, from the dashboard folder
export function servePortal(urlPath, res) {
  let file, type;
  if (urlPath === '/me' || urlPath === '/me/') { file = path.join(PAGE_DIR, 'index.html'); type = 'text/html; charset=utf-8'; }
  else {
    const n = urlPath.slice('/me/'.length);
    if (Object.hasOwn(FILES, n)) { file = path.join(PAGE_DIR, n); type = FILES[n]; }
    else if (Object.hasOwn(SHARED, n)) { file = path.join(HERE, 'dashboard', n); type = SHARED[n]; }
  }
  if (urlPath === '/me/swirl.css') { res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'no-cache', ...SECURITY }); return res.end(SWIRL_CSS); }
  if (!file) { res.writeHead(404, { 'Content-Type': 'application/json', ...SECURITY }); return res.end('{"error":"not_found"}'); }
  const body = fs.readFileSync(file);
  res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache', ...SECURITY, ...(type.startsWith('text/html') ? PAGE : {}) });
  res.end(body);
}
