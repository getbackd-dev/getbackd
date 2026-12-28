// Backd HTTP API. Test money (Solana devnet) unless BACKD_NETWORK=mainnet (src/solana.mjs).
//   Public, called from the supporter's browser (identified by the public app id):
//     POST /v1/pay-link       {appId, email}        -> Solana Pay link (no code needed to pay)
//     POST /v1/unlock/start   {appId, email}        -> emails a 6-digit code
//     POST /v1/unlock/verify  {appId, email, code}  -> {unlockToken, active}
//     POST /v1/pay-status    {appId, reference}    -> {status} and, once paid, {unlockToken, email}
//     POST /v1/app-info      {appId}               -> {name, supporters} for the widget's badge
//     GET  /widget/<file>.mjs                      -> the drop-in widget (ES modules)
//     POST /v1/pay-tx        {appId, reference, claim?, account, covered?} -> unsigned transfer for a wallet in the browser to sign
//                            (covered: the wallet can sign without sending, so the network fee can be paid by Coinbase's
//                            x402 facilitator and the supporter needs no SOL; answers covered: true when it is, src/feecover.mjs)
//     POST /v1/pay-covered   {appId, reference, claim?, transaction} -> the signed fee-free transfer, sent through the facilitator
//     POST /v1/pay-info      {appId, reference}    -> {amount, status} of an open link (a phone hands the payment to a wallet app)
//     POST /v1/pay-phone/{start,sign-link,connect,finish} {appId, reference, claim, ...} -> pay from a phone browser through
//                            the wallet app's deeplinks and come back to the same page (src/payphone.mjs)
//     GET  /demo                                   -> a demo page with the widget on it (POST /demo/check = its server check)
//     GET  /health                                 -> {ok: true} for the host's health check
//   Agent payments (x402, see src/x402.mjs):
//     GET|POST /api/x402/support  {app, email, amount}  -> 402 "pay the developer", then, with PAYMENT-SIGNATURE, {supporter: true}
//   Hosted plug-in for AI coding tools (MCP, Streamable HTTP): POST /mcp  (see src/mcp-hosted.mjs)
//   Private, called from the developer's server with its secret key:
//     POST /v1/access  Authorization: Bearer sk_...  {unlockToken} -> {email, active, activeUntil}
//     POST /v1/app-check          Bearer sk_...  {appId?}  -> app details and setup health
//     POST /v1/supporter-status   Bearer sk_...  {email}   -> {email, active, activeUntil}
//     POST /v1/app-settings       Bearer sk_...  {minAmount} -> the app's minimum payment (default $1)
//     POST /v1/rotate-key         Bearer sk_...  {}          -> {apiKey} a new secret key; the old one stops working at once
//     POST /v1/owner/summary      Bearer bo_... (or X-Backd-Owner-Key)  {tzMinutes?} -> counts and totals for the whole of this Backd (owner keys only, src/owner.mjs)
//     POST /v1/owner/status       Bearer bo_... (or X-Backd-Owner-Key)  {sealed}    -> keep the owner's sealed status note (write keys only)
//   Supporter page (email code sign-in, session cookie, own Origin only; see src/supporter.mjs):
//     GET  /me                            -> the page: every app this email backs
//     POST /v1/me/{start,verify,list,export,remove,signout}
//   Support page (a plain link to one app's Support popup, see src/supportpage.mjs):
//     GET  /support/<appId>?amount=5      -> the page; the person approves in their own wallet
//   Developer dashboard (wallet sign-in, session cookie, own Origin only; see src/dash.mjs):
//     GET  /dashboard                     -> the page
//     POST /v1/dash/{nonce,signin,phone-start,phone-connect,phone-finish,signout,me,app,minimum,accent,rotate-key,wallet,delete}
//   "Email me when it's time to renew" (src/renewal.mjs): one email the day before access ends, only when asked for:
//     POST /v1/remind      {appId, reference, claim, on, key?}  -> {on}   (the browser whose payment landed)
//     GET  /renew/<id>  -> pay again, from the emailed link; POST /v1/renew-link {appId, link, amount} -> as /v1/pay-link
//     GET|POST /renew/<id>/stop  -> stops the reminders (one click in mail apps too)
//   Developer sign-up (open, rate-limited; used by the MCP plug-in):
//     POST /v1/register  {name, wallet, minAmount?}  -> {appId, apiKey}   (wallet = public address only)
import http from 'http';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { NETWORK, RPC_PROVIDER, COMMITMENT, rpcCheck } from './solana.mjs';
import { refuseSanctioned, refreshSanctionsList, sanctionsListInfo } from './sanctions.mjs';
import QRCode from 'qrcode';
import crypto from 'crypto';
import { createRequest, watchOnce, checkRequests, lookBack, prune, migrateSupporters } from './matching.mjs';
import { now, sql, tx, storageReady, usingPostgres, databaseName, hit, overLimit, peekLimit, securityEvent, _closeDb, kvGet, kvSet, appInfoKey, APP_INFO_CACHE_SEC } from './store.mjs';
import { linkOf, countActiveSupporters } from './records.mjs';
import { importOldRedisData, dailyBackup, lastBackup } from './backup.mjs';
import { register, appCheck, supporterLookup, appSettings, rotateKey } from './developers.mjs';
import { startUnlock, finishUnlock, checkAccess, developerByAppId, makeToken, loadSecret, AccessError, minOf } from './access.mjs';
import { buildPayTx } from './paytx.mjs';
import { buildCoveredTx, settleCovered, finishCoveredFor, coverStatus } from './feecover.mjs';
import { phoneStart, phoneSignLink, phoneConnect, phoneFinish } from './payphone.mjs';
import { ensureDemoApp, demoCheck } from './demo.mjs';
import { handleMcp } from './mcp-hosted.mjs';
import { agentSupport, appDoor, sweepPending, overX402Limit, facilitatorChoice } from './x402.mjs';
import { handleDash, serveDashboard } from './dash.mjs';
import { handleMe, servePortal } from './supporter.mjs';
import { supportPage, supportPageUrl, linkAmount } from './supportpage.mjs';
import { SITE_URL, NEWSLETTER } from '../site.config.mjs';
import { WEBHOOK_PATH, handleWebhook, webhookState } from './cardwebhook.mjs';
import { noteWebhook, cardRoutes, cardStatus, serveCardPage, sameOrigin, cardRefused, cardSweep, testWalletState, testWalletLine, rehearsalRoomUsd, testWalletLow, CARD_TEST_MAX_USD, CARD_PER_HOUR, APPLE_FILE_PATH } from './card.mjs';
import { noteSent } from './cardunsent.mjs';
import { OWNER_ROUTES, ownerSummary, ownerStatus, STATUS_MAX_CHARS } from './owner.mjs';
import { renewPage, renewalOf, reminderBox, setReminder, sendReminders, pruneReminders, maskEmail } from './renewal.mjs';

