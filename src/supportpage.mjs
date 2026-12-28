// The support page: GET /support/<appId>?amount=5. One page per app with the app's own Support popup on it, so
// there is a plain link to it. Made for AI assistants whose person has no wallet the assistant can pay with (most of
// them): the assistant hands over the link, the person checks the app and amount and approves in their own wallet.
// An assistant with an x402 wallet still pays by itself (src/x402.mjs); nothing about that door changes.
//
// The page starts nothing by itself: opening it moves no money, and the link carries only the app and an amount.
// An email never goes in the link (addresses end up in histories and logs): the person types it on the page.
// Anyone can register an app under any name, so the page shows which wallet is paid and says Backd doesn't vouch
// for the app. App names can't hold links or markup (developers.mjs), and everything is escaped here anyway.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { developerByAppId, minOf } from './access.mjs';
import { NETWORK } from './solana.mjs';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'portal');
const FILES = { 'support.css': 'text/css; charset=utf-8', 'support.mjs': 'text/javascript; charset=utf-8' };
const APP_RE = /^app_[a-z0-9_]{1,40}$/;
export const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const shortWallet = w => `${w.slice(0, 4)}…${w.slice(-4)}`;

// The link an assistant hands to its person. Never holds an email.
export const supportPageUrl = (base, appId, amount = null) =>
  `${base}/support/${encodeURIComponent(appId)}${amount ? `?amount=${encodeURIComponent(amount)}` : ''}`;

// "5", "12.50" -> itself when the popup could take it; anything else is ignored (the page then shows its usual amounts).
export function linkAmount(raw, min = 0) {
  const s = String(raw ?? '').trim();
  return /^\d{1,5}(\.\d{1,2})?$/.test(s) && Number(s) > 0 && Number(s) >= min && Number(s) <= 10000 ? String(Number(s)) : null;
}

// Backd's small public pages (this one and the renewal pages, src/renewal.mjs) share one frame. main is trusted HTML.
export const portalPage = (title, main) => fs.readFileSync(path.join(DIR, 'support.html'), 'utf8')
  .replace('{{title}}', () => esc(title)).replace('{{main}}', () => main);

// Returns { status, type, body } for a GET under /support/.
export async function supportPage(urlPath, query) {
  const name = decodeURIComponentSafe(urlPath.slice('/support/'.length)).replace(/\/$/, '');
  if (Object.hasOwn(FILES, name)) return { status: 200, type: FILES[name], body: fs.readFileSync(path.join(DIR, name)) };
  const type = 'text/html; charset=utf-8';
  const dev = APP_RE.test(name) ? await developerByAppId(name) : null;
  if (!dev) return { status: 404, type, body: portalPage('App not found · Backd', `<div class="none"><h1>We can't find that app</h1>
    <p>This link doesn't match an app that uses Backd. Nothing was paid. Open the app itself and use its Support button.</p></div>`) };
  const app = esc(dev.name), amount = linkAmount(query.get('amount'), minOf(dev));
  return { status: 200, type, body: portalPage(`Support ${dev.name} · Backd`, `<h1 class="sr">Support ${app}</h1>
    ${NETWORK.testMoney ? '<p class="test">Test money only. Nothing here has real value.</p>' : ''}
    <backd-support page theme="dark" app-id="${esc(dev.appId)}" app-name="${app}"${amount ? ` amount="${esc(amount)}"` : ''}></backd-support>
    <ul class="facts" id="facts" data-before>
      ${amount ? `<li>The $${esc(amount)} came from your link. Change it if that isn't what you said.</li>` : ''}
      <li>Your USDC goes straight to the wallet <b title="${esc(dev.wallet)}">${esc(shortWallet(dev.wallet))}</b>. Payments are final.</li>
      <li>Backd doesn't check who runs an app. Only support ${app} if you know it.</li>
    </ul>
    <div class="next" id="next" data-after hidden><h2>Now open ${app}</h2>
      <p>Choose “Already a supporter?” there and enter <b id="who"></b>. You'll get a code that turns on Supporter access.</p></div>`) };
}
function decodeURIComponentSafe(s) { try { return decodeURIComponent(s); } catch { return ''; } }
