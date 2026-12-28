// Pay by Card: Coinbase's webhook, the server-side "paid" signal (src/card.mjs, "one paid order per supporter").
//
// Coinbase posts an event to POST /webhooks/coinbase when one of Backd's Onramp orders changes. Backd only notes
// it, for its own orders: PROCESSING ("after user has authenticated and committed payment"), COMPLETED, FAILED.
// A note can only hold back that supporter's next card order for a while (so nobody is asked to pay twice); it
// never unlocks anything, sends anything or touches money. Supporter access still comes only from the payment
// itself landing in the developer's wallet, as for every Backd payment.
//
// Every event must carry Coinbase's signature (docs.cdp.coinbase.com/webhooks/verify-signatures):
//   X-Webhook-Signature: t=<unix seconds>,v0=<hex>,h=<header names, space separated>,v1=<hex>
//   v1 = HMAC-SHA256(secret, `${t}.${h}.${values of those headers joined with "."}.${raw body}`)
//   v0 = HMAC-SHA256(secret, `${t}.${raw body}`)
// Either one matching (timing-safe), and t within 5 minutes, or the event is refused (401) and logged.
// The raw bytes are read from the request stream, never re-made from parsed JSON (that would change them).
//
// The secret: BACKD_CDP_WEBHOOK_SECRET if set in Vercel, else the one Coinbase handed back when Backd's daily
// sweep made the subscription itself (ensureWebhook, kept like Backd's other generated secrets). No secret: the
// route answers 404 and nothing changes (the card screen's own signal and Coinbase's order status still work).
import crypto from 'crypto';
import { now, overLimit, securityEvent, keptValue, keepValue, lockOnce } from './store.mjs';

export const WEBHOOK_PATH = '/webhooks/coinbase';
export const WEBHOOK_MAX_AGE_S = 300;    // Coinbase's default window; older events are refused (replay)
export const WEBHOOK_MAX_BYTES = 64_000;
export const WEBHOOK_PER_HOUR = 2000;   // per caller IP, before the signature is even checked
export const ONRAMP_EVENTS = ['onramp.transaction.created', 'onramp.transaction.updated', 'onramp.transaction.success', 'onramp.transaction.failed'];
const KEPT = 'cdp-webhook';             // where the subscription Backd made itself is kept: {id, secret}

const hex = s => /^[0-9a-f]{64}$/i.test(String(s ?? ''));
const sameHex = (a, b) => hex(a) && hex(b) && crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
// True only for a genuine, fresh Coinbase event. headers: the request's headers (lower-case names, as Node gives them).
export function verifySignature(raw, header, headers, secret, nowSec = now() / 1e3, maxAge = WEBHOOK_MAX_AGE_S) {
  if (!secret || typeof header !== 'string' || header.length > 2000) return false;
  const f = {};
  for (const part of header.split(',')) { const i = part.indexOf('='); if (i > 0) f[part.slice(0, i).trim()] = part.slice(i + 1).trim(); }
  const t = Number(f.t);
  if (!Number.isInteger(t) || Math.abs(nowSec - t) > maxAge) return false;
  const mac = s => crypto.createHmac('sha256', secret).update(s, 'utf8').digest('hex');
  const body = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw ?? '');
  if (f.v1 && f.h) {
    const names = f.h.split(' ').filter(Boolean);
    const values = names.map(n => { const v = headers?.[n.toLowerCase()]; return Array.isArray(v) ? v.join(',') : String(v ?? ''); }).join('.');
    if (sameHex(mac(`${f.t}.${f.h}.${values}.${body}`), f.v1)) return true;
  }
  return !!f.v0 && sameHex(mac(`${f.t}.${body}`), f.v0);
}

// What an event says about one of Backd's orders: {orderId, status, wallet} or null (anything else is ignored).
export function readEvent(ev) {
  const type = String(ev?.eventType ?? '');
  if (!ONRAMP_EVENTS.includes(type)) return null;
  const orderId = String(ev?.orderId ?? '');
  if (!/^[A-Za-z0-9-]{8,80}$/.test(orderId)) return null; // headless orders only (guest-checkout events have no orderId)
  const st = String(ev?.status ?? '');
  const status = type === 'onramp.transaction.failed' || st.endsWith('_FAILED') ? 'FAILED'
    : type === 'onramp.transaction.success' || st.endsWith('_COMPLETED') ? 'COMPLETED'
    : st.endsWith('_PROCESSING') ? 'PROCESSING' : null; // created / pending: not paid
  return status ? { orderId, status, wallet: ev?.destinationAddress ? String(ev.destinationAddress) : null } : null;
}