const newsletter = NEWSLETTER ? await import('./newsletter.mjs') : null; // hosted Backd's own; a copy has no such file

const sha = x => crypto.createHash('sha256').update(x).digest('hex');
const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const HERE = path.dirname(fileURLToPath(import.meta.url));
const WIDGET_DIR = path.join(HERE, 'widget');
const DEMO_FILE = path.join(HERE, '..', 'examples', 'demo.html');
export const MAX_AMOUNT = 10000; // USDC, a sanity cap on what the widget can put in a link
export const PAY_LINKS_PER_HOUR = 20; // per caller IP: every link is stored and watched on chain
const slowDown = () => new AccessError('slow_down', 'Too many tries from here. Wait a little and try again', 429);
// Limits on every route, so nobody can run up Backd's database, Solana or hosting usage
// (OWASP API4, unrestricted resource consumption). Cheap counters (one Redis INCR), per caller IP.
export const API_PER_HOUR = 2400;     // browser routes together; one open payment polls ~1200 times an hour
export const PAY_TX_PER_HOUR = 60;    // each one asks Solana three questions
export const PAY_PHONE_PER_HOUR = 150; // phone payments through a wallet app: the page refreshes its link about once a minute while it waits
export const BAD_KEYS_PER_HOUR = 300; // wrong secret keys from one place, then that place waits (generous: clouds share IPs)
// Routes a developer's SERVER calls with its secret key. Many apps can share one cloud IP, so these
// aren't capped per IP while the key is right; only wrong keys count against the IP.
const KEY_ROUTES = new Set(['POST /v1/access', 'POST /v1/app-check', 'POST /v1/supporter-status', 'POST /v1/app-settings', 'POST /v1/rotate-key', ...OWNER_ROUTES]);

const appOf = async appId => {
  const dev = await developerByAppId(appId);
  if (!dev) throw new AccessError('unknown_app', 'Unknown app id', 404);
  return dev;
};
// Accepts "5", 5, "12.50". Up to 6 decimals (USDC precision). Empty means "let the wallet ask".
export function parseAmount(raw) {
  if (raw == null || raw === '') return null;
  const str = String(raw).trim();
  if (!/^\d{1,6}(\.\d{1,6})?$/.test(str) || Number(str) <= 0 || Number(str) > MAX_AMOUNT)
    throw new AccessError('bad_amount', `Pick an amount between 0.01 and ${MAX_AMOUNT} USDC`);
  return str;
}

async function newPayLink(dev, email, rawAmount, httpReq, renew = false) {
  await refuseSanctioned(dev.wallet);
  const amount = parseAmount(rawAmount), min = minOf(dev);
  if (amount != null && Number(amount) < min) throw new AccessError('below_minimum', `The minimum is $${min} USDC`);
  // The reference ends up public on chain once paid, so it can't prove anything on its own.
  // The claim secret never leaves this response; only its hash is kept.
  const claim = crypto.randomBytes(24).toString('base64url');
  const r = await createRequest(email, dev.wallet, amount, { claimHash: sha(claim), app: dev.appId, minUsdc: min, renew },
    q => hit(q, `paylink:${callerIp(httpReq)}`, PAY_LINKS_PER_HOUR, 3600e3, slowDown));
  const qrSvg = await QRCode.toString(r.url, { type: 'svg', margin: 0, errorCorrectionLevel: 'M' });
  return { url: r.url, reference: r.reference, claim, amount, minAmount: min, qrSvg, network: NETWORK.label, testMoney: NETWORK.testMoney };
}
// Only the browser that asked for the link holds its claim secret.
async function ownRequest(b) {
  const dev = await appOf(b.appId);
  const req = linkOf((await sql('select * from pay_links where reference = $1', [String(b.reference ?? '')]))[0]);
  const ok = req && req.recipient === dev.wallet && (req.app ?? dev.appId) === dev.appId && req.claimHash && same(req.claimHash, sha(String(b.claim ?? '')));
  if (!ok) throw new AccessError('unknown_request', 'Unknown payment request', 404);
  return { dev, req };
}
async function openPay(b) {
  const { req } = await ownRequest(b);
  if (req.status !== 'pending' || now() > req.expiresAt) throw new AccessError('not_pending', 'This payment is no longer open. Start again');
  return req;
}
// A payment handed from a phone browser to a wallet app (#backd-pay=<reference>). The reference is
// already in the public Solana Pay link (QR code), so it only lets someone pay this request, which
// that link allows anyway. Nothing that needs the claim (status, unlock token, email) is given out.
async function openRequest(b) {
  const dev = await appOf(b.appId);
  const req = linkOf((await sql('select * from pay_links where reference = $1', [String(b.reference ?? '')]))[0]);
  if (!req || req.recipient !== dev.wallet || (req.app ?? dev.appId) !== dev.appId) throw new AccessError('unknown_request', 'Unknown payment request', 404);
  return { dev, req };
}
// Behind Railway's or Vercel's edge every request comes from the proxy; the edge puts the real
// caller in a header (X-Real-IP on Railway, X-Forwarded-For set by Vercel itself).
// Behind your own proxy (nginx, Caddy, Render, Fly...), set BACKD_TRUST_PROXY=1: the caller is then the
// last address in X-Forwarded-For, the one your proxy saw (earlier entries can be made up by the caller).
// Leave it unset when nothing sits in front of Backd, or anyone could pick their own address.
export const callerIp = req => (process.env.RAILWAY_ENVIRONMENT && req.headers['x-real-ip'])
  || (process.env.VERCEL && String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim())
  || (process.env.BACKD_TRUST_PROXY === '1' && String(req.headers['x-forwarded-for'] ?? '').split(',').at(-1).trim())
  || req.socket?.remoteAddress || 'unknown';

