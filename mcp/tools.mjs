// The logic behind the Backd MCP tools: a tiny API client and the code snippets an agent pastes in.
// Nothing here ever asks for, stores or sends a private key. A wallet is a PUBLIC address only.

import { SITE_URL } from '../site.config.mjs';

// Default: this copy's own address (site.config.mjs). Override with BACKD_API_URL.
export const API = () => (process.env.BACKD_API_URL || SITE_URL).replace(/\/$/, '');

export class BackdError extends Error {}

export async function call(path, body = {}, apiKey) {
  let r;
  try {
    r = await fetch(API() + path, { method: 'POST', body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) } });
  } catch (e) {
    throw new BackdError(`Could not reach the Backd API at ${API()} (${e.cause?.code || e.message}). Is it running? Set BACKD_API_URL in the plug-in's settings.`);
  }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new BackdError(data.message || data.error || `Backd API error ${r.status}`);
  return data;
}

export const keyOrEnv = k => {
  const key = k || process.env.BACKD_API_KEY;
  if (!key) throw new BackdError('No API key. Pass api_key, or put BACKD_API_KEY in the app\'s server environment (.env) and in this plug-in\'s env settings.');
  return key;
};

// ---------- widget snippet ----------
export function widgetCode({ app_id, framework = 'html', theme, presets, position, app_name, glow_color }) {
  if (!/^app_[a-f0-9]{16}$/.test(app_id ?? '')) throw new BackdError('app_id should look like app_ followed by 16 characters. Get one with backd_register_app.');
  const src = `${API()}/widget/backd-widget.mjs`;
  const list = v => (Array.isArray(v) ? v.join(',') : v);
  const a = Object.fromEntries(Object.entries({ 'app-id': app_id, 'app-name': app_name, theme, presets: list(presets), position,
    'glow-color': list(glow_color) }).filter(([, v]) => v != null && v !== '').map(([k, v]) => [k, String(v)]));
  const htmlAttrs = Object.entries(a).map(([k, v]) => `${k}="${v.replace(/"/g, '&quot;')}"`).join(' ');
  const refresh = `async function refreshSupporterAccess(token) {
  if (!token) return false;
  const r = await fetch('/api/backd-access', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ unlockToken: token }) });
  const { active } = await r.json().catch(() => ({}));
  document.documentElement.toggleAttribute('data-backd-supporter', !!active); // show supporter features from this
  return !!active;
}`;
  const indent = (t, n) => t.split('\n').map(l => ' '.repeat(n) + l).join('\n');

  if (framework === 'nextjs') return {
    files: [
      { file: 'app/backd.tsx (new file)', code: `'use client';
import Script from 'next/script';
import { createElement, useEffect } from 'react';

// Backd: floating Support button + Supporter access check.
export default function Backd() {
  useEffect(() => {
${indent(refresh.replace('(token)', '(token?: string | null)'), 4)}
    // Fires right after a supporter pays, or after they confirm their email on another device.
    const onUnlock = (e: Event) => refreshSupporterAccess((e as CustomEvent).detail.unlockToken);
    document.addEventListener('backd:unlocked', onUnlock);
    customElements.whenDefined('backd-support')
      .then(() => refreshSupporterAccess((document.querySelector('backd-support') as any)?.unlockToken));
    return () => document.removeEventListener('backd:unlocked', onUnlock);
  }, []);
  return (<>
    <Script type="module" src="${src}" strategy="afterInteractive" />
    {createElement('backd-support', ${JSON.stringify(a)})}
  </>);
}` },
      { file: 'app/layout.tsx (edit)', code: `import Backd from './backd';\n// inside <body>, after {children}:\n<Backd />` },
    ],
    gate: gateText,
  };

  return {
    files: [{ file: 'index.html (or your main HTML template), just before </body>', code:
`<!-- Backd: name-your-price Supporter access -->
<script type="module" src="${src}"></script>
<backd-support ${htmlAttrs}></backd-support>
<script type="module">
// Ask YOUR server whether this visitor is an active supporter (it checks with Backd using your secret key).
${refresh}
// Fires right after a supporter pays, or after they confirm their email on another device.
document.addEventListener('backd:unlocked', e => refreshSupporterAccess(e.detail.unlockToken));
customElements.whenDefined('backd-support')
  .then(() => refreshSupporterAccess(document.querySelector('backd-support').unlockToken));
</script>` }],
    gate: gateText,
  };
}

const gateText = `To lock a feature for supporters: put <backd-unlock>Unlock …</backd-unlock> where the feature is (it opens the Support popup; returning supporters tap "Already a supporter?" there), and only turn the feature on when your server says active (the html element gets the data-backd-supporter attribute). Always re-check on the server before serving anything that matters: the browser can be edited. Server code: backd_get_server_code.`;

