// The hosted Backd plug-in (MCP server) at https://<backd>/mcp. AI coding tools connect with just
// this address: nothing to install, no code made public.
//
// Built to the MCP spec (2026-07-28, with the 2025 revisions still served) and its security best
// practices, using the official SDK (@modelcontextprotocol/server, stateless per-request serving,
// which fits serverless hosting):
//  - Streamable HTTP, POST only, JSON answers. No sessions, no long-lived streams.
//  - Origin check: a request from a web page on another site is refused (403), and there are no
//    CORS headers, so other sites' pages can't read answers either.
//  - Who is calling: no key is needed to set up a NEW app (it only takes a public wallet address).
//    Tools about an EXISTING app need that app's secret key in a header (Authorization: Bearer
//    sk_... or X-API-Key: sk_...). The key picks the app, so nobody can reach another developer's
//    supporters. A key is never taken from the web address, never as a tool argument, never logged,
//    and never sent anywhere else (no token passthrough). A wrong key gets 401.
//  - Minimal power: no tool can move money, see private keys, or read another app's data. The
//    hosted plug-in never opens a web address an AI gives it (no SSRF): page checks run on the
//    developer's own machine.
//  - Limits: requests per hour per app key (keyed calls) or per address (open calls), with a larger
//    shared budget for Anthropic's outbound addresses, which every Claude web/API user shares
//    (callers.mjs); small bodies; plus the sign-up limits (per address and per wallet).
//  - The tool list never changes while connected, so listChanged is off and clients may cache the
//    lists for an hour (2026-07-28 ttlMs). Fewer needless requests reach the host.
//  - Usage log: one row per tool call (tool, outcome, time taken, public app id), never an argument,
//    email, key, wallet or address (logToolCalls below, table tool_calls, kept 30 days).
//  - Fixed tool descriptions (nothing user-written in the tool list), and app names can't hold
//    links or markup, so tool results can't smuggle instructions to the agent.
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { widgetCode, serverCode, BackdError } from '../mcp/tools.mjs';
import { register, appCheck, supporterLookup, appSettings } from './developers.mjs';
import { developerByApiKey, developerByAppId, AccessError, minOf } from './access.mjs';
import { overLimit, peekLimit, securityEvent, toolCall } from './store.mjs';
import { NETWORK } from './solana.mjs';
import { agentSupport, overX402Limit } from './x402.mjs';
import { supportPageUrl, linkAmount } from './supportpage.mjs';
import { SITE_URL, KNOWN_HOSTS } from '../site.config.mjs';
import { fitCheckPlaybook } from '../mcp/fit-check.mjs';
import { budgetFor } from './callers.mjs';

export const MCP_REQUESTS_PER_HOUR = 240; // per caller address (open calls) or per app key; a whole setup takes about 15
export const MCP_SHARED_PER_HOUR = 6000; // per Anthropic outbound address (shared by every Claude web/API user)
export const MCP_BAD_KEYS_PER_HOUR = 30; // wrong keys per caller address, before it is stopped
const LIST_CACHE = { ttlMs: 3600e3, cacheScope: 'public' }; // the lists are the same for everyone and never change at runtime
export const MCP_MAX_BODY = 64 * 1024;
const KEY_RE = /^sk_(test|live)_[a-f0-9]{48}$/;

// Origins whose browser pages may call /mcp. Normal AI tools aren't browsers and send no Origin.
const allowedOrigins = () => [process.env.BACKD_PUBLIC_URL || SITE_URL, ...KNOWN_HOSTS.map(h => `https://${h}`),
  ...(process.env.BACKD_MCP_ALLOWED_ORIGINS || '').split(',')].map(s => s.trim().replace(/\/$/, '')).filter(Boolean);

