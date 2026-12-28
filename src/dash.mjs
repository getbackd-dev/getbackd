// The developer dashboard (served at /dashboard, API under /v1/dash/*).
//
// Sign-in: Sign In With Solana. The server hands out a one-time nonce (5 minutes), the developer's
// wallet signs a short plain-text message with it (domain, nonce, expiry), the server checks the
// signature and uses the nonce up, then sets a session cookie. A signed message is not a
// transaction: it cannot move money, and Backd never sees a private key.
// Apps whose payout wallet is the signed-in wallet show up on their own.
//
// By the book (OWASP ASVS 3 sessions, 4 access control; API1/API4):
//  - nonce single use (Redis GETDEL), bound to the purpose, app and wallet it was made for;
//    message must name this site's domain and must not be expired
//  - session: random 256-bit token in an HttpOnly, Secure, SameSite=Strict, __Host- cookie;
//    only its hash is stored server-side (30 days), so it can be ended at sign-out; a new sign-in ends
//    the browser's old session; "sign out everywhere" ends every session of the wallet (ASVS 3.3.4)
//  - the signed text must name the address the call arrived on (any of KNOWN_HOSTS in site.config.mjs)
//  - sign-ins and the big changes go in the security log (wallet shortened, app id; no IPs, no emails)
//  - every POST must come from this site's own Origin, as JSON (no cross-site requests, no CORS)
//  - every action checks the signed-in wallet is the app's payout wallet
//  - swapping the key, changing the payout wallet and deleting the app need a fresh signature
//    (a stolen cookie alone can't do them); a new payout wallet must also sign, proving it's theirs
//  - per-IP limits on every route; no emails, keys or tokens in logs
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { getAddressEncoder, isAddress, getBase58Encoder, getBase58Decoder } from '@solana/kit';
import nacl from 'tweetnacl';
import { signInText } from './dashboard/siws.mjs';
import { SWIRL_CSS } from './widget/swirl.mjs';
import { sql, tx, now, overLimit, peekLimit, kvSet, kvGet, kvTake, kvDel, usingRedis, allowErase, securityEvent, forgetAppInfo } from './store.mjs';
import { supporterOf, toMicro, toUsdc } from './records.mjs';
import { AccessError, developerByAppId, minOf, parseMinimum, newApiKey } from './access.mjs';
import { SITE_URL, KNOWN_HOSTS, setupPrompt as setupLine } from '../site.config.mjs';
import { checkWallet } from './developers.mjs';
import { checkRequests, ACTIVE_DAYS } from './matching.mjs';
import { NETWORK } from './solana.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PAGE_DIR = path.join(HERE, 'dashboard');
const sha = x => crypto.createHash('sha256').update(x).digest('hex');

export const NONCE_TTL_SEC = 5 * 60;
export const SESSION_DAYS = 30;     // stay signed in on a device for 30 days (the big changes still need a fresh signature)
export const COOKIE = '__Host-backd_session';
export const DASH_PER_HOUR = 1200;     // all dashboard calls from one place (the first-visit screen polls)
export const NONCES_PER_HOUR = 60;     // sign-in attempts asked for from one place
export const BAD_SIGNS_PER_HOUR = 30;  // wrong or replayed signatures from one place, then it waits
export const MAX_LISTED = 1000;        // supporters sent to the page at most
const SAFE = 'This is not a payment and cannot move money.';

// Same headers as the rest of Backd, minus CORS: the dashboard API answers its own page only.
const SECURITY = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin' };
// The dashboard page: scripts, styles, fonts and calls only from Backd itself, no framing.
export const DASH_CSP = "default-src 'self'; script-src 'self'; style-src 'self'; font-src 'self'; "
  + "img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'";
const PAGE = { 'X-Frame-Options': 'DENY', 'Content-Security-Policy': DASH_CSP, 'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Cross-Origin-Opener-Policy': 'same-origin' };

// Which site the signed message must name. Live: the public address. On a developer's own computer
// (tests, local runs), the localhost address the page was opened on.
const publicUrl = () => (process.env.BACKD_PUBLIC_URL || SITE_URL).replace(/\/$/, '');
export function siteOf(req) {
  const host = String(req.headers.host ?? '');
  if (!process.env.VERCEL && /^(localhost|127\.0\.0\.1)(:\d{1,5})?$/.test(host)) return { domain: host, origin: `http://${host}` };
  // Live on one of this copy's own addresses (KNOWN_HOSTS in site.config.mjs): the one the page
  // was opened on, so the wallet shows the address in its bar and the same-origin check passes there too.
  // Anything else (preview builds): the public address, as before.
  if (process.env.VERCEL && KNOWN_HOSTS.includes(host)) return { domain: host, origin: `https://${host}` };
  const u = new URL(publicUrl());
  return { domain: u.host, origin: u.origin };
}