const routes = {
  // The owner's numbers and sealed status note (the owner's dashboard): owner key only, counts and totals only (src/owner.mjs).
  'POST /v1/owner/summary': (b, httpReq) => ownerSummary(b, httpReq),
  'POST /v1/owner/status': (b, httpReq) => ownerStatus(b, httpReq),
  'POST /v1/pay-link': async (b, httpReq) => {
    const dev = await appOf(b.appId);
    if (!b.email || String(b.email).trim().length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(b.email).trim())) throw new AccessError('bad_email', 'That does not look like an email');
    return newPayLink(dev, b.email, b.amount, httpReq);
  },
  // The same, from the link in a renewal reminder (src/renewal.mjs): the link says whose access it is. The email is never sent back.
  'POST /v1/renew-link': async (b, httpReq) => {
    const { dev, email } = await renewalOf(String(b.appId ?? ''), b.link);
    return newPayLink(dev, email, b.amount, httpReq, true);
  },
  // "Email me when it's time to renew", ticked or unticked on the thank-you screen: only by the browser whose payment landed.
  'POST /v1/remind': async b => {
    const { dev, req } = await ownRequest(b);
    if (req.status !== 'paid') throw new AccessError('not_paid', 'This payment has not landed yet');
    if (typeof b.on !== 'boolean') throw new AccessError('bad_choice', 'Say on or off');
    await setReminder(dev.appId, req.email, b.on, b.key);
    return { on: b.on };
  },
  // The widget polls this while the supporter pays. Only the browser that asked for the link
  // holds the claim secret, so it proves "I made this payment": once paid, Backd hands back an
  // unlock token straight away (no email code needed right after paying).
  'POST /v1/pay-status': async b => {
    let { dev, req } = await ownRequest(b);
    if (req.status === 'pending') { // look on chain now (there may be no background watcher)
      await checkRequests({ reference: req.reference, waitMs: 10_000 });
      await finishCoveredFor(req.reference); // a fee-free payment sent but not yet seen on chain
      ({ req } = await ownRequest(b));
    }
    if (req.status === 'paid') {
      const remind = await reminderBox(dev.appId, req.email, { key: b.remindKey, renewing: req.renew }).catch(() => null); // the box is an extra: a paid answer never waits on it
      if (req.renew) return { status: 'paid', email: maskEmail(req.email), remind }; // paid from an emailed link: not proof of whose email it is
      return { status: 'paid', email: req.email, unlockToken: makeToken(dev.appId, req.email, 'payment'), remind };
    }
    return { status: req.status === 'pending' && now() > req.expiresAt ? 'expired' : req.status };
  },
  // Same transfer as the link, built unsigned for a wallet that lives in this browser. With the claim
  // (the browser that made the link) or without it (a wallet app the phone handed the payment to).
  'POST /v1/pay-tx': async b => {
    const { req } = b.claim != null ? await ownRequest(b) : await openRequest(b);
    if (req.status !== 'pending' || now() > req.expiresAt) throw new AccessError('not_pending', 'This payment is no longer open. Start again');
    // A wallet that can sign without sending gets the fee-free transfer when it can be used; else the usual one.
    return (b.covered === true && await buildCoveredTx(req, b.account)) || buildPayTx(req, b.account);
  },
  // The fee-free transfer, signed by the supporter's wallet: Coinbase's facilitator pays the fee and sends it.
  'POST /v1/pay-covered': async (b, httpReq) => {
    const { req } = b.claim != null ? await ownRequest(b) : await openRequest(b);
    if (req.status !== 'pending' || now() > req.expiresAt) throw new AccessError('not_pending', 'This payment is no longer open. Start again');
    const r = await settleCovered(req, b.transaction, { ip: callerIp(httpReq), resourceUrl: supportResource(req) });
    await noteSent(req.reference).catch(e => console.log('card: record not cleared:', e.message)); // a card payment waiting for this link is sent now
    return { sent: true, pending: !!r.pending };
  },
  // A phone browser paying through a wallet app (Phantom, Solflare) and coming back: see src/payphone.mjs.
  // Every step needs the claim (only the browser that made the link has it) and an open payment.
  'POST /v1/pay-phone/start': async (b, httpReq) => phoneStart(await openPay(b), b, httpReq.headers.origin),
  'POST /v1/pay-phone/sign-link': async b => phoneSignLink(await openPay(b), b),
  'POST /v1/pay-phone/connect': async (b, httpReq) => phoneConnect(await openPay(b), b, callerIp(httpReq)),
  'POST /v1/pay-phone/finish': async (b, httpReq) => { const req = await openPay(b); return phoneFinish(req, b, callerIp(httpReq), supportResource(req)); },
  'POST /v1/pay-info': async b => {
    const { req } = await openRequest(b);
    const open = req.status === 'pending' && now() <= req.expiresAt;
    return { amount: req.amountAsked ?? null, status: open ? 'pending' : req.status === 'paid' ? 'paid' : 'expired', network: NETWORK.label, testMoney: NETWORK.testMoney };
  },
  'POST /demo/check': demoCheck,
  'POST /v1/app-info': async b => {
    const dev = await appOf(b.appId);
    const t = now();
    const supporters = await countActiveSupporters(dev.appId, t);
    const info = { name: dev.name, supporters, minAmount: minOf(dev), network: NETWORK.label, testMoney: NETWORK.testMoney };
    await kvSet(appInfoKey(dev.appId), info, APP_INFO_CACHE_SEC).catch(() => {});
    return info;
  },
  ...(newsletter && { 'POST /v1/newsletter': (b, req) => newsletter.newsletterSignup(b, callerIp(req), publicUrl()) }),
  'POST /v1/unlock/start': (b, req) => startUnlock(b.appId, b.email, callerIp(req)),
  'POST /v1/unlock/verify': (b, req) => finishUnlock(b.appId, b.email, b.code, callerIp(req)),
  'POST /v1/access': (b, req) => checkAccess((req.headers.authorization ?? '').replace(/^Bearer\s+/i, ''), b.unlockToken),
  // Developer setup (used by the MCP plug-in in mcp/). Only a public wallet address is ever given.
  'POST /v1/register': (b, req) => register(b, callerIp(req)),
  'POST /v1/app-check': appCheck,
  'POST /v1/supporter-status': supporterLookup,
  'POST /v1/app-settings': appSettings,
  'POST /v1/rotate-key': rotateKey,
  // Pay by Card (src/card.mjs): Apple Pay through Coinbase for supporters with no wallet. Off unless switched on.
  // Never for a payment started from a renewal link: Coinbase's sign-in needs the full email, which that link's holder isn't told.
  ...cardRoutes({ callerIp, ownRequest: async b => { const r = await ownRequest(b); if (r.req.renew) throw new AccessError('not_here', 'Pay by Card isn\'t available from this link', 403); return r; } }),
};
// The card routes other than "available" answer only Backd's own card screen (same origin), and none
// of them exist while the switch is off.
const CARD_OPEN = 'POST /v1/card/available';