const INSTRUCTIONS = `Backd adds a floating "Support" button to a web app. Supporters name their price in USDC on Solana; the money goes straight from their wallet to the developer's wallet (Backd never holds funds or keys). Anyone who paid in the last 30 days has Supporter access, which the app can use to unlock features.
Setup order: 0) backd_fit_check: follow it to read the app locally (change nothing) and show the developer a short look: fit, where the Support button goes, what to unlock, setup size. Ask for their wallet address in the same message. 1) backd_register_app with the developer's PUBLIC Solana wallet address (ask them for it; never ask for a seed phrase or private key) -> app id + secret API key. Write the API key only into the server's .env as BACKD_API_KEY (git-ignored), never into browser code, git, or a web address. 2) backd_get_widget_code and paste it into the app. 3) backd_get_server_code and add the /api/backd-access route. 4) backd_verify_setup, then run the local checks it returns.
backd_check_supporter and backd_set_minimum act on an existing app: they need the app's API key in this connection's settings (header "Authorization: Bearer sk_..." or "X-API-Key: sk_..."), never in a tool argument.
Supporting an app as a person's agent: backd_support_app pays a Backd-enabled app in USDC through x402 (the agent's own wallet pays the developer directly). Only do it when the person asked, confirm the app and amount with them first, and remember payments are final. No wallet of your own? The tool's answer has a link for the person: they approve the payment in their own wallet.
Wording for anything user-facing: say "Support", "Supporter access", "name your price". Never "donation" or "tip". Currently ${NETWORK.name} only.`;

const text = obj => ({ content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) }] });
const fail = msg => ({ isError: true, content: [{ type: 'text', text: msg }] });
const safe = fn => async args => {
  try { return text(await fn(args)); }
  catch (e) {
    if (e instanceof BackdError || e instanceof AccessError) return fail(e.message);
    console.log('mcp tool error:', e.message);
    return fail('Something went wrong on Backd\'s side. Try again in a minute.');
  }
};
const needKey = dev => {
  if (!dev) throw new BackdError('This needs the app\'s secret API key in the connection settings: add the header "Authorization: Bearer sk_..." (or "X-API-Key: sk_...") to the Backd connector, then reconnect. Never paste the key into the chat.');
  return dev;
};