export async function webhookSecret() {
  const env = String(process.env.BACKD_CDP_WEBHOOK_SECRET || '').trim();
  if (env) return env;
  return (await keptValue(KEPT))?.secret || null;
}

async function rawBody(req) {
  // Read the stream itself. Vercel's helpers put the body back on the stream after reading it (@vercel/node
  // addHelpers -> readBody -> restoreBody), so the exact bytes are there as long as req.body isn't used first.
  const chunks = []; let n = 0;
  for await (const c of req) { n += c.length; if (n > WEBHOOK_MAX_BYTES) return null; chunks.push(Buffer.from(c)); }
  return Buffer.concat(chunks);
}

// deps: { ip, note(orderId, status, wallet) -> handled? } (card.mjs noteWebhook). Answers quickly, as Coinbase asks.
export async function handleWebhook(req, res, { ip, note }) {
  const reply = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); res.end(req.method === 'HEAD' ? undefined : JSON.stringify(obj)); };
  // Coinbase checks the address answers HEAD with 200 before it makes a subscription.
  if (req.method === 'HEAD') return reply(200, {});
  if (req.method !== 'POST') return reply(405, { error: 'method_not_allowed' });
  if (await overLimit(`cbhook:${ip}`, WEBHOOK_PER_HOUR, 3600)) return reply(429, { error: 'slow_down' });
  let secret; try { secret = await webhookSecret(); } catch { return reply(503, { error: 'try_again' }); } // Redis down: Coinbase sends it again
  if (!secret) return reply(404, { error: 'not_found' });
  const raw = await rawBody(req);
  if (!raw) return reply(413, { error: 'too_big' });
  const sig = req.headers['x-webhook-signature'];
  if (!verifySignature(raw, Array.isArray(sig) ? sig[0] : sig, req.headers, secret)) {
    await securityEvent('card_webhook_refused', ip, raw.length ? 'bad signature' : 'empty body').catch(() => {});
    return reply(401, { error: 'bad_signature' });
  }
  let ev; try { ev = JSON.parse(raw.toString('utf8')); } catch { return reply(400, { error: 'bad_json' }); }
  const e = readEvent(ev);
  if (e) await note(e.orderId, e.status, e.wallet);
  return reply(200, { ok: true });
}

// Makes Backd's subscription once (daily sweep), if none is set up and the card switch is on. Coinbase hands the
// secret back only this once, so it is kept at once. Free (no plan or approval is named in Coinbase's docs, not
// checked from here); Coinbase's answer is logged without the secret. deps: { coinbase(method, path, body), url }
export async function ensureWebhook({ coinbase, url, log = console.log }) {
  if (String(process.env.BACKD_CDP_WEBHOOK_SECRET || '').trim()) return { ok: true, from: 'env' };
  if ((await keptValue(KEPT).catch(() => null))?.secret) return { ok: true, from: 'kept' };
  if (!/^https:\/\/[^/]+\.[^/]+/.test(String(url)) || /localhost|127\.0\.0\.1/.test(url)) return { ok: false, why: 'no public https address' };
  if (!(await lockOnce('card:webhook-setup', 3600))) return { ok: false, why: 'already trying' };
  const body = { description: 'Backd Pay by Card order updates', eventTypes: ONRAMP_EVENTS, target: { url: url + WEBHOOK_PATH, method: 'POST' }, labels: {}, isEnabled: true };
  let r;
  try { r = await coinbase('POST', '/platform/v2/data/webhooks/subscriptions', body); }
  catch (e) { log(`card: Coinbase webhook setup did not answer (${e.name})`); return { ok: false, why: 'Coinbase did not answer' }; }
  const secret = r?.body?.secret ?? r?.body?.metadata?.secret;
  if (r.status < 200 || r.status >= 300 || typeof secret !== 'string' || !secret) {
    log(`card: Coinbase webhook setup refused: ${String(r?.body?.errorType ?? r?.status).slice(0, 60)}`);
    return { ok: false, why: `Coinbase refused (${String(r?.body?.errorType ?? r?.status).slice(0, 60)})` };
  }
  await keepValue(KEPT, { id: String(r.body.subscriptionId ?? ''), secret, at: now() });
  log('card: Coinbase webhook subscription made');
  return { ok: true, from: 'made' };
}
export const webhookState = async () => String(process.env.BACKD_CDP_WEBHOOK_SECRET || '').trim() ? 'on (secret in Vercel)'
  : (await keptValue(KEPT).catch(() => null))?.secret ? 'on (subscription made by Backd)' : 'not set up yet';