// On every answer (OWASP ASVS 14.4 / API8): browsers must not guess content types or leak addresses.
export const SECURITY_HEADERS = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin' };
// On Backd's own pages (the demo): no framing by other sites, no plug-ins, no <base> tricks.
// The page's own scripts are left as they are (wallets inject theirs), so script-src stays open.
export const PAGE_HEADERS = { 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "frame-ancestors 'none'; base-uri 'self'; object-src 'none'; form-action 'self'",
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()' };

// Run-your-own copies (the public template) have two extra folders, read here:
//  - docs/: the agent setup guide and the full docs, written for "your-backd.example.com"; served with
//    this server's own address swapped in, so a coding agent told "Add Backd to this app: <host>/setup" works.
//  - public/: the operator's own pages (privacy policy, terms), when they add them.
// Hosted Backd has neither folder (Vercel serves its own site as static files), so nothing changes there.
const ROOT = path.join(HERE, '..');
export const DOC_PLACEHOLDER = 'your-backd.example.com';
const DOC_PAGES = { '/setup': ['docs/agent-setup.md', 'text/markdown; charset=utf-8'],
  '/llms-full.txt': ['docs/reference.md', 'text/plain; charset=utf-8'],
  '/privacy': ['public/privacy.html', 'text/html; charset=utf-8'], '/terms': ['public/terms.html', 'text/html; charset=utf-8'],
  '/robots.txt': ['public/robots.txt', 'text/plain; charset=utf-8'] };
export const withOwnAddress = text => {
  const own = new URL(publicUrl());
  return text.replaceAll(`https://${DOC_PLACEHOLDER}`, own.origin).replaceAll(DOC_PLACEHOLDER, own.host);
};

// /health: which money this Backd runs on, in words nobody can mistake, and whether real money has
// what it needs. Names and yes/no only: never an address, key or database URL.
// paymentProblems: counts only (no emails, amounts or addresses), for the daily health check. Any number
// above 0 is worth a look: rejected = a transaction tied to a payment link that didn't pay what was asked
// (the supporter may have paid without getting access); unfinished = an agent or fee-free payment sent
// more than 15 minutes ago that Backd still hasn't seen land. null = the database didn't answer.
export async function paymentProblems() {
  const [r] = await sql(`select (select count(*)::int from rejected where at > $1) as rejected,
    (select count(*)::int from x402_pending where at < $2) + (select count(*)::int from x402_lost where at < $2 and not failed) as unfinished`, [now() - 864e5, now() - 15 * 60e3]);
  return { rejected24h: r.rejected, unfinished: r.unfinished };
}
// solanaAnswers: false = Backd can't read Solana at all, so new payments aren't seen. solanaConnections: each one asked
// on its own; the first is the main one, and anything but "ok" is worth a look even while the public one covers for it.
export async function health() {
  const agent = facilitatorChoice();
  const solana = await rpcCheck();
  const sanctions = await sanctionsListInfo().catch(() => null);
  const problems = storageReady() ? await paymentProblems().catch(e => { console.log('health: database not answering:', e.message); return null; }) : null;
  const missing = NETWORK.testMoney ? [] : [
    ...(RPC_PROVIDER === 'public' ? ['HELIUS_API_KEY (the public Solana address is not for real traffic)'] : []),
    ...(agent.name === 'off' ? [`agent payments: ${agent.why}`] : []),
    ...(sanctions ? [] : ['sanctions list not readable']),
  ];
  return { ok: true, network: NETWORK.label, networkName: NETWORK.name, testMoney: NETWORK.testMoney,
    money: NETWORK.testMoney ? 'TEST money (no value)' : 'REAL money', usdcMint: NETWORK.usdcMint, commitment: COMMITMENT,
    rpc: RPC_PROVIDER, solanaAnswers: Object.values(solana).includes('ok'), solanaConnections: solana, records: usingPostgres() ? 'postgres' : 'none', database: databaseName(), databaseAnswers: problems !== null, paymentProblems: problems,
    lastBackup: problems ? await lastBackup().catch(() => null) : null, // older than 2 days: backups have stopped
    agentPayments: agent.name, cardCheckout: cardStatus().on ? `on (Coinbase sandbox${cardStatus().testFunder ? ', test USDC sender set' : ', test USDC sender NOT set'})` : 'off',
    ...(cardStatus().on ? { cardPaidSignal: `card screen + Coinbase order status; Coinbase webhook ${await webhookState()}` } : {}),
    ...(cardStatus().on && cardStatus().testFunder ? await (async () => { const w = await testWalletState();
      // cardTestWalletLow: the morning check flags it, so it's topped up before someone hits a paused test payment
      return { cardTestWallet: testWalletLine(w), cardTestPaymentsUpTo: Math.min(rehearsalRoomUsd(w), CARD_TEST_MAX_USD), cardTestWalletLow: testWalletLow(w) }; })() : {}), supporterFees: coverStatus() === 'off' ? 'paid by the supporter' : `paid by ${coverStatus()} (x402)`, sanctionsList: sanctions,
    ...(NETWORK.testMoney ? {} : { realMoneyReady: missing.length === 0, missing }) };
}

// Static files: only the widget modules (flat folder, .mjs), the demo page and the pages above.
function serveStatic(urlPath, res, send) {
  const doc = DOC_PAGES[urlPath.replace(/\/$/, '') || '/'];
  if (doc && fs.existsSync(path.join(ROOT, doc[0]))) {
    res.writeHead(200, { 'Content-Type': doc[1], 'Cache-Control': 'no-cache', ...SECURITY_HEADERS, ...(doc[1].startsWith('text/html') ? PAGE_HEADERS : {}) });
    return res.end(withOwnAddress(fs.readFileSync(path.join(ROOT, doc[0]), 'utf8')));
  }
  if (urlPath === '/health') return health().then(h => send(200, h));
  if (urlPath === '/') { res.writeHead(302, { Location: NETWORK.testMoney ? '/demo' : '/health' }); return res.end(); }
  let file = null, type = 'text/javascript; charset=utf-8';
  const m = /^\/widget\/([a-z0-9-]+\.mjs)$/.exec(urlPath);
  const icon = /^\/widget\/(wallet-(?:phantom|solflare)\.svg)$/.exec(urlPath); // the wallet icons on the phone pay screen (same files as the dashboard)
  if (m) file = path.join(WIDGET_DIR, m[1]);
  else if (icon) { file = path.join(HERE, 'dashboard', icon[1]); type = 'image/svg+xml'; }
  else if ((urlPath === '/demo' || urlPath === '/demo/') && !NETWORK.testMoney) return send(404, { error: 'not_found', message: 'The demo runs on the test network only.' });
  else if (urlPath === '/demo' || urlPath === '/demo/') { file = DEMO_FILE; type = 'text/html; charset=utf-8'; }
  if (!file || !fs.existsSync(file)) return send(404, { error: 'not_found' });
  res.writeHead(200, { 'Content-Type': type, 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-cache',
    'Cross-Origin-Resource-Policy': 'cross-origin', ...SECURITY_HEADERS,
    ...(type.startsWith('text/html') ? PAGE_HEADERS : {}) });
  res.end(fs.readFileSync(file));
}

// Once a day on Vercel (vercel.json "crons"), or by anyone: settle open payment links and tidy up.
// At most once every 10 minutes across all server copies (the time is kept in the data), so
// calling it over and over can't run up database, RPC or hosting usage.
export const SWEEP_EVERY_MS = 10 * 60e3, SWEEP_MAX_MS = 26_000;
async function sweep() {
  try { await tx(q => hit(q, 'sweep', 1, SWEEP_EVERY_MS, () => Object.assign(new Error('skip'), { skip: true }))); }
  catch (e) { if (e.skip) return { ok: true, skipped: true }; throw e; }
  // One step failing or hanging never costs the others: each gets at most `ms`, and all of them SWEEP_MAX_MS (Vercel stops
  // us at 30 seconds). What a step didn't get to, the next run does. Payments first, then the backup, so it holds them.
  const end = Date.now() + SWEEP_MAX_MS, failed = [];
  const step = async (name, ms, f) => {
    const left = Math.min(ms, end - Date.now()); let t;
    try {
      if (left <= 0) throw new Error('no time left');
      await Promise.race([f(left), new Promise((_, no) => { t = setTimeout(() => no(new Error('took too long')), left + 250); })]);
    } catch (e) { failed.push(name); console.log(`daily sweep: ${name} failed:`, e.message); } finally { clearTimeout(t); }
  };
  const sanctions = step('sanctions list', 12_000, () => refreshSanctionsList());
  await step('open payments', 6_000, ms => watchOnce(() => {}, ms));
  await step('payments on their way', 5_000, () => sweepPending());
  await step('late and second payments', 5_000, ms => lookBack({ waitMs: ms }));
  await step('backup', 10_000, () => dailyBackup());
  await step('old records', 5_000, () => prune()); await step('old reminders', 3_000, () => pruneReminders());
  await step('renewal reminders', 8_000, () => sendReminders(publicUrl())); // after the payments: a renewal that just landed isn't reminded about
  await step('cards', 8_000, () => cardSweep());
  await sanctions;
  return { ok: true, ...(failed.length ? { failed } : {}) };
}

let ready = null; // first-request setup: old data copied across (once), the secret, the demo app
const setup = () => (ready ??= importOldRedisData()
  .then(() => Promise.all([loadSecret(), ensureDemoApp(() => {}).then(migrateSupporters)]))
  .catch(e => { ready = null; throw e; }));
const NO_DB = { ok: false, error: 'no_database', message: 'Backd needs its database: in the Vercel project, open Storage and connect Neon (Postgres), then redeploy.' };

// One request handler for every host: a plain Node server (local, Railway) and Vercel's functions.
export async function handle(req, res, log = console.log) {
  let ownOnly = false; // the card screen's routes: same origin only, so no CORS header at all
  const send = (status, obj) => {
    // no-store: answers can carry unlock tokens and keys, which no cache should keep
    res.writeHead(status, { 'Content-Type': 'application/json', ...(ownOnly ? {} : { 'Access-Control-Allow-Origin': '*' }),
      'Access-Control-Allow-Headers': 'Content-Type', 'Cache-Control': 'no-store', ...SECURITY_HEADERS,
      ...(status === 429 ? { 'Retry-After': '600' } : {}) });
    res.end(JSON.stringify(obj));
  };
  let ipOfFail = null; // set on secret-key routes, so a wrong key counts against the caller
  let seen = null;     // caller and route, for the security log
  try {
    let urlPath = req.url.split('?')[0];
    const query = new URL(req.url, 'http://x').searchParams;
    // On Vercel every path is rewritten to /api/index?path=<original path>
    if (urlPath === '/api/index') { urlPath = query.get('path') || '/'; query.delete('path'); }
    // The hosted plug-in (MCP) has its own rules: no CORS, Origin check, keys only in headers.
    if (urlPath === '/mcp' || urlPath === '/mcp/') {
      if (!storageReady()) return send(503, NO_DB);
      await setup();
      return await handleMcp(req, res, { ip: callerIp(req), query });
    }
    if (urlPath === '/api/x402/support' || urlPath === '/x402/support') return await x402Route(req, res, query, send);
    // Coinbase's webhook for Pay by Card orders (src/cardwebhook.mjs): signed by Coinbase, read as raw bytes, no CORS.
    if (urlPath === WEBHOOK_PATH) {
      if (!cardStatus().on || !storageReady()) return send(404, { error: 'not_found' });
      return await handleWebhook(req, res, { ip: callerIp(req), note: noteWebhook });
    }
    // The developer dashboard: its own page and API, answering Backd's own page only (no CORS).
    if (urlPath.startsWith('/v1/dash/')) {
      if (storageReady()) await setup();
      return await handleDash(req, res, urlPath, callerIp(req), log);
    }
    if ((urlPath === '/dashboard' || urlPath.startsWith('/dashboard/')) && (req.method === 'GET' || req.method === 'HEAD')) return serveDashboard(urlPath, res);
    // The supporter page: every app an email backs, after an email code (src/supporter.mjs). Own page only, no CORS.
    if (urlPath.startsWith('/v1/me/')) return await handleMe(req, res, urlPath, callerIp(req), log);
    if ((urlPath === '/me' || urlPath.startsWith('/me/')) && (req.method === 'GET' || req.method === 'HEAD')) return servePortal(urlPath, res);
    // The support page: a plain link to one app's Support popup (src/supportpage.mjs).
    if (urlPath.startsWith('/support/') && (req.method === 'GET' || req.method === 'HEAD')) {
      if (!storageReady()) return send(503, NO_DB);
      if (await overLimit(`api:${callerIp(req)}`, API_PER_HOUR, 3600)) throw slowDown();
      await setup();
      const p = await supportPage(urlPath, query), page = p.type.startsWith('text/html');
      res.writeHead(p.status, { 'Content-Type': p.type, 'Cache-Control': page ? 'no-store' : 'no-cache', ...SECURITY_HEADERS, ...(page ? PAGE_HEADERS : {}) });
      return res.end(req.method === 'HEAD' ? undefined : p.body);
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && (urlPath.startsWith('/card/') || urlPath === '/wallet' || urlPath === APPLE_FILE_PATH) && serveCardPage(urlPath, res)) return;
    // The card screen's routes answer Backd's own page only: no CORS header, not even on a preflight.
    if (urlPath.startsWith('/v1/card/') && urlPath !== '/v1/card/available') ownOnly = true;
    if (req.method === 'OPTIONS') return send(204, {});
    // On Vercel there is no disk: without the database connected nothing can be saved.
    if (!storageReady()) return send(503, NO_DB);
    if (urlPath === '/api/cron' || urlPath === '/cron') { await setup(); return send(200, await sweep()); }
    if (newsletter && (urlPath === '/newsletter/signup' || urlPath === '/newsletter/confirm' || urlPath === '/newsletter/unsubscribe')) return await newsletterRoute(req, res, urlPath, query, send);
    if (urlPath.startsWith('/renew/')) return await renewRoute(req, res, urlPath, send);
    if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(urlPath, res, send);
    const name = `${req.method} ${urlPath}`, route = routes[name];
    if (!route) return send(404, { error: 'not_found' });
    const ip = callerIp(req);
    seen = { ip, name };
    if (OWNER_ROUTES.has(name)) ownOnly = true; // called by the owner's own tools, never by a browser page: no CORS
    if (name.startsWith('POST /v1/card/')) {
      ownOnly = name !== CARD_OPEN;
      if (name !== CARD_OPEN && !cardStatus().on) return send(404, { error: 'not_found' });
      if (name !== CARD_OPEN && !sameOrigin(req)) { await cardRefused(ip, name); return send(403, { error: 'wrong_origin', message: 'Only Backd\'s own card screen can call this' }); }
      if (await overLimit(`card:${ip}`, CARD_PER_HOUR, 3600)) throw slowDown();
    }
    if (KEY_ROUTES.has(name)) {
      if (await peekLimit(`badkey:${ip}`, BAD_KEYS_PER_HOUR, 3600)) throw slowDown();
    } else if (await overLimit(`api:${ip}`, API_PER_HOUR, 3600)
      || ((name === 'POST /v1/pay-tx' || name === 'POST /v1/pay-covered') && await overLimit(`paytx:${ip}`, PAY_TX_PER_HOUR, 3600))
      || (name.startsWith('POST /v1/pay-phone/') && await overLimit(`payphone:${ip}`, PAY_PHONE_PER_HOUR, 3600))) throw slowDown();
    ipOfFail = KEY_ROUTES.has(name) ? ip : null;
    // Only the owner's sealed status note may be bigger than 10 KB (it can hold the latest brief).
    const maxBody = name === 'POST /v1/owner/status' ? STATUS_MAX_CHARS + 2_000 : 10_000;
    let body;
    if (req.body !== undefined && typeof req.body === 'object') body = req.body ?? {};  // Vercel parsed it already
    else {
      let raw = typeof req.body === 'string' ? req.body : '';
      if (req.body === undefined) for await (const c of req) { raw += c; if (raw.length > maxBody) return send(413, { error: 'too_big' }); }
      try { body = raw ? JSON.parse(raw) : {}; } catch { return send(400, { error: 'bad_json' }); }
    }
    if (JSON.stringify(body).length > maxBody) return send(413, { error: 'too_big' });
    if (name === 'POST /v1/app-info' && appInfoKey(body.appId)) { // a page view: answer from the short cache, database left asleep
      const cached = await kvGet(appInfoKey(body.appId)).catch(() => null);
      if (cached) return send(200, cached);
    }
    await setup();
    send(200, await route(body, req));
  } catch (e) {
    if (e instanceof AccessError) {
      if (e.code === 'bad_api_key' && ipOfFail) await overLimit(`badkey:${ipOfFail}`, Infinity, 3600).catch(() => {});
      if (e.code === 'bad_api_key' || e.status === 429) await securityEvent(e.status === 429 ? 'rate_limited' : 'bad_api_key', seen?.ip ?? callerIp(req), seen?.name ?? req.url.split('?')[0]);
      return send(e.status, { error: e.code, message: e.message });
    }
    // The Support popup shows this. Someone may just have paid, so it never says "try again" on its own.
    log('server error:', e.message); send(500, { error: 'server_error', message: 'Backd has a problem right now. If you already paid, don\'t pay again: your payment will be found. Otherwise try again in a minute.' });
  }
}

// The newsletter's two pages: a plain HTML form posts back here (no script needed), and mail apps POST
// the unsubscribe link for one-click unsubscribe (RFC 8058). Same per-IP limit as the API.
async function newsletterRoute(req, res, urlPath, query, send) {
  const body = await formBody(req, send);
  if (!body) return;
  const html = await newsletter.newsletterPage(urlPath, req.method === 'POST' ? 'POST' : 'GET', query, body, publicUrl(), callerIp(req));
  sendPage(req, res, 200, html);
}
// The pages behind a renewal reminder's links (src/renewal.mjs). The Stop page works the same way: a form, or one click in a mail app.
async function renewRoute(req, res, urlPath, send) {
  const body = await formBody(req, send);
  if (!body) return;
  if (req.method === 'POST' && !/\/stop\/?$/.test(urlPath)) return send(405, { error: 'method_not_allowed' });
  const p = await renewPage(urlPath, req.method === 'POST' ? 'POST' : 'GET', body);
  sendPage(req, res, p.status, p.body);
}
const sendPage = (req, res, status, html) => {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY_HEADERS, ...PAGE_HEADERS });
  res.end(req.method === 'HEAD' ? undefined : html);
};
// A small page's request: GET, or a plain HTML form posted back. Counts it against the caller's limit; null = already answered.
async function formBody(req, send) {
  const no = (...a) => { send(...a); return null; };
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'POST') return no(405, { error: 'method_not_allowed' });
  if (await overLimit(`api:${callerIp(req)}`, API_PER_HOUR, 3600)) throw slowDown();
  let body = {};
  if (req.method === 'POST') {
    if (req.body !== undefined && req.body !== null && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) body = req.body; // Vercel parsed it
    else {
      let raw = typeof req.body === 'string' ? req.body : Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
      if (req.body === undefined) for await (const c of req) { raw += c; if (raw.length > 2_000) return no(413, { error: 'too_big' }); }
      body = Object.fromEntries(new URLSearchParams(raw));
    }
  }
  await setup();
  return body;
}