// ---------- server check ----------
export function serverCode({ framework = 'node' }) {
  const intro = 'Keep BACKD_API_KEY on the server only (.env, never in browser code or git).';
  const api = API();
  if (framework === 'nextjs') return { intro, files: [{ file: 'app/api/backd-access/route.ts (new file)', code:
`// Is the person holding this unlock token an active Backd supporter? (paid in the last 30 days)
export async function POST(req: Request) {
  const { unlockToken } = await req.json().catch(() => ({}));
  if (!unlockToken) return Response.json({ active: false });
  const r = await fetch('${api}/v1/access', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: \`Bearer \${process.env.BACKD_API_KEY}\` },
    body: JSON.stringify({ unlockToken }),
  });
  const data = await r.json().catch(() => ({}));
  return Response.json({ active: r.ok && data.active === true, activeUntil: data.activeUntil ?? null });
}` }, { file: '.env.local', code: 'BACKD_API_KEY=sk_test_...' }] };

  if (framework === 'python') return { intro, files: [{ file: 'backd_access.py (new file), plus a POST /api/backd-access route that calls it', code:
`import os, requests

def is_active_supporter(unlock_token: str) -> bool:
    """True if the person holding this Backd unlock token paid in the last 30 days."""
    if not unlock_token:
        return False
    r = requests.post("${api}/v1/access",
                      headers={"Authorization": f"Bearer {os.environ['BACKD_API_KEY']}"},
                      json={"unlockToken": unlock_token}, timeout=10)
    return r.ok and r.json().get("active") is True

# Flask example:
# @app.post("/api/backd-access")
# def backd_access():
#     return {"active": is_active_supporter((request.get_json(silent=True) or {}).get("unlockToken"))}` },
    { file: '.env', code: 'BACKD_API_KEY=sk_test_...' }] };

  return { intro, files: [{ file: 'backd-access.mjs (new file) on your Node server', code:
`// Is the person holding this unlock token an active Backd supporter? (paid in the last 30 days)
export async function isActiveSupporter(unlockToken) {
  if (!unlockToken) return false;
  const r = await fetch('${api}/v1/access', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: \`Bearer \${process.env.BACKD_API_KEY}\` },
    body: JSON.stringify({ unlockToken }),
  });
  const data = await r.json().catch(() => ({}));
  return r.ok && data.active === true;
}

// Express example (needs app.use(express.json())):
// app.post('/api/backd-access', async (req, res) => res.json({ active: await isActiveSupporter(req.body?.unlockToken) }));
// Protect a real route the same way: read the token (header or body), refuse with 402/403 when not active.` },
    { file: '.env', code: 'BACKD_API_KEY=sk_test_...' }] };
}

// ---------- verify ----------
export async function verifySetup({ app_id, api_key, page_url }) {
  const checks = [];
  const add = (ok, what, fix) => checks.push({ ok, what, ...(ok ? {} : fix ? { fix } : {}) });
  try { await call('/v1/app-info', { appId: app_id }); add(true, `Backd API reachable at ${API()} and app id ${app_id} exists`); }
  catch (e) { add(false, `App id ${app_id} on ${API()}`, e.message); return checks; }
  let key = null; try { key = keyOrEnv(api_key); } catch {}
  if (key) {
    try {
      const a = await call('/v1/app-check', { appId: app_id }, key);
      add(true, `API key works for "${a.name}" (wallet ${a.wallet}, ${a.activeSupporters} active supporters)`);
      add(a.usdcAccountReady !== null, a.usdcAccountReady ? 'Wallet already has a USDC account' : a.note || 'Wallet checked',
        'Solana devnet was not reachable; try again in a minute');
    } catch (e) { add(false, 'API key matches this app id', e.message); }
  } else add(false, 'API key', 'No API key given, so the server side could not be checked. Pass api_key or set BACKD_API_KEY.');
  if (page_url) {
    try {
      const html = await (await fetch(page_url)).text();
      add(html.includes('backd-widget.mjs'), 'Page loads the widget script', 'Add the <script type="module" src=".../widget/backd-widget.mjs"> tag (backd_get_widget_code)');
      add(html.includes(`app-id="${app_id}"`) || html.includes(`'app-id': "${app_id}"`) || html.includes(app_id),
        'Page has <backd-support> with this app id', 'Add <backd-support app-id="..."> (backd_get_widget_code)');
      add(!/sk_test_[a-f0-9]{8,}|sk_live_/.test(html), 'No secret API key in the page', 'Remove the sk_... key from browser code and rotate it');
    } catch (e) { add(false, `Fetch ${page_url}`, `Could not load the page (${e.cause?.code || e.message}). Is the dev server running?`); }
  }
  if (page_url) {
    try {
      const r = await fetch(new URL('/api/backd-access', page_url), { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ unlockToken: 'not-a-real-token' }) });
      const d = await r.json().catch(() => ({}));
      add(r.ok && d.active === false, 'Server route /api/backd-access answers, and says no to a fake token',
        'Add the server route from backd_get_server_code (and BACKD_API_KEY in the server env)');
    } catch (e) { add(false, 'Server route /api/backd-access', `Not reachable (${e.cause?.code || e.message}). Add it with backd_get_server_code`); }
  }
  return checks;
}
