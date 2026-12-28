// Walks SELF-HOSTING.md "Try it on your computer" for real: starts this copy's server the way the guide
// says, with records kept in a folder, then checks each thing the guide promises. No wallet and no payment;
// registering looks the address up on the public devnet, so it needs the internet. Run: npm run test:self-host
import { spawn, execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import net from 'net';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
let pass = 0, fail = 0;
const check = (ok, what) => { ok ? pass++ : fail++; console.log(`${ok ? 'ok  ' : 'FAIL'}  ${what}`); };
const freePort = () => new Promise(r => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => r(p)); }); });
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'backd-self-host-'));
const port = await freePort();
const base = `http://localhost:${port}`;
// Only the settings the guide gives for a local try; nothing from the shell that runs the test.
const env = { PATH: process.env.PATH, HOME: process.env.HOME, PORT: String(port), BACKD_PUBLIC_URL: base,
  BACKD_PGLITE_DIR: path.join(data, 'db'), BACKD_SECRET: 'test-only-secret-'.padEnd(64, 'x'), BACKD_QUIET: '1' };

async function start() {
  const child = spawn(process.execPath, ['src/server.mjs'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let said = '';
  child.stdout.on('data', d => { said += d; }); child.stderr.on('data', d => { said += d; });
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`${base}/health`)).ok) return child; } catch {}
    if (child.exitCode !== null) break;
    await new Promise(r => setTimeout(r, 200));
  }
  child.kill(); throw new Error(`server did not start:\n${said}`);
}
const stop = child => new Promise(r => { child.once('exit', r); child.kill(); });
const post = async (p, body, headers = {}) => {
  const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const get = async p => { const r = await fetch(base + p); return { status: r.status, type: r.headers.get('content-type') ?? '', text: await r.text() }; };
// A fresh made-up public address (Backd refuses program accounts such as the system program's).
const wallet = (await (await import('@solana/kit')).generateKeyPairSigner()).address;

let server = await start();
try {
  console.log('== Start');
  const health = JSON.parse((await get('/health')).text);
  check(health.ok === true && /devnet/.test(health.network), '/health answers, on devnet by default');
  check(health.records === 'none', 'without DATABASE_URL the records are in PGlite (not an outside Postgres)');

  console.log('== Register an app (what a coding agent does)');
  const reg = await post('/v1/register', { name: 'Self-host test', wallet });
  check(reg.status === 200 && /^app_/.test(reg.body?.appId) && /^sk_/.test(reg.body?.apiKey), 'POST /v1/register gives an app id and a secret key');
  const key = { Authorization: `Bearer ${reg.body.apiKey}` };
  const app = await post('/v1/app-check', {}, key);
  check(app.status === 200 && app.body?.wallet === wallet, 'the key works: /v1/app-check shows the app');
  check((await post('/v1/app-check', {}, { Authorization: 'Bearer sk_wrong' })).status === 401, 'a wrong key is refused');
  const acc = await post('/v1/access', { unlockToken: 'not-a-real-token' }, key);
  check(acc.body?.active !== true, '/v1/access never says active for a made-up token');
  const info = await post('/v1/app-info', { appId: reg.body.appId });
  check(info.status === 200 && info.body?.supporters === 0, '/v1/app-info (the widget\'s badge) answers');

  console.log('== Pages and files the guide points to');
  const setup = await get('/setup');
  check(setup.status === 200 && setup.type.startsWith('text/markdown'), '/setup serves the agent setup guide');
  check(setup.text.includes(`${base}/v1/register`) && setup.text.includes(`${base}/widget/backd-widget.mjs`), '/setup names THIS server everywhere');
  check(!/your-backd\.example\.com|getbackd\.dev/.test(setup.text), '/setup has no placeholder or hosted address left');
  const ref = await get('/llms-full.txt');
  check(ref.status === 200 && ref.text.includes(`${base}/v1/access`) && !/your-backd\.example\.com|getbackd\.dev/.test(ref.text), '/llms-full.txt (full docs) names this server');
  check((await get('/widget/backd-widget.mjs')).status === 200, 'the widget loads from this server');
  const dash = await get('/dashboard');
  check(dash.status === 200 && dash.type.startsWith('text/html'), '/dashboard loads');
  const me = await get('/me');
  check(me.status === 200 && me.type.startsWith('text/html') && (await get('/me/geist.woff2')).type === 'font/woff2', '/me (the supporter page) loads, font included');
  check((await get(`/support/${reg.body.appId}?amount=5`)).type.startsWith('text/html'), '/support/<app id> (the link anyone can share) loads');
  check((await get('/newsletter/confirm')).status === 404, "the hosted service's newsletter isn't here");
  check((await get('/robots.txt')).text.includes('Disallow: /dashboard'), 'robots.txt comes from public/');
  check((await get('/privacy')).status === 404, '/privacy is 404 until you add public/privacy.html (the guide says so)');

  console.log('== Plug-in for AI coding tools');
  const list = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
    'MCP-Protocol-Version': '2025-06-18' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) });
  const listText = await list.text();
  check(list.status === 200 && listText.includes('backd_register_app'), `/mcp lists Backd's tools`);
  const evil = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Origin: 'https://evil.example' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) });
  check(evil.status === 403, '/mcp refuses web pages from other sites');

  console.log('== Records survive a restart (BACKD_PGLITE_DIR)');
  await stop(server); server = await start();
  check((await post('/v1/app-check', {}, key)).status === 200, 'after a restart the app and its key still work');
  await stop(server); server = null;
  const out = execFileSync(process.execPath, ['tools/register-developer.mjs', 'CLI app', wallet], { cwd: ROOT, env, encoding: 'utf8' });
  check(/App id .*app_/.test(out) && /API key .*sk_/.test(out), 'npm run register works on the same records (server stopped)');
  console.log('== Behind your own proxy (BACKD_TRUST_PROXY)');
  const { callerIp } = await import('../src/server.mjs');
  const req = { headers: { 'x-forwarded-for': 'made.up.by.caller, 203.0.113.7' }, socket: { remoteAddress: '10.0.0.2' } };
  const was = process.env.BACKD_TRUST_PROXY;
  delete process.env.BACKD_TRUST_PROXY;
  check(callerIp(req) === '10.0.0.2', 'without BACKD_TRUST_PROXY the header is ignored (nobody can pick their own address)');
  process.env.BACKD_TRUST_PROXY = '1';
  check(callerIp(req) === '203.0.113.7', 'with BACKD_TRUST_PROXY=1 the caller is the address your proxy saw (last entry)');
  if (was === undefined) delete process.env.BACKD_TRUST_PROXY; else process.env.BACKD_TRUST_PROXY = was;

  console.log('== Front page and community files');
  const md = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
  const FRONT = ['README.md', 'SELF-HOSTING.md', 'SECURITY.md', 'CONTRIBUTING.md', 'CODE_OF_CONDUCT.md'];
  const needed = [...FRONT, 'LICENSE', '.github/ISSUE_TEMPLATE/config.yml', '.github/workflows/test.yml'];
  const missing = needed.filter(f => !fs.existsSync(path.join(ROOT, f)));
  check(!missing.length, `the files people look for are there (${needed.length})${missing.length ? `: missing ${missing.join(', ')}` : ''}`);
  // GitHub's heading anchors: lower case, punctuation dropped, spaces to hyphens.
  const slug = h => h.toLowerCase().replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-');
  const broken = [];
  for (const f of FRONT.filter(x => fs.existsSync(path.join(ROOT, x)))) {
    const t = md(f);
    const heads = new Set([...t.matchAll(/^#{1,6}\s+(.+)$/gm)].map(m => slug(m[1])));
    for (const m of t.matchAll(/\]\(([^)\s]+)\)|(?:href|src|srcset)="([^"]+)"/g)) {
      const link = m[1] || m[2];
      if (/^(https?:|mailto:)/.test(link)) continue;
      const [p, hash] = link.split('#');
      if (!p) { if (!heads.has(hash)) broken.push(`${f} #${hash}`); }
      else if (!fs.existsSync(path.join(ROOT, path.dirname(f), p))) broken.push(`${f} ${link}`);
    }
  }
  check(!broken.length, `every link and picture on the front pages points to something real${broken.length ? `: ${broken.join(', ')}` : ''}`);
  const pic = path.join(ROOT, '.github/media/support-popup.png');
  check(fs.existsSync(pic) && fs.statSync(pic).size < 600_000, 'the front page picture is there and light enough to load quickly');
  // The repository doesn't take outside issues or pull requests (GitHub settings: Issues off, pull requests
  // from collaborators only): no forms or checklist that invite them, the chooser sends people to email,
  // and the front pages say so instead of inviting them.
  const chooser = fs.existsSync(path.join(ROOT, '.github/ISSUE_TEMPLATE/config.yml')) ? md('.github/ISSUE_TEMPLATE/config.yml') : '';
  const forms = fs.readdirSync(path.join(ROOT, '.github/ISSUE_TEMPLATE')).filter(f => f !== 'config.yml');
  check(!forms.length && !fs.existsSync(path.join(ROOT, '.github/pull_request_template.md')) && /^blank_issues_enabled: false$/m.test(chooser) && /support@getbackd\.dev/.test(chooser),
    'no issue forms or pull request checklist; the issue chooser points to email and the security policy');
  const invites = FRONT.filter(f => fs.existsSync(path.join(ROOT, f)) && /(issues|pull requests)[^.\n]{0,20} (are )?welcome|open (an|a public) issue|opening a pull request|with the bug report form/i.test(md(f)));
  check(!invites.length, `the front pages don't invite outside issues or pull requests${invites.length ? `: ${invites.join(', ')}` : ''}`);
  const words = [...FRONT].filter(f => fs.existsSync(path.join(ROOT, f))).map(md).join('\n').replace(/never "donation" or "tip"/gi, '');
  check(!/\bdonat|\btip(s|ping)?\b/i.test(words), 'the front pages say Support, never "donation" or "tip"');
  const wf = fs.existsSync(path.join(ROOT, '.github/workflows/test.yml')) ? md('.github/workflows/test.yml') : '';
  check(/permissions:\s*\n\s*contents: read/.test(wf) && /run: npm ci/.test(wf) && /run: npm test/.test(wf),
    'the test workflow runs npm test with read-only access');
} finally {
  if (server) await stop(server);
  fs.rmSync(data, { recursive: true, force: true });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