// ---------- signatures ----------
const SPKI_ED25519 = Buffer.from('302a300506032b6570032100', 'hex');
export function signatureOk(address, message, signature) {
  try {
    const pub = Buffer.from(getAddressEncoder().encode(address));
    if (pub.length !== 32 || signature.length !== 64) return false;
    const key = crypto.createPublicKey({ key: Buffer.concat([SPKI_ED25519, pub]), format: 'der', type: 'spki' });
    return crypto.verify(null, message, key, signature);
  } catch { return false; }
}
const bytes = (b64, max) => {
  const s = String(b64 ?? '');
  if (!s || s.length > max || !/^[A-Za-z0-9+/=_-]+$/.test(s)) return null;
  return Buffer.from(s, 'base64');
};

// Make a nonce for one purpose. `bind` = what it may be used for (app id, wallet, new wallet).
// No Chain ID on purpose: it is optional in Sign In With Solana, and Phantom refuses to show a
// message whose Chain ID differs from the network the wallet is set to (mainnet by default), so a
// devnet Chain ID broke sign-in on phones. Signing in moves no money and touches no network; the
// domain, URI, one-use nonce and expiry are what tie the signature to Backd.
async function makeNonce(site, statement, bind) {
  const nonce = crypto.randomBytes(16).toString('hex');
  const t = now();
  const fields = { domain: site.domain, statement, uri: `${site.origin}/dashboard`, version: '1',
    nonce, issuedAt: new Date(t).toISOString(), expirationTime: new Date(t + NONCE_TTL_SEC * 1e3).toISOString() };
  await kvSet(`dnonce:${nonce}`, { fields, ...bind }, NONCE_TTL_SEC);
  return fields;
}
const badSign = () => new AccessError('bad_signature', 'That signature did not check out. Try again', 401);
// Check one signed message: the nonce is used up here (whatever the outcome), the text must be
// exactly the one Backd asked for, for this wallet, and the signature must be that wallet's.
async function useProof(proof, { purpose, address, appId, newWallet }, ctx) {
  const ip = ctx.ip;
  if (await peekLimit(`dashbad:${ip}`, BAD_SIGNS_PER_HOUR, 3600)) throw slowDown();
  const fail = async () => { await overLimit(`dashbad:${ip}`, Infinity, 3600); await securityEvent('bad_signature', ip, purpose); return badSign(); };
  const nonce = String(proof?.nonce ?? '');
  if (!/^[0-9a-f]{32}$/.test(nonce)) throw await fail();
  const rec = await kvTake(`dnonce:${nonce}`);
  if (!rec || rec.purpose !== purpose) throw await fail();
  if ((rec.appId ?? null) !== (appId ?? null) || (rec.newWallet ?? null) !== (newWallet ?? null)) throw await fail();
  if (rec.address && rec.address !== address) throw await fail();
  if (Date.parse(rec.fields.expirationTime) <= now()) throw await fail();
  // the text names the Backd address it was made on: it must be the one this call arrived on
  if (rec.fields.domain !== ctx.site.domain || rec.fields.uri !== `${ctx.site.origin}/dashboard`) throw await fail();
  const message = bytes(proof.signedMessage, 4000), signature = bytes(proof.signature, 200);
  if (!message || !signature || !isAddress(String(address ?? ''))) throw await fail();
  if (!message.equals(Buffer.from(signInText({ ...rec.fields, address }), 'utf8'))) throw await fail();
  if (!signatureOk(address, message, signature)) throw await fail();
  return rec;
}