// What a fee-free Support-button payment is for, as the facilitator sees it: the app and amount, no email.
export const supportResource = req => `${publicUrl()}/api/x402/support?app=${encodeURIComponent(String(req.app ?? ''))}&amount=${encodeURIComponent(String(req.amountAsked ?? ''))}`;
export const publicUrl = () => (process.env.BACKD_PUBLIC_URL || SITE_URL).replace(/\/$/, '');
// The agent payment door (x402). Agents are not browsers, but browser-based agents may call it too:
// it is open to any origin, like the widget routes, because nothing happens without a signed payment.
async function x402Route(req, res, query, send) {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST',
      'Access-Control-Allow-Headers': 'Content-Type, PAYMENT-SIGNATURE', 'Access-Control-Max-Age': '600', ...SECURITY_HEADERS });
    return res.end();
  }
  if (req.method !== 'GET' && req.method !== 'POST') return send(405, { error: 'method_not_allowed', message: 'Use GET or POST' });
  if (!storageReady()) return send(503, NO_DB);
  const ip = callerIp(req);
  if (await overX402Limit(ip)) throw slowDown();
  let ask = { app: query.get('app'), email: query.get('email'), amount: query.get('amount'), transaction: query.get('transaction') };
  if (req.method === 'POST') {
    let body;
    if (req.body !== undefined && req.body !== null && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) body = req.body;
    else {
      let raw = typeof req.body === 'string' ? req.body : Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
      if (req.body === undefined) for await (const c of req) { raw += c; if (raw.length > 10_000) return send(413, { error: 'too_big' }); }
      try { body = raw ? JSON.parse(raw) : {}; } catch { return send(400, { error: 'bad_json' }); }
    }
    if (JSON.stringify(body ?? {}).length > 10_000) return send(413, { error: 'too_big' });
    if (body && typeof body === 'object') ask = { app: body.app ?? ask.app, email: body.email ?? ask.email, amount: body.amount ?? ask.amount, transaction: body.transaction ?? ask.transaction };
  }
  await setup();
  // Just the app id: the app's public door, explained (a predictable address agents can look up).
  if (req.method === 'GET' && (ask.email == null || ask.email === '') && (ask.amount == null || ask.amount === '')
    && !req.headers['payment-signature']) return send(200, await appDoor(ask.app, publicUrl()));
  const header = req.headers['payment-signature'];
  const payment = Array.isArray(header) ? header[0] : header;
  // The address the agent is paying for. The email stays out of it: it is shown to the facilitator.
  const resourceUrl = `${publicUrl()}/api/x402/support?app=${encodeURIComponent(String(ask.app ?? ''))}&amount=${encodeURIComponent(String(ask.amount ?? ''))}`;
  const out = await agentSupport(ask, payment ?? null, { resourceUrl, ip });
  res.writeHead(out.status, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*',
    'Access-Control-Expose-Headers': 'PAYMENT-REQUIRED, PAYMENT-RESPONSE', 'Cache-Control': 'no-store', ...SECURITY_HEADERS, ...out.headers });
  // The price as x402 defines it is in the header; the body says it too, plus what to do without an x402 wallet.
  res.end(JSON.stringify(out.status === 402 && !payment ? { ...out.body, noWallet: { approveUrl: supportPageUrl(publicUrl(), String(ask.app).trim(), linkAmount(ask.amount)),
    note: 'Can\'t pay this yourself? Give your person this link. They check the app and amount and approve in their own wallet.' } } : out.body));
}

export function startServer({ port = 8787, watchEveryMs = 5000, log = console.log } = {}) {
  const server = http.createServer((req, res) => handle(req, res, log));
  let busy = false;
  const timer = watchEveryMs ? setInterval(async () => {
    if (busy) return; busy = true;
    try { await watchOnce(() => {}); } catch (e) { log('watcher:', e.message); } finally { busy = false; }
  }, watchEveryMs) : null;
  return new Promise(r => server.listen(port, () => r({ server, port: server.address().port,
    close: () => { timer && clearInterval(timer); return new Promise(rr => server.close(rr)); } })));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await ensureDemoApp();
  const s = await startServer({ port: Number(process.env.PORT || 8787) });
  console.log(`Backd API on http://localhost:${s.port} (${NETWORK.id}), public address ${publicUrl()}`);
  // Stop cleanly on Ctrl+C or a host's restart: close the database, so a PGlite folder is left tidy.
  for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, async () => {
    setTimeout(() => process.exit(0), 5000).unref();
    await s.close().catch(() => {}); await _closeDb().catch(() => {}); process.exit(0);
  });
}

// Some hosts (Vercel's Node preset) load this file directly and call its default export.
export default handle;
