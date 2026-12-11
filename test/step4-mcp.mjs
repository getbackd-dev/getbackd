// Step 4 test: the Backd MCP plug-in, driven by a real MCP client over stdio against a live Backd API
// on devnet. No payment needed (the paid flow is test/step4-agent-app.mjs).
import fs from 'fs';
import http from 'http';
import { Client } from '../mcp/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { StdioClientTransport } from '../mcp/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js';
process.env.BACKD_DB ??= 'db-step4.json';
process.env.BACKD_SECRET ??= 'test-secret-' + Math.random();
fs.existsSync(process.env.BACKD_DB) && fs.unlinkSync(process.env.BACKD_DB);
const { USDC_MINT } = await import('../src/matching.mjs');
const { loadKey, payLink, sendSol, ata } = await import('../tools/wallet-sim.mjs');
const { chain, usdcAccountOf, parseSolanaPayUrl, solanaPayUrl, newReference } = await import('../src/solana.mjs');
const { startServer } = await import('../src/server.mjs');
const { REGISTER_PER_HOUR, _resetRegisterLimit } = await import('../src/developers.mjs');

let pass = 0, fail = 0;
const out = []; const log = s => { console.log(s); out.push(s); };
const check = (n, ok, d = '') => { ok ? pass++ : fail++; log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  (' + d + ')' : ''}`); };
const srv = await startServer({ port: 0, watchEveryMs: 0, log: () => {} });
const API = `http://localhost:${srv.port}`;
const client = new Client({ name: 'step4-test', version: '1' });
await client.connect(new StdioClientTransport({ command: 'node', args: [new URL('../mcp/index.mjs', import.meta.url).pathname],
  env: { ...process.env, BACKD_API_URL: API, BACKD_API_KEY: '' }, stderr: 'ignore' }));
const tool = async (name, args) => { const r = await client.callTool({ name, arguments: args }); const t = r.content[0].text;
  let j = null; try { j = JSON.parse(t); } catch {} return { err: !!r.isError, text: t, json: j }; };
const devWallet = (await loadKey('developer')).address;

log('== Tools an agent sees');
const { tools } = await client.listTools();
const names = tools.map(t => t.name);
check('six clearly named tools', names.length === 6 && names.every(n => n.startsWith('backd_')), names.join(', '));
check('every tool has a description and a title', tools.every(t => t.description?.length > 40 && t.title));
const allProps = tools.flatMap(t => Object.keys(t.inputSchema?.properties ?? {}));
check('no tool takes a private key or seed phrase', !allProps.some(p => /private|secret_key|seed|mnemonic/i.test(p)), allProps.join(','));
const ins = client.getInstructions() ?? '';
check('server instructions explain the order and the wording rules', /backd_register_app/.test(ins) && /never "donation" or "tip"/i.test(ins));
const words = JSON.stringify(tools) + ins;
check('tool text never uses "donation"/"tip" except to forbid them', !/donat(e|ion)|\btips?\b/i.test(words.replace(/Never "donation" or "tip"/gi, '')));

log('\n== backd_register_app');
const reg = await tool('backd_register_app', { app_name: 'Acme Notes', wallet_address: devWallet });
check('registers with a public wallet address', !reg.err && /^app_[a-f0-9]{16}$/.test(reg.json?.appId) && /^sk_test_/.test(reg.json?.apiKey));
check('says the wallet already has a USDC account', reg.json?.usdcAccountReady === true);
check('tells the agent where the key goes', reg.json?.next?.some(s => s.includes('BACKD_API_KEY') && s.includes('.env')));
const { appId, apiKey } = reg.json;
const bad = async (wallet, why, re) => { const r = await tool('backd_register_app', { app_name: 'X', wallet_address: wallet }); check(`refuses ${why}`, r.err && re.test(r.text), r.text.slice(0, 90)); };
await bad('not-a-real-address-at-all-0000000000', 'a non-address', /not a Solana address/);
await bad(await usdcAccountOf((await loadKey('developer')).address), 'a USDC token account (off-curve) instead of the wallet', /program account|token account/);
await bad(USDC_MINT, 'the USDC mint address', /token account/);
const fresh = await tool('backd_register_app', { app_name: 'Brand new', wallet_address: (await (await import('@solana/kit')).generateKeyPairSigner()).address });
check('a brand-new wallet is accepted, with a note about its USDC account', !fresh.err && fresh.json.usdcAccountReady === false && /first supporter/.test(fresh.json.note));
const r0 = await fetch(API + '/v1/register', { method: 'POST', body: JSON.stringify({ name: '', wallet: devWallet }) });
check('refuses an empty app name', r0.status === 400);
await _resetRegisterLimit();
let last; for (let i = 0; i <= REGISTER_PER_HOUR; i++) last = await fetch(API + '/v1/register', { method: 'POST', body: JSON.stringify({ name: 'Spam ' + i, wallet: devWallet }) });
check(`sign-up is rate limited (${REGISTER_PER_HOUR} per hour per caller)`, last.status === 429);
await _resetRegisterLimit();

log('\n== backd_get_widget_code / backd_get_server_code');
const wc = await tool('backd_get_widget_code', { app_id: appId, presets: [3, 5, 10], app_name: 'Acme Notes', glow_color: ['#ff4d8d'] });
const code = wc.json?.files?.[0]?.code ?? '';
check('html snippet loads the widget from the API', code.includes(`src="${API}/widget/backd-widget.mjs"`));
check('html snippet has the app id and options', code.includes(`app-id="${appId}"`) && code.includes('presets="3,5,10"') && code.includes('glow-color="#ff4d8d"'));
check('html snippet asks the app\'s own server, never Backd with a key', code.includes('/api/backd-access') && !code.includes('sk_') && !code.includes('Authorization'));
const nx = await tool('backd_get_widget_code', { app_id: appId, framework: 'nextjs' });
check('Next.js variant is a client component using next/script', nx.json?.files?.[0]?.code.includes("'use client'") && nx.json.files[0].code.includes('next/script'));
check('a bad app id is refused with a hint', (await tool('backd_get_widget_code', { app_id: 'nope' })).err);
for (const fw of ['node', 'nextjs', 'python']) {
  const sc = await tool('backd_get_server_code', { framework: fw });
  const c = sc.json?.files?.[0]?.code ?? '';
  check(`server code (${fw}) calls /v1/access with the key from the environment`, c.includes(`${API}/v1/access`) && c.includes('BACKD_API_KEY') && !/sk_test_[a-f0-9]/.test(c));
}

log('\n== backd_check_supporter / backd_verify_setup');
const cs = await tool('backd_check_supporter', { email: 'nobody@example.com', api_key: apiKey });
check('check_supporter: someone who never paid -> not active', cs.json?.active === false);
check('check_supporter with a wrong key is refused', (await tool('backd_check_supporter', { email: 'a@b.co', api_key: 'sk_test_wrong' })).err);
check('check_supporter with no key explains how to give one', /BACKD_API_KEY/.test((await tool('backd_check_supporter', { email: 'a@b.co' })).text));
const v1 = await tool('backd_verify_setup', { app_id: appId, api_key: apiKey });
check('verify_setup passes for a correct app id + key', v1.json?.allGood === true, v1.json?.checks.map(c => c.what).join(' | '));
const v2 = await tool('backd_verify_setup', { app_id: appId, api_key: reg2Key() });
function reg2Key() { return fresh.json.apiKey; }
check('verify_setup catches a key from another app', v2.json?.allGood === false && v2.json.checks.some(c => !c.ok && /another app/.test(c.fix)));
// a fake developer page: one good, one with a leaked key and no server route
const page = (html, route) => http.createServer((q, s) => {
  if (q.url === '/api/backd-access' && route) { s.writeHead(200, { 'Content-Type': 'application/json' }); return s.end('{"active":false}'); }
  s.writeHead(q.url === '/' ? 200 : 404, { 'Content-Type': 'text/html' }); s.end(q.url === '/' ? html : '');
}).listen(0);
const good = page(code, true), leaky = page(`<script>const k="${apiKey}"</script><backd-support app-id="${appId}"></backd-support>`, false);
const url = s => `http://localhost:${s.address().port}/`;
await new Promise(r => setTimeout(r, 100));
const v3 = await tool('backd_verify_setup', { app_id: appId, api_key: apiKey, page_url: url(good) });
check('verify_setup passes a correctly set-up page', v3.json?.allGood === true, v3.json?.checks.filter(c => !c.ok).map(c => c.what).join(' | '));
const v4 = await tool('backd_verify_setup', { app_id: appId, api_key: apiKey, page_url: url(leaky) });
const failed = v4.json?.checks.filter(c => !c.ok).map(c => c.what) ?? [];
check('verify_setup flags a leaked secret key in the page', failed.some(w => /secret/.test(w)));
check('verify_setup flags a missing widget script and server route', failed.some(w => /script/.test(w)) && failed.some(w => /backd-access/.test(w)));
good.close(); leaky.close();

await client.close(); await srv.close();
log(`\n${pass} passed, ${fail} failed`);
fs.writeFileSync('test/step4-mcp-log.txt', out.join('\n') + '\n');
process.exit(fail ? 1 : 0);