// ---------- sessions ----------
const cookieOf = req => {
  const m = /(?:^|;\s*)__Host-backd_session=([A-Za-z0-9_-]{43})(?:;|$)/.exec(String(req.headers.cookie ?? ''));
  return m ? m[1] : null;
};
async function sessionOf(req) {
  const token = cookieOf(req);
  const s = token ? await kvGet(`dsess:${sha(token)}`) : null;
  if (!s || s.exp <= now()) throw new AccessError('signed_out', 'Sign in again', 401);
  // "sign out everywhere" ends every session of this wallet started before it
  const ended = await kvGet(`dsessend:${s.wallet}`);
  if (ended && s.created <= ended) throw new AccessError('signed_out', 'Sign in again', 401);
  return s;
}
const setCookie = (token, maxAge) => `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;
// A new session for a wallet that just proved it is theirs.
async function startSession(ctx, wallet) {
  // a fresh token every sign-in, and the browser's old session (if any) ends here (ASVS 3.2.1)
  const old = cookieOf(ctx.req);
  if (old) await kvDel(`dsess:${sha(old)}`);
  const token = crypto.randomBytes(32).toString('base64url');
  const t = now();
  await kvSet(`dsess:${sha(token)}`, { wallet, created: t, exp: t + SESSION_DAYS * 864e5 }, SESSION_DAYS * 86400);
  ctx.cookies.push(setCookie(token, SESSION_DAYS * 86400));
  await securityEvent('signin', ctx.ip, short(wallet));
  return { wallet };
}

// ---------- signing in from a phone's own browser (Safari, Chrome) ----------
// A phone browser has no wallet inside it, so the wallet app is asked through its documented links:
// "connect" (shares the wallet's public address), then "signMessage" (signs the same Sign In With Solana
// text as on a computer). Each time the wallet app sends the person back to /dashboard with an encrypted
// answer. Phantom: https://docs.phantom.com/phantom-deeplinks (connect, signMessage, encryption);
// Solflare uses the same scheme: https://docs.solflare.com/solflare/technical/deeplinks
//
// By the book:
//  - the pending sign-in lives on the server (10 minutes), found by a random token in its own __Host-
//    cookie; the browser tab can change (iPhones often open the way back in a new tab) without losing it
//  - every step must come from the browser that started it (that cookie), so a sign-in link sent to
//    someone else can't sign the sender in with the other person's wallet, and nobody can be pushed
//    into someone else's session
//  - each step is used once (taken from storage as it is read); the signed text carries the usual
//    one-time nonce, this site's domain and a 5-minute expiry, checked by useProof like any sign-in
//  - the encryption key is made fresh for every connect (the docs advise a new key per connect)
//  - after a signed sign-in, the phone remembers the wallet (90 days), so the next sign-in skips
//    "connect" and goes straight to signMessage: one trip to the wallet app instead of two. What is
//    remembered (wallet address, the connect's encryption key and the wallet's session token) is stored
//    on the server encrypted with a key that only the phone's __Host-backd_wallet cookie holds, so
//    neither side alone can use it. It signs nobody in: the wallet must still approve the sign-in text
//  - the links Backd sends the wallet hold only what the protocol needs: this site's address, a public
//    key, the way back, and the encrypted request
export const PHONE_TTL_SEC = 10 * 60;
export const PHONE_COOKIE = '__Host-backd_phone';
export const PHONE_WALLETS = {
  phantom: { name: 'Phantom', base: 'https://phantom.com/ul/v1/', keyParam: 'phantom_encryption_public_key' },
  solflare: { name: 'Solflare', base: 'https://solflare.com/ul/v1/', keyParam: 'solflare_encryption_public_key' },
};
const toB58 = b => getBase58Decoder().decode(Uint8Array.from(b));
const fromB58 = (s, max) => {
  s = String(s ?? '');
  if (!s || s.length > max || !/^[1-9A-HJ-NP-Za-km-z]+$/.test(s)) return null;
  try { return Uint8Array.from(getBase58Encoder().encode(s)); } catch { return null; }
};
const phoneTokenOf = req => /(?:^|;\s*)__Host-backd_phone=([A-Za-z0-9_-]{43})(?:;|$)/.exec(String(req.headers.cookie ?? ''))?.[1] ?? null;
// Lax, not Strict: the way back is a link opened by the wallet app (another app), and the cookie must
// still be there. It is only ever read by this site's own JSON calls (Origin checked), never by a page load.
const setPhoneCookie = (token, maxAge) => `${PHONE_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
const noFlow = () => new AccessError('no_phone_signin', 'This sign-in was started in another browser or took too long. Start again here', 409);
const cancelled = () => new AccessError('cancelled', 'Sign-in cancelled. Nothing was signed', 400);
// Take this browser's pending sign-in (once), at the step it is expected to be at.
async function takePhone(ctx, step) {
  const token = phoneTokenOf(ctx.req);
  const p = token ? await kvTake(`dphone:${sha(token)}`) : null;
  ctx.cookies.push(setPhoneCookie('', 0));
  if (!p || ![step].flat().includes(p.step) || p.exp <= now()) throw noFlow();
  return { ...p, token };
}

// The remembered wallet on this phone (see above). Cookie: <record id>.<key>; record: secretbox(JSON, key).
export const LINK_DAYS = 90;
export const LINK_COOKIE = '__Host-backd_wallet';
const linkCookieOf = req => /(?:^|;\s*)__Host-backd_wallet=([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})(?:;|$)/.exec(String(req.headers.cookie ?? ''));
const setLinkCookie = (value, maxAge) => `${LINK_COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
async function loadLink(req) {
  const m = linkCookieOf(req);
  if (!m) return null;
  const rec = await kvGet(`dlink:${sha(m[1])}`);
  const key = Buffer.from(m[2], 'base64url');
  if (!rec || key.length !== 32) return null;
  const out = nacl.secretbox.open(Buffer.from(rec.box, 'base64'), Buffer.from(rec.n, 'base64'), key);
  if (!out) return null;
  try {
    const j = JSON.parse(Buffer.from(out).toString('utf8'));
    if (!PHONE_WALLETS[j.wallet] || !isAddress(String(j.address ?? '')) || !j.shared || !j.session || !j.pub) return null;
    return { ...j, rid: m[1], key: m[2] };
  } catch { return null; }
}
async function rememberLink(ctx, p, old) {
  const rid = old?.rid ?? crypto.randomBytes(16).toString('base64url'), key = old?.key ?? crypto.randomBytes(32).toString('base64url');
  const n = nacl.randomBytes(24);
  const box = nacl.secretbox(Buffer.from(JSON.stringify({ wallet: p.wallet, address: p.address, pub: p.pub, shared: p.shared, session: p.session })), n, Buffer.from(key, 'base64url'));
  await kvSet(`dlink:${sha(rid)}`, { n: Buffer.from(n).toString('base64'), box: Buffer.from(box).toString('base64') }, LINK_DAYS * 86400);
  ctx.cookies.push(setLinkCookie(`${rid}.${key}`, LINK_DAYS * 86400));
}
async function forgetLink(ctx, link) {
  if (link?.rid) await kvDel(`dlink:${sha(link.rid)}`);
  ctx.cookies.push(setLinkCookie('', 0));
}
// The wallet's "signMessage" link for the sign-in text, using an existing connect (its key and session).
async function signLink(ctx, c) {
  const fields = await makeNonce(ctx.site, `Sign in to the Backd dashboard. ${SAFE}`, { purpose: 'signin', address: c.address });
  const text = signInText({ ...fields, address: c.address });
  const nonce = nacl.randomBytes(24);
  const payload = nacl.box.after(Buffer.from(JSON.stringify({ message: toB58(Buffer.from(text, 'utf8')), session: c.session, display: 'utf8' })),
    nonce, Buffer.from(c.shared, 'base64'));
  const q = new URLSearchParams({ dapp_encryption_public_key: c.pub, nonce: toB58(nonce),
    redirect_link: `${ctx.site.origin}/dashboard?wallet_step=sign`, payload: toB58(payload) });
  return { siws: fields.nonce, link: `${PHONE_WALLETS[c.wallet].base}signMessage?${q}` };
}
// Open the wallet's encrypted answer (NaCl box, as the docs' demo app: box.before + box.open.after).
async function openAnswer(b, p, ctx) {
  if (b.errorCode !== undefined) throw cancelled();
  if (await peekLimit(`dashbad:${ctx.ip}`, BAD_SIGNS_PER_HOUR, 3600)) throw slowDown();
  const fail = async () => { await overLimit(`dashbad:${ctx.ip}`, Infinity, 3600); await securityEvent('bad_signature', ctx.ip, 'phone-signin'); return badSign(); };
  const nonce = fromB58(b.nonce, 64), data = fromB58(b.data, 4000);
  if (!p.shared || !nonce || nonce.length !== 24 || !data) throw await fail();
  const out = nacl.box.open.after(data, nonce, Buffer.from(p.shared, 'base64'));
  if (!out) throw await fail();
  try { const j = JSON.parse(Buffer.from(out).toString('utf8')); if (j && typeof j === 'object') return j; } catch {}
  throw await fail();
}

// The app, only if this wallet gets its payouts.
async function ownApp(s, appId) {
  const dev = await developerByAppId(appId);
  if (!dev || dev.wallet !== s.wallet) throw new AccessError('unknown_app', 'No app with that id for this wallet', 404);
  return dev;
}
const shortPrompt = () => setupLine(publicUrl().replace(/^https?:\/\//, ''));
const short = w => `${w.slice(0, 4)}…${w.slice(-4)}`;
export const setupPrompt = wallet => `${shortPrompt()}. My Solana wallet address is ${wallet}.`;
const existingPrompt = dev => `${shortPrompt()}. Use my existing Backd app ${dev.appId} `
  + `(payouts to ${dev.wallet}) instead of registering a new one; I will put its secret key in the server's .env as BACKD_API_KEY myself.`;

// Change one app's settings, only while this wallet still gets its payouts ($1 app id, $2 wallet).
async function ownedUpdate(set, args) {
  if (!(await sql(`update apps set ${set} where app_id = $1 and wallet = $2 returning app_id`, args)).length)
    throw new AccessError('unknown_app', 'No app with that id for this wallet', 404);
  await forgetAppInfo(args[0]);
}

// ---------- routes ----------
const slowDown = () => new AccessError('slow_down', 'Too many tries from here. Wait a little and try again', 429);
export const ACCENTS = ['rainbow', 'navy', 'blue', 'violet', 'green', 'orange', 'pink'];
const routes = {
  // 1. Ask for a message to sign. purpose: signin | rotate-key | delete | wallet
  async nonce(b, ctx) {
    if (await overLimit(`dashnonce:${ctx.ip}`, NONCES_PER_HOUR, 3600)) throw slowDown();
    const purpose = String(b.purpose ?? 'signin');
    if (purpose === 'signin') return { fields: await makeNonce(ctx.site, `Sign in to the Backd dashboard. ${SAFE}`, { purpose }) };
    const s = await sessionOf(ctx.req), dev = await ownApp(s, b.appId);
    const bind = { appId: dev.appId, address: s.wallet };
    if (purpose === 'rotate-key')
      return { fields: await makeNonce(ctx.site, `Swap the secret key of "${dev.name}" (${dev.appId}). The old key stops working at once. ${SAFE}`, { ...bind, purpose }) };
    if (purpose === 'delete')
      return { fields: await makeNonce(ctx.site, `Delete "${dev.name}" (${dev.appId}) and its supporter list from Backd. ${SAFE}`, { ...bind, purpose }) };
    if (purpose === 'wallet') {
      const { wallet: to } = await checkWallet(b.newWallet);
      if (to === dev.wallet) throw new AccessError('same_wallet', 'That is already the payout wallet');
      const nb = { appId: dev.appId, newWallet: to };
      return {
        current: await makeNonce(ctx.site, `Move the payouts of "${dev.name}" (${dev.appId}) to ${to}. ${SAFE}`, { ...nb, address: s.wallet, purpose: 'wallet-from' }),
        next: await makeNonce(ctx.site, `Receive the payouts of "${dev.name}" (${dev.appId}) in this wallet. ${SAFE}`, { ...nb, address: to, purpose: 'wallet-to' }),
      };
    }
    throw new AccessError('bad_purpose', 'Unknown purpose');
  },
  // 2. Hand back the signed message: a session starts.
  async signin(b, ctx) {
    const address = String(b.account ?? '');
    await useProof(b, { purpose: 'signin', address }, ctx);
    return startSession(ctx, address);
  },
  // Phone browsers, 1 of 3: a fresh sign-in for this browser, and the "connect" link for each wallet app.
  async 'phone-start'(b, ctx) {
    if (await overLimit(`dashnonce:${ctx.ip}`, NONCES_PER_HOUR, 3600)) throw slowDown();
    const keys = nacl.box.keyPair();
    const token = crypto.randomBytes(32).toString('base64url');
    // A wallet this phone signed in with before: straight to signMessage (one trip), if still remembered.
    const link = await loadLink(ctx.req);
    let quick = null, remembered = null;
    if (link) {
      const { siws, link: url } = await signLink(ctx, link);
      quick = { wallet: link.wallet, address: link.address, pub: link.pub, shared: link.shared, session: link.session, siws };
      remembered = { wallet: PHONE_WALLETS[link.wallet].name, address: link.address, link: url };
    } else if (linkCookieOf(ctx.req)) ctx.cookies.push(setLinkCookie('', 0)); // expired or unreadable: drop it
    // Phantom, first time: try its one-step "signIn" link (connect + sign the same Sign In With Solana text in
    // one trip). It is in Phantom's own demo app (github.com/phantom/deep-link-demo-app) but not yet in its
    // docs, so it is used carefully: the signature must check out over Backd's exact text (useProof, as
    // always); if it doesn't, or no signature comes back, the answer is used as a plain connect and the
    // sign-in goes on with signMessage (two trips, as before). The page turns it off after a wallet error.
    const oneStep = b.oneStep !== false;
    const any = oneStep ? await makeNonce(ctx.site, `Sign in to the Backd dashboard. ${SAFE}`, { purpose: 'signin' }) : null;
    await kvSet(`dphone:${sha(token)}`, { step: 'connect', secret: Buffer.from(keys.secretKey).toString('base64'),
      pub: toB58(keys.publicKey), exp: now() + PHONE_TTL_SEC * 1e3, quick, siwsAny: any?.nonce ?? null }, PHONE_TTL_SEC);
    ctx.cookies.push(setPhoneCookie(token, PHONE_TTL_SEC));
    const q = new URLSearchParams({ app_url: ctx.site.origin, dapp_encryption_public_key: toB58(keys.publicKey),
      redirect_link: `${ctx.site.origin}/dashboard?wallet_step=connect` });
    const links = Object.fromEntries(Object.entries(PHONE_WALLETS).map(([id, w]) => [id, `${w.base}connect?${q}`]));
    if (any) links.phantom = `${PHONE_WALLETS.phantom.base}signIn?${new URLSearchParams({ ...Object.fromEntries(q),
      payload: toB58(Buffer.from(JSON.stringify(any), 'utf8')) })}`;
    return { remembered, links };
  },
  // 2 of 3: the wallet app came back with its address. Answer with the "sign this message" link.
  async 'phone-connect'(b, ctx) {
    const p = await takePhone(ctx, 'connect');
    const id = Object.keys(PHONE_WALLETS).find(k => b[PHONE_WALLETS[k].keyParam] !== undefined);
    if (b.errorCode !== undefined) throw cancelled();
    const theirs = id && fromB58(b[PHONE_WALLETS[id].keyParam], 64);
    if (!theirs || theirs.length !== 32) throw badSign();
    const shared = nacl.box.before(theirs, Buffer.from(p.secret, 'base64'));
    const got = await openAnswer(b, { shared: Buffer.from(shared).toString('base64') }, ctx);
    const address = String(got.address ?? got.public_key ?? ''), session = String(got.session ?? '');
    if (!isAddress(address) || !session || session.length > 2000) throw badSign();
    const c = { wallet: id, address, pub: p.pub, shared: Buffer.from(shared).toString('base64'), session };
    // Came back from Phantom's one-step sign-in with a signature: check it over Backd's exact text first
    // (a quiet check, so a wallet that signs something else just falls through to the second trip).
    if (p.siwsAny && got.signature !== undefined) {
      const sig = fromB58(got.signature, 200), rec = await kvGet(`dnonce:${p.siwsAny}`);
      const text = rec && Buffer.from(signInText({ ...rec.fields, address }), 'utf8');
      if (sig?.length === 64 && text && signatureOk(address, text, sig)) {
        await useProof({ nonce: p.siwsAny, signedMessage: text.toString('base64'), signature: Buffer.from(sig).toString('base64') },
          { purpose: 'signin', address }, ctx);
        const out = await startSession(ctx, address);
        const old = await loadLink(ctx.req);
        if (old) await kvDel(`dlink:${sha(old.rid)}`);
        await rememberLink(ctx, c, null);
        return { ...out, signedIn: true };
      }
      // a signature came back but not over Backd's text: noted in the security log, then the normal second trip
      await securityEvent('bad_signature', ctx.ip, 'phone-one-step');
    }
    if (p.siwsAny) await kvDel(`dnonce:${p.siwsAny}`);
    const { siws, link } = await signLink(ctx, c);
    // the next step: same browser, same 10 minutes. The connect is kept with it, to be remembered
    // (encrypted, see rememberLink) only once the wallet has signed.
    await kvSet(`dphone:${sha(p.token)}`, { step: 'sign', ...c, siws, exp: p.exp }, Math.max(1, Math.ceil((p.exp - now()) / 1e3)));
    ctx.cookies.length = 0; ctx.cookies.push(setPhoneCookie(p.token, Math.max(1, Math.ceil((p.exp - now()) / 1e3))));
    return { wallet: PHONE_WALLETS[id].name, address, link };
  },
  // 3 of 3: the wallet app came back with the signature. Checked like any sign-in; a session starts.
  async 'phone-finish'(b, ctx) {
    // one way back for both: a remembered wallet's sign-in is still at 'connect', with its quick part
    const t = await takePhone(ctx, ['sign', 'connect']);
    const quick = t.step === 'connect';
    const p = quick ? (t.quick ? { ...t.quick, token: t.token } : null) : t;
    if (!p) throw noFlow();
    const link = await loadLink(ctx.req);
    // the wallet refused the remembered connect (not just "cancel"): forget it, the next sign-in connects again
    if (quick && b.errorCode !== undefined && String(b.errorCode) !== '4001') await forgetLink(ctx, link);
    const got = await openAnswer(b, p, ctx);
    const signature = fromB58(got.signature, 200);
    const rec = await kvGet(`dnonce:${p.siws}`);
    if (!rec) throw noFlow();
    if (!signature || signature.length !== 64) throw badSign();
    const text = signInText({ ...rec.fields, address: p.address });
    await useProof({ nonce: p.siws, signedMessage: Buffer.from(text, 'utf8').toString('base64'), signature: Buffer.from(signature).toString('base64') },
      { purpose: 'signin', address: p.address }, ctx);
    const out = await startSession(ctx, p.address);
    const same = link?.address === p.address && link?.wallet === p.wallet;
    if (link && !same) await kvDel(`dlink:${sha(link.rid)}`);
    await rememberLink(ctx, p, same && quick ? link : null);
    return out;
  },
  async signout(b, ctx) {
    const token = cookieOf(ctx.req);
    if (token) await kvDel(`dsess:${sha(token)}`);
    ctx.cookies.push(setCookie('', 0));
    return { ok: true };
  },
  // End every session of this wallet, on every phone and computer (a lost phone, a shared computer).
  // This browser is signed out too. No signature needed: it can only sign people out.
  async 'signout-everywhere'(b, ctx) {
    const s = await sessionOf(ctx.req);
    await kvSet(`dsessend:${s.wallet}`, now(), SESSION_DAYS * 86400 + 60);
    const token = cookieOf(ctx.req);
    if (token) await kvDel(`dsess:${sha(token)}`);
    ctx.cookies.push(setCookie('', 0));
    await securityEvent('signout_everywhere', ctx.ip, short(s.wallet));
    return { ok: true };
  },
  // Who is signed in, and their apps. No apps yet: the setup prompt, with their wallet in it.
  async me(b, ctx) {
    const s = await sessionOf(ctx.req);
    const apps = (await sql('select app_id, name from apps where wallet = $1 order by created_at desc', [s.wallet])).map(d => ({ appId: d.app_id, name: d.name }));
    return { wallet: s.wallet, network: NETWORK.label, apps, setupPrompt: setupPrompt(s.wallet) };
  },
  // The supporters home: two numbers and the list.
  async app(b, ctx) {
    const s = await sessionOf(ctx.req), dev = await ownApp(s, b.appId);
    // settle this app's open payment links first, so a fresh payment shows (a few at most)
    const open = (await sql("select reference from pay_links where app = $1 and status = 'pending' order by created_at desc limit 5", [dev.appId])).map(r => r.reference);
    if (open.length) await checkRequests({ references: open, waitMs: 8_000 }).catch(() => {});
    const t = now(), since = t - ACTIVE_DAYS * 864e5;
    const mine = (await sql('select * from supporters where app = $1', [dev.appId])).map(supporterOf);
    // this app's payments (older ones saved without an app id count through their supporter)
    const [{ micro }] = await sql(`select coalesce(sum(amount_micro), 0)::bigint as micro from payments
      where paid_at > $2 and (app = $1 or (app is null and signature in (select last_payment from supporters where app = $1)))`, [dev.appId, since]);
    const usdc30 = toUsdc(micro);
    // the graph: the same payments, summed per 15 minutes (every time zone is a multiple of 15 minutes, so the
    // page can put each one on the right local day). Times and amounts only: no emails, no wallets.
    const paid30 = (await sql(`select (paid_at / 900000) * 900000 as at, sum(amount_micro)::bigint as micro from payments
      where paid_at > $2 and (app = $1 or (app is null and signature in (select last_payment from supporters where app = $1)))
      group by 1 order by 1`, [dev.appId, since])).map(r => [Number(r.at), toUsdc(r.micro)]);
    const lastAmount = Object.fromEntries((await sql('select signature, amount_micro from payments where signature = any($1)', [mine.map(x => x.lastPayment).filter(Boolean)]))
      .map(p => [p.signature, toUsdc(p.amount_micro)]));
    const list = mine.map(x => ({ email: x.email, active: x.activeUntil > t, activeUntil: new Date(x.activeUntil).toISOString(),
      lastAmount: lastAmount[x.lastPayment] ?? null }))
      .sort((x, y) => (y.active - x.active) || (Date.parse(y.activeUntil) - Date.parse(x.activeUntil)));
    return { appId: dev.appId, name: dev.name, wallet: dev.wallet, minAmount: minOf(dev), network: NETWORK.label,
      accent: ACCENTS.includes(dev.accent) ? dev.accent : 'rainbow', activeSupporters: list.filter(x => x.active).length, usdcLast30Days: usdc30, paidLast30Days: paid30, supporters: list.slice(0, MAX_LISTED),
      total: list.length, setupPrompt: existingPrompt(dev) };
  },
  async minimum(b, ctx) {
    const s = await sessionOf(ctx.req), dev = await ownApp(s, b.appId);
    const minUsdc = parseMinimum(b.minAmount);
    await ownedUpdate('min_micro = $3', [dev.appId, s.wallet, toMicro(minUsdc)]);
    return { appId: dev.appId, minAmount: minUsdc };
  },
  // The dashboard's accent colour (one of a fixed list; rainbow is the black-and-white default).
  async accent(b, ctx) {
    const s = await sessionOf(ctx.req), dev = await ownApp(s, b.appId);
    const accent = String(b.accent ?? '');
    if (!ACCENTS.includes(accent)) throw new AccessError('bad_accent', `Accent must be one of: ${ACCENTS.join(', ')}`);
    await ownedUpdate('accent = $3', [dev.appId, s.wallet, accent]);
    return { appId: dev.appId, accent };
  },
  // New secret key, shown once. Needs a fresh signature from the payout wallet.
  async 'rotate-key'(b, ctx) {
    const s = await sessionOf(ctx.req), dev = await ownApp(s, b.appId);
    await useProof(b.proof, { purpose: 'rotate-key', address: s.wallet, appId: dev.appId }, ctx);
    const { apiKey, apiKeyHash } = newApiKey();
    await ownedUpdate('api_key_hash = $3, key_rotated_at = $4', [dev.appId, s.wallet, apiKeyHash, now()]);
    await securityEvent('key_swapped', ctx.ip, dev.appId);
    return { appId: dev.appId, apiKey };
  },
  // New payout wallet: the current wallet agrees, and the new wallet proves it is theirs.
  async wallet(b, ctx) {
    const s = await sessionOf(ctx.req), dev = await ownApp(s, b.appId);
    const { wallet: to } = await checkWallet(b.newWallet);
    await useProof(b.current, { purpose: 'wallet-from', address: s.wallet, appId: dev.appId, newWallet: to }, ctx);
    await useProof(b.next, { purpose: 'wallet-to', address: to, appId: dev.appId, newWallet: to }, ctx);
    await ownedUpdate('wallet = $3, wallet_changed_at = $4, wallet_proven = true', [dev.appId, s.wallet, to, now()]);
    await securityEvent('payout_wallet_changed', ctx.ip, `${dev.appId} ${short(s.wallet)} to ${short(to)}`);
    return { appId: dev.appId, wallet: to, note: `Payouts now go to ${short(to)}. Sign in with that wallet to manage this app.` };
  },
  // Delete the app and the personal data kept for it (supporters, payments, links, codes).
  async delete(b, ctx) {
    const s = await sessionOf(ctx.req), dev = await ownApp(s, b.appId);
    await useProof(b.proof, { purpose: 'delete', address: s.wallet, appId: dev.appId }, ctx);
    await tx(async q => {
      if (!(await q('select 1 from apps where app_id = $1 and wallet = $2 for update', [dev.appId, s.wallet])).length) throw new AccessError('unknown_app', 'No app with that id for this wallet', 404);
      const gone = (await q('select last_payment from supporters where app = $1 and last_payment is not null', [dev.appId])).map(r => r.last_payment);
      const pays = `app = $1 or (app is null and signature = any($2))`;
      const nPays = (await q(`select count(*)::int as n from payments where ${pays}`, [dev.appId, gone]))[0].n;
      const count = async text => (await q(`with gone as (${text} returning 1) select count(*)::int as n from gone`, [dev.appId]))[0].n;
      await allowErase(q, 'app deleted by its developer', { payments: nPays });
      await q(`delete from payments where ${pays}`, [dev.appId, gone]);
      const removed = { supporters: await count('delete from supporters where app = $1'), pay_links: await count('delete from pay_links where app = $1'),
        codes: await count("delete from codes where left(key, length($1) + 1) = $1 || ':'"),
        x402_pending: await count('delete from x402_pending where app = $1'), x402_lost: await count('delete from x402_lost where app = $1'),
        renew_reminders: await count('delete from renew_reminders where app = $1'), apps: await count('delete from apps where app_id = $1') };
      for (const [t, n] of Object.entries(removed)) if (n) await q("insert into data_changes (at, action, tbl, count, reason) values ($1, 'delete', $2, $3, 'app deleted by its developer')", [now(), t, n]);
    });
    await forgetAppInfo(dev.appId);
    await securityEvent('app_deleted', ctx.ip, dev.appId);
    return { deleted: dev.appId };
  },
};

async function readJson(req) {
  if (req.body !== undefined && req.body !== null && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return req.body;
  let raw = typeof req.body === 'string' ? req.body : Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
  if (req.body === undefined) for await (const c of req) { raw += c; if (raw.length > 10_000) return undefined; }
  if (raw.length > 10_000) return undefined;
  try { return raw ? JSON.parse(raw) : {}; } catch { return null; }
}

// /v1/dash/<name>
export async function handleDash(req, res, urlPath, ip, log = console.log) {
  const ctx = { req, ip, site: siteOf(req), cookies: [] };
  const send = (status, obj) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...SECURITY,
      ...(ctx.cookies.length ? { 'Set-Cookie': ctx.cookies } : {}), ...(status === 429 ? { 'Retry-After': '600' } : {}) });
    res.end(JSON.stringify(obj));
  };
  try {
    const name = urlPath.slice('/v1/dash/'.length);
    if (req.method !== 'POST') return send(405, { error: 'method_not_allowed', message: 'Use POST' });
    if (!Object.hasOwn(routes, name)) return send(404, { error: 'not_found' });
    if (process.env.VERCEL && !usingRedis()) return send(503, { error: 'no_database' });
    // Only Backd's own page may call these (CSRF): same Origin, JSON body.
    if (req.headers.origin !== ctx.site.origin) return send(403, { error: 'bad_origin', message: 'Open the dashboard from Backd itself' });
    if (!/^application\/json\b/i.test(String(req.headers['content-type'] ?? ''))) return send(415, { error: 'json_only' });
    if (await overLimit(`dash:${ip}`, DASH_PER_HOUR, 3600)) throw slowDown();
    const body = await readJson(req);
    if (body === undefined || (body && JSON.stringify(body).length > 10_000)) return send(413, { error: 'too_big' });
    if (body === null || typeof body !== 'object' || Array.isArray(body)) return send(400, { error: 'bad_json' });
    send(200, await routes[name](body, ctx));
  } catch (e) {
    if (e instanceof AccessError) return send(e.status, { error: e.code, message: e.message });
    log('dashboard error:', e.message); send(500, { error: 'server_error' });
  }
}