// One fresh server per request (stateless). `dev` is the app the request's key belongs to, or null.
export function buildServer({ dev = null, ip = 'unknown' } = {}) {
  const server = new McpServer({ name: 'backd', title: 'Backd', version: '0.3.0', websiteUrl: process.env.BACKD_PUBLIC_URL || SITE_URL },
    { instructions: INSTRUCTIONS,
      capabilities: { tools: { listChanged: false }, prompts: { listChanged: false } },
      cacheHints: { 'tools/list': LIST_CACHE, 'prompts/list': LIST_CACHE, 'server/discover': LIST_CACHE } });

  // Fit check: a fixed playbook (no arguments, nothing echoed back) that the developer's own agent
  // follows locally. Offered as a tool (every MCP client has tools) and as a prompt (clients that show
  // prompts as slash commands, e.g. Claude Code /mcp__backd__fit_check, VS Code /mcp.backd.fit_check).
  const playbook = () => fitCheckPlaybook(process.env.BACKD_PUBLIC_URL || SITE_URL);
  server.registerTool('backd_fit_check', {
    title: 'Check how Backd would fit this app',
    description: 'Before setup. Returns a short playbook written by Backd: what to look for in the developer\'s app (fit, sign-in, where the Support button goes, which features could be unlocked for supporters, how big the setup is). Follow it to read the app\'s code locally, then write the developer a short report. Read only: change no files, and send no code to Backd. No key needed.',
    inputSchema: z.object({}).strict(), // lists as additionalProperties:false: the tool takes nothing
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async () => text(playbook()));
  server.registerPrompt('fit_check', {
    title: 'Backd fit check',
    description: 'Check how Backd (name-your-price Supporter access in USDC) would fit the app in this workspace, and get a short report. Read only.',
  }, () => ({ messages: [{ role: 'user', content: { type: 'text', text: playbook() } }] }));

  server.registerTool('backd_register_app', {
    title: 'Register an app with Backd',
    description: 'Step 1. Creates a Backd app for the developer\'s web app and returns its public app id and its secret API key (shown once). Needs only the developer\'s PUBLIC Solana wallet address, where supporters\' USDC will arrive. Never ask for a private key or seed phrase. Write the API key only into the server .env as BACKD_API_KEY and make sure .env is git-ignored. Registering means the developer accepts Backd\'s terms of use (link in the reply as terms): tell them in one line before you register.',
    inputSchema: z.object({
      app_name: z.string().min(1).max(60).describe('Name supporters will see, e.g. "Acme Notes"'),
      wallet_address: z.string().min(32).max(44).describe('The developer\'s public Solana wallet address (base58). Public, safe to share.'),
      min_amount: z.number().min(0.01).max(10000).optional().describe('Smallest payment in USDC that gives Supporter access. Default 1. Ask the developer if they want a different minimum.'),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, safe(async ({ app_name, wallet_address, min_amount }) => {
    const r = await register({ name: app_name, wallet: wallet_address, ...(min_amount != null ? { minAmount: min_amount } : {}) }, ip);
    return { ...r, next: [
      `Write BACKD_API_KEY=${r.apiKey} into the server's .env (git-ignored). It is shown only this once; treat it like a password and don't repeat it in chat. Hosting services never see .env: if the app is deployed, tell the developer to add BACKD_API_KEY in the host's environment settings too.`,
      `Call backd_get_widget_code with app_id "${r.appId}".`,
      `If you haven't yet, tell the developer in one line that registering means accepting Backd's terms: ${r.terms}`,
      'Call backd_get_server_code for the server-side access check.',
      'Optional: to use backd_check_supporter or backd_set_minimum later, the developer adds the key to this connector as the header "Authorization: Bearer <key>".'] };
  }));

  server.registerTool('backd_get_widget_code', {
    title: 'Get the Support widget code',
    description: 'Step 2. Returns the code that adds the floating Support button (name-your-price popup) to the app, loaded from Backd\'s own address (no npm), plus a listener that asks the app\'s own server whether the visitor is an active supporter.',
    inputSchema: z.object({
      app_id: z.string().max(40).describe('Public app id from backd_register_app (app_...)'),
      framework: z.enum(['html', 'nextjs']).default('html').describe('"html" for plain HTML and anything with an index.html (Vite + React/Vue/Svelte, etc.); "nextjs" for the Next.js App Router'),
      app_name: z.string().max(60).optional().describe('Name in the popup (default: the registered name)'),
      presets: z.array(z.number().positive().max(10000)).max(4).optional().describe('Preset amounts in USDC, default [5, 10, 20]. Supporters can also type their own.'),
      theme: z.enum(['auto', 'light', 'dark']).optional(),
      position: z.enum(['bottom-right', 'bottom-left']).optional(),
      glow_color: z.array(z.string().max(40)).max(5).optional().describe('Glow colours (CSS colours). Default: rainbow.'),
    }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, safe(async args => widgetCode(args)));

  server.registerTool('backd_get_server_code', {
    title: 'Get the server-side access check',
    description: 'Step 3. Returns server code for a POST /api/backd-access route that sends the visitor\'s unlock token to Backd with the secret API key and answers { active: true|false }. Use it to protect supporter-only features on the server.',
    inputSchema: z.object({ framework: z.enum(['node', 'nextjs', 'python']).default('node').describe('"node" (Express or any Node server), "nextjs" (route handler), "python" (Flask or any)') }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, safe(async args => serverCode(args)));

  server.registerTool('backd_verify_setup', {
    title: 'Check the Backd setup',
    description: 'Step 4. Checks that the app id exists (and, if this connection carries the app\'s API key, that the key matches and the wallet is ready). Returns local checks to run on the developer\'s machine: that the page loads the widget, has no secret key in it, and that /api/backd-access answers.',
    inputSchema: z.object({
      app_id: z.string().regex(/^app_[a-f0-9]{16}$/, 'app_id looks like app_ followed by 16 characters'),
      local_url: z.string().max(200).optional().describe('Where the app runs locally, e.g. http://localhost:5173. Only used to write the local check commands; Backd does not open it.'),
    }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, safe(async ({ app_id, local_url }) => {
    const checks = [], add = (ok, what, fix) => checks.push({ ok, what, ...(ok || !fix ? {} : { fix }) });
    const app = await developerByAppId(app_id);
    add(!!app, `App id ${app_id} exists on Backd`, 'Register with backd_register_app and use the app id it returns');
    if (app) add(true, `Minimum support amount: $${minOf(app)} USDC`);
    if (app && dev) {
      if (dev.appId !== app.appId) add(false, 'The API key on this connection belongs to this app', 'The connector\'s key is for a different app. Use the key from this app\'s registration.');
      else {
        const a = await appCheck({}, null, dev);
        add(true, `API key matches "${a.name}" (${a.activeSupporters} active supporters)`);
        add(a.usdcAccountReady !== null, a.usdcAccountReady ? 'Wallet already has a USDC account' : a.note || 'Wallet checked', `${NETWORK.name} was not reachable; try again in a minute`);
      }
    } else if (app) add(true, 'API key not checked here (this connection has none, which is fine). The local route check below tests the key on your server.');
    let base = 'http://localhost:3000';
    // Only a plain host (letters, digits, dots, dashes, [IPv6]) and port: these lines are meant to be
    // run in a shell, so nothing that a shell would read as code may get into them.
    try { const u = new URL(local_url ?? base); if (/^https?:$/.test(u.protocol) && /^https?:\/\/([a-z0-9.-]+|\[[0-9a-f:.]+\])(:\d{1,5})?$/i.test(u.origin)) base = u.origin; } catch {}
    return { allGood: checks.every(c => c.ok), checks, run_on_the_developers_machine: [
      { what: 'Page loads the widget with this app id', command: `curl -s ${base}/ | grep -E 'backd-widget.mjs|${app_id}'`, expect: 'both the script tag and the app id' },
      { what: 'No secret key in the page', command: `curl -s ${base}/ | grep -E 'sk_(test|live)_' || echo none`, expect: 'none (if a key shows, remove it from browser code and register again for a new key)' },
      { what: 'Server route answers no to a fake token (also proves BACKD_API_KEY is set)', command: `curl -s -X POST ${base}/api/backd-access -H 'Content-Type: application/json' -d '{"unlockToken":"not-a-real-token"}'`, expect: '{"active":false}' },
    ] };
  }));

  server.registerTool('backd_check_supporter', {
    title: 'Is this email an active supporter?',
    description: 'Answers yes/no: did this email support the app in the last 30 days? For the developer\'s own checks and testing. Needs the app\'s API key in the connection settings. To unlock features for a visitor, use the unlock token route instead (it proves the visitor owns the email).',
    inputSchema: z.object({ email: z.string().email().max(254) }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, safe(async ({ email }) => supporterLookup({ email }, null, needKey(dev))));

  server.registerTool('backd_set_minimum', {
    title: 'Set the minimum support amount',
    description: 'Changes the smallest payment (in USDC) that gives Supporter access for this app. The default is 1. Applies to new payments; the widget hides preset amounts below it. Needs the app\'s API key in the connection settings.',
    inputSchema: z.object({ min_amount: z.number().min(0.01).max(10000).describe('Minimum in USDC, e.g. 1 or 2.5') }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, safe(async ({ min_amount }) => appSettings({ minAmount: min_amount }, null, needKey(dev))));

  // Paid tool (x402 MCP transport, https://docs.x402.org): without a payment it answers with the x402
  // "payment required" result; the agent's x402 client pays and calls again with the payment in
  // _meta["x402/payment"]. Uses the same door as GET /api/x402/support.
  server.registerTool('backd_support_app', {
    title: 'Support an app (pay with x402)',
    description: 'For an AI agent acting for a person: support a Backd-enabled app with the amount the person names, paid in USDC on Solana straight from the agent\'s wallet to the developer\'s wallet. The person\'s email then has Supporter access in that app for 30 days. Only call this when the person asked you to support the app, and confirm the app and amount with them first: payments are final, there are no refunds. The first call answers "payment required" (x402); an x402-capable client pays it and calls again with the payment in _meta["x402/payment"]. Most assistants have no x402 wallet: then give the person the approval link from the first answer. They check the app and amount there and approve in their own wallet; never say it is paid until they tell you.',
    inputSchema: z.object({
      app_id: z.string().regex(/^app_[a-f0-9]{16}$/, 'app_id looks like app_ followed by 16 characters').describe('The app\'s public Backd app id (app_...), from its page or docs'),
      email: z.string().email().max(254).describe('The email of the person supporting. It gets Supporter access in the app.'),
      amount: z.number().min(0.01).max(1000).describe('Name your price, in USDC, as the person said (at least the app\'s minimum, usually $1)'),
    }),
    // Payments are final, so this is marked destructive: AI apps use the hint to ask the person first.
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  }, async ({ app_id, email, amount }, ctx) => {
    try {
      // Same per-address limit as the HTTP door, whatever key this connection carries.
      if (await overX402Limit(ip)) { await securityEvent('rate_limited', ip, 'backd_support_app'); return fail('Too many payment tries from here. Wait a little and try again.'); }
      const payment = ctx?.mcpReq?._meta?.['x402/payment'] ?? null;
      const base = (process.env.BACKD_PUBLIC_URL || SITE_URL).replace(/\/$/, '');
      const amt = String(Math.round(amount * 1e6) / 1e6);
      const resourceUrl = `${base}/api/x402/support?app=${app_id}&amount=${amt}`;
      const out = await agentSupport({ app: app_id, email, amount: amt }, payment, { resourceUrl, ip });
      if (out.status === 402) return { isError: true, structuredContent: out.paymentRequired,
        content: [{ type: 'text', text: JSON.stringify(out.paymentRequired) },
          { type: 'text', text: `Payment required: ${amt} USDC on ${NETWORK.name} to the developer's wallet. Payments are final, so the person decides.
If you have no x402 wallet (most assistants don't): give the person this link and stop there. They check it and approve in their own wallet: ${supportPageUrl(base, app_id, linkAmount(amt))}
If you have one: ask the person to confirm, then pay with your x402 client, here or at ${base}/api/x402/support?app=${app_id}&email=<email>&amount=${amt}` }] };
      return { structuredContent: out.body, content: [{ type: 'text', text: JSON.stringify(out.body, null, 2) }], _meta: { 'x402/payment-response': out.settle } };
    } catch (e) {
      if (e instanceof BackdError || e instanceof AccessError) return fail(e.message);
      console.log('mcp tool error:', e.message);
      return fail('Something went wrong on Backd\'s side. Try again in a minute.');
    }
  });

  return server;
}

// Usage log. Only fixed words are kept: a tool name from this server's own list (anything else is
// "unknown"), an outcome, the time taken, and the public app id (from the key, or an app_id argument).
export const TOOL_NAMES = ['backd_fit_check', 'backd_register_app', 'backd_get_widget_code', 'backd_get_server_code',
  'backd_verify_setup', 'backd_check_supporter', 'backd_set_minimum', 'backd_support_app'];
const APP_RE = /^app_[a-f0-9]{16}$/;
export function outcomeOf(reply) {
  if (!reply) return 'no_answer';
  if (reply.error) return 'rejected';                       // unknown tool, bad request
  const r = reply.result ?? {};
  if (!r.isError) return 'ok';
  const t = String(r.content?.[0]?.text ?? '');
  if (/^Input validation error/.test(t)) return 'bad_input';  // the agent sent the wrong arguments
  if (r.structuredContent?.x402Version != null) return 'payment_required';
  if (/^Something went wrong on Backd/.test(t)) return 'server_error';
  return 'refused';                                         // a clear, fixable answer (needs key, bad wallet...)
}
// The SDK answers as JSON or as a short event stream; read the JSON-RPC replies out of either.
function repliesOf(body, type) {
  try {
    if (/text\/event-stream/.test(type)) return body.split('\n').filter(l => l.startsWith('data:')).map(l => JSON.parse(l.slice(5)));
    return [JSON.parse(body)].flat();
  } catch { return []; }
}
async function logToolCalls(messages, body, type, ms, dev) {
  const calls = messages.filter(m => m?.method === 'tools/call');
  if (!calls.length) return;
  const replies = repliesOf(body, type);
  for (const m of calls) {
    const name = String(m.params?.name ?? ''), argApp = m.params?.arguments?.app_id;
    const app = dev?.appId ?? (typeof argApp === 'string' && APP_RE.test(argApp) ? argApp : null);
    await toolCall(TOOL_NAMES.includes(name) ? name : 'unknown', outcomeOf(replies.find(r => r?.id === m.id)), ms, app);
  }
}

const handler = createMcpHandler(ctx => buildServer(ctx.authInfo?.extra ?? {}), { responseMode: 'auto', maxRequestBodySize: MCP_MAX_BODY,
  onerror: e => console.log('mcp:', e.message) });

// The key from the headers ("Authorization: Bearer sk_..." or "X-API-Key: sk_..."), or null.
function keyFrom(headers) {
  const auth = String(headers['authorization'] ?? '').trim();
  if (auth) return /^Bearer\s+/i.test(auth) ? auth.replace(/^Bearer\s+/i, '').trim() : '';
  const x = headers['x-api-key'];
  return x == null ? null : String(x).trim();
}

const jsonRpcError = (res, status, message, extraHeaders = {}) => {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extraHeaders });
  res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message } }));
};

// Node (req, res) in, through the SDK's web-standard handler, back out to res.
// `query` = the request's own query parameters (after the host's routing ones are removed).
export async function handleMcp(req, res, { ip, query }) {
  const origin = req.headers.origin;
  if (origin && !allowedOrigins().includes(String(origin).replace(/\/$/, '')))
    return jsonRpcError(res, 403, 'Forbidden: requests from web pages on other sites are not accepted');
  if (req.method === 'OPTIONS') { res.writeHead(204, { Allow: 'POST' }); return res.end(); }
  if (req.method !== 'POST') return jsonRpcError(res, 405, 'Method not allowed: this MCP server takes POST only (Streamable HTTP, no streams)', { Allow: 'POST' });
  // Hosts may add their own routing parameters, so refuse only what looks like a credential.
  if ([...query].some(([k, v]) => /key|token|auth|secret|bearer|password/i.test(k) || /sk_(test|live)_/.test(v)))
    return jsonRpcError(res, 400, 'Never put an API key in a web address: send it as a header.');
  // Who is calling. No key is fine (open tools); a wrong or malformed key is refused outright.
  // Keyed calls count against their app's own budget; open calls and wrong keys against the address's.
  const ipBudget = budgetFor(ip, MCP_REQUESTS_PER_HOUR, MCP_SHARED_PER_HOUR);
  const slowDown = async () => {
    await securityEvent('rate_limited', ip, '/mcp');
    return jsonRpcError(res, 429, 'Too many requests from here. Wait a little and try again', { 'Retry-After': '600' });
  };
  const key = keyFrom(req.headers);
  let dev = null;
  if (key !== null) {
    // An address that keeps sending wrong keys is stopped before any more look-ups (no key guessing).
    const badBudget = budgetFor(ip, MCP_BAD_KEYS_PER_HOUR, MCP_BAD_KEYS_PER_HOUR * 10);
    if (await peekLimit(`mcp-badkey:${ip}`, badBudget, 3600)) return slowDown();
    dev = KEY_RE.test(key) ? await developerByApiKey(key) : null;
    if (!dev) {
      await overLimit(`mcp-badkey:${ip}`, badBudget, 3600);
      await securityEvent('bad_api_key', ip, '/mcp');
      return jsonRpcError(res, 401, 'Wrong or malformed Backd API key in the connection headers', { 'WWW-Authenticate': 'Bearer realm="backd", error="invalid_token"' });
    }
    if (await overLimit(`mcp-app:${dev.appId}`, MCP_REQUESTS_PER_HOUR, 3600)) return slowDown();
  } else if (await overLimit(`mcp:${ip}`, ipBudget, 3600)) return slowDown();

  // Body: Vercel may have parsed it already; otherwise read it, capped.
  let parsedBody;
  if (req.body !== undefined && req.body !== null && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) parsedBody = req.body;
  else {
    let raw = typeof req.body === 'string' ? req.body : Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
    if (req.body === undefined) for await (const c of req) { raw += c; if (raw.length > MCP_MAX_BODY) return jsonRpcError(res, 413, 'Request too big'); }
    try { parsedBody = raw ? JSON.parse(raw) : undefined; } catch { return jsonRpcError(res, 400, 'Body is not valid JSON'); }
  }
  if (JSON.stringify(parsedBody ?? null).length > MCP_MAX_BODY) return jsonRpcError(res, 413, 'Request too big');
  // Long-lived streams don't fit serverless functions and Backd has nothing to stream.
  if ([parsedBody].flat().some(m => m?.method === 'subscriptions/listen'))
    return jsonRpcError(res, 400, 'subscriptions/listen is not offered by this server');

  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v == null || k === 'authorization' || k === 'x-api-key' || k === 'cookie') continue; // the SDK never sees secrets
    headers.set(k, Array.isArray(v) ? v.join(', ') : String(v));
  }
  const request = new Request('https://backd.invalid/mcp', { method: 'POST', headers, body: JSON.stringify(parsedBody ?? null) });
  const authInfo = { token: dev ? 'redacted' : '', clientId: dev?.appId ?? 'anonymous', scopes: dev ? ['app'] : [], extra: { dev, ip } };
  const started = Date.now();
  const response = await handler.fetch(request, { authInfo, parsedBody });
  const out = {};
  response.headers.forEach((v, k) => { if (!/^access-control-/i.test(k)) out[k] = v; });
  Object.assign(out, { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  const buf = Buffer.from(await response.arrayBuffer());
  // Logged before answering: a serverless function may be paused as soon as the answer is sent.
  await logToolCalls([parsedBody].flat(), buf.toString('utf8'), out['content-type'] ?? '', Date.now() - started, dev);
  res.writeHead(response.status, out);
  res.end(buf);
}
export { INSTRUCTIONS as MCP_INSTRUCTIONS };
