#!/usr/bin/env node
// Backd MCP plug-in: lets an AI coding agent (Claude Code, Cursor, Windsurf, VS Code...) add
// name-your-price Supporter access to a web app. Runs locally over stdio.
// Settings (env): BACKD_API_URL (default: SITE_URL in site.config.mjs), BACKD_API_KEY (optional).
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { call, keyOrEnv, widgetCode, serverCode, verifySetup, API, BackdError } from './tools.mjs';

const INSTRUCTIONS = `Backd adds a floating "Support" button to a web app. Supporters name their price in USDC on Solana; the money goes straight from their wallet to the developer's wallet (Backd never holds funds or keys). Anyone who paid in the last 30 days has Supporter access, which the app can use to unlock features.
Setup order: 1) backd_register_app with the developer's PUBLIC Solana wallet address (ask them for it; never ask for a seed phrase or private key) -> app id + secret API key. Put the API key in the server's .env as BACKD_API_KEY (never in browser code or git). 2) backd_get_widget_code and paste it into the app. 3) backd_get_server_code and add the /api/backd-access route. 4) backd_verify_setup with the page URL. backd_check_supporter answers "is this email an active supporter?".
Wording for anything user-facing: say "Support", "Supporter access", "name your price". Never "donation" or "tip". Currently Solana devnet only (test money).`;

const server = new McpServer({ name: 'backd', version: '0.1.0' }, { instructions: INSTRUCTIONS });

const text = obj => ({ content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) }] });
const safe = fn => async args => {
  try { return text(await fn(args)); }
  catch (e) { return { isError: true, content: [{ type: 'text', text: e instanceof BackdError ? e.message : `Unexpected error: ${e.message}` }] }; }
};

server.registerTool('backd_register_app', {
  title: 'Register an app with Backd',
  description: 'Step 1. Creates a Backd app for the developer\'s web app and returns its public app id and its secret API key (shown once). Needs only the developer\'s PUBLIC Solana wallet address, where supporters\' USDC will arrive. Never ask for a private key or seed phrase. Save the API key to the server .env as BACKD_API_KEY and make sure .env is git-ignored.',
  inputSchema: {
    app_name: z.string().min(1).max(60).describe('Name supporters will see, e.g. "Acme Notes"'),
    wallet_address: z.string().min(32).max(44).describe('The developer\'s public Solana wallet address (base58). Public, safe to share.'),
    min_amount: z.number().min(0.01).max(10000).optional().describe('Smallest payment in USDC that gives Supporter access. Default 1. Ask the developer if they want a different minimum.'),
  },
  annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: true },
}, safe(async ({ app_name, wallet_address, min_amount }) => {
  const r = await call('/v1/register', { name: app_name, wallet: wallet_address, ...(min_amount != null ? { minAmount: min_amount } : {}) });
  return { ...r, next: [
    `Add BACKD_API_KEY=${r.apiKey} to the server's .env (git-ignored). It is shown only this once.`,
    `Call backd_get_widget_code with app_id "${r.appId}".`,
    'Call backd_get_server_code for the server-side access check.'] };
}));

server.registerTool('backd_get_widget_code', {
  title: 'Get the Support widget code',
  description: 'Step 2. Returns the code that adds the floating Support button (name-your-price popup) to the app, plus a listener that asks the app\'s own server whether the visitor is an active supporter. Paste it where it says.',
  inputSchema: {
    app_id: z.string().describe('Public app id from backd_register_app (app_...)'),
    framework: z.enum(['html', 'nextjs']).default('html').describe('"html" for plain HTML and anything with an index.html (Vite + React/Vue/Svelte, etc.); "nextjs" for the Next.js App Router'),
    app_name: z.string().optional().describe('Name in the popup (default: the registered name)'),
    presets: z.array(z.number().positive()).max(4).optional().describe('Preset amounts in USDC, default [5, 10, 20]. Supporters can also type their own.'),
    theme: z.enum(['auto', 'light', 'dark']).optional(),
    position: z.enum(['bottom-right', 'bottom-left']).optional(),
    glow_color: z.array(z.string()).max(5).optional().describe('Glow colours (CSS colours). Default: rainbow.'),
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
}, safe(async args => widgetCode(args)));

server.registerTool('backd_get_server_code', {
  title: 'Get the server-side access check',
  description: 'Step 3. Returns server code for a POST /api/backd-access route that sends the visitor\'s unlock token to Backd with the secret API key and answers { active: true|false }. Use it to protect supporter-only features on the server.',
  inputSchema: { framework: z.enum(['node', 'nextjs', 'python']).default('node').describe('"node" (Express or any Node server), "nextjs" (route handler), "python" (Flask or any)') },
  annotations: { readOnlyHint: true, openWorldHint: false },
}, safe(async args => serverCode(args)));

server.registerTool('backd_verify_setup', {
  title: 'Check the Backd setup',
  description: 'Step 4. Checks that the app id exists, the API key works, the wallet is ready, and (if page_url is given) that the running page has the widget, no leaked secret key, and a working /api/backd-access route. Returns a checklist with fixes.',
  inputSchema: {
    app_id: z.string(),
    api_key: z.string().optional().describe('Secret API key (sk_...). Optional if BACKD_API_KEY is set for this plug-in.'),
    page_url: z.string().url().optional().describe('URL of the running app, e.g. http://localhost:5173'),
  },
  annotations: { readOnlyHint: true, openWorldHint: true },
}, safe(async args => {
  const checks = await verifySetup(args);
  return { allGood: checks.every(c => c.ok), checks };
}));

server.registerTool('backd_check_supporter', {
  title: 'Is this email an active supporter?',
  description: 'Answers yes/no: did this email support the app in the last 30 days? For the developer\'s own checks and testing. To unlock features for a visitor, use the unlock token route instead (it proves the visitor owns the email).',
  inputSchema: {
    email: z.string().email(),
    api_key: z.string().optional().describe('Secret API key (sk_...). Optional if BACKD_API_KEY is set for this plug-in.'),
  },
  annotations: { readOnlyHint: true, openWorldHint: true },
}, safe(async ({ email, api_key }) => call('/v1/supporter-status', { email }, keyOrEnv(api_key))));

server.registerTool('backd_set_minimum', {
  title: 'Set the minimum support amount',
  description: 'Changes the smallest payment (in USDC) that gives Supporter access for this app. The default is 1. Applies to new payments; the widget hides preset amounts below it.',
  inputSchema: {
    min_amount: z.number().min(0.01).max(10000).describe('Minimum in USDC, e.g. 1 or 2.5'),
    api_key: z.string().optional().describe('Secret API key (sk_...). Optional if BACKD_API_KEY is set for this plug-in.'),
  },
  annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: true },
}, safe(async ({ min_amount, api_key }) => call('/v1/app-settings', { minAmount: min_amount }, keyOrEnv(api_key))));

await server.connect(new StdioServerTransport());
console.error(`Backd MCP plug-in ready (API: ${API()})`);