// GET /dashboard (the page) and /dashboard/<file> (its script, style and the message builder).
const FILES = { 'dashboard.mjs': 'text/javascript; charset=utf-8', 'siws.mjs': 'text/javascript; charset=utf-8', 'dashboard.css': 'text/css; charset=utf-8',
  'icon-people.svg': 'image/svg+xml', 'icon-coin.svg': 'image/svg+xml',
  'wallet-phantom.svg': 'image/svg+xml', 'wallet-solflare.svg': 'image/svg+xml',
  'geist.woff2': 'font/woff2', 'geist-mono.woff2': 'font/woff2' }; // the site's font, served here too (no Google Fonts)
export function serveDashboard(urlPath, res) {
  let file, type;
  if (urlPath === '/dashboard' || urlPath === '/dashboard/') { file = 'index.html'; type = 'text/html; charset=utf-8'; }
  else { const n = urlPath.slice('/dashboard/'.length); if (Object.hasOwn(FILES, n)) { file = n; type = FILES[n]; } }
  if (urlPath === '/dashboard/swirl.css') { // the shared loader (src/widget/swirl.mjs), served as its own small stylesheet
    res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'no-cache', ...SECURITY }); return res.end(SWIRL_CSS);
  }
  if (!file) { res.writeHead(404, { 'Content-Type': 'application/json', ...SECURITY }); return res.end('{"error":"not_found"}'); }
  const body = fs.readFileSync(path.join(PAGE_DIR, file)); // read first: a missing file is a clean 500, not a half-sent page
  res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache', ...SECURITY, ...(file === 'index.html' ? PAGE : {}) });
  res.end(body);
}
