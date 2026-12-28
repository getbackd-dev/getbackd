// Step 4, part 2: drive the app the AI agent built (with the Backd plug-in) like a real supporter.
// Needs: Backd API on BACKD_API_URL (default :8787), the agent-built sample app on APP_URL (default :3000),
// the plug-in's app id + key (APP_ID, BACKD_API_KEY), Playwright, and devnet USDC in keys/supporterA.json.
//   1. the gated feature is refused before supporting  2. a real browser opens the Support popup,
//   names a price, pays 0.5 devnet USDC from the link  3. the page unlocks and the server serves the
//   feature  4. the plug-in's backd_check_supporter now says active.
import { createRequire } from 'module';
import { Client } from '../mcp/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { StdioClientTransport } from '../mcp/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js';
const { loadKey, payLink, sendSol, ata } = await import('../tools/wallet-sim.mjs');
const { chain, usdcAccountOf, parseSolanaPayUrl, solanaPayUrl, newReference } = await import('../src/solana.mjs');
const APP = process.env.APP_URL || 'http://localhost:3000', API = process.env.BACKD_API_URL || 'http://localhost:8787';
const EMAIL = process.env.SUPPORTER_EMAIL || 'sam@example.com';
let pass = 0, fail = 0;
const check = (n, ok, d = '') => { ok ? pass++ : fail++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  (' + d + ')' : ''}`); };

const exportCall = token => fetch(APP + '/api/export', { method: 'POST',
  headers: { 'Content-Type': 'application/json', ...(token ? { 'x-backd-unlock-token': token } : {}) },
  body: JSON.stringify({ notes: ['hello'], ...(token ? { unlockToken: token } : {}) }) });
check('gated feature refused with no token', !(await exportCall()).ok);
check('gated feature refused with a fake token', !(await exportCall('fake')).ok);

const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch();
const page = await browser.newPage();
const errors = []; page.on('pageerror', e => errors.push(e.message));
await page.goto(APP);
const w = page.locator('backd-support');
await w.locator('.launcher .backd-rainbow').waitFor({ timeout: 15000 });
check('Support button shows on the agent-built page', (await w.locator('.launcher .launch .face:not([aria-hidden])').textContent()).trim() === 'Support');
check('supporter feature starts locked', !(await page.evaluate(() => document.documentElement.hasAttribute('data-backd-supporter'))));
await page.screenshot({ path: process.env.SHOTS + '/1-locked.png' }).catch(() => {});
await w.locator('.launcher .backd-rainbow').click();
check('popup opens: "Support Acme Notes"', (await w.locator('#bk-title').textContent()) === 'Support Acme Notes');
await w.locator('#bk-custom').fill('0.5');
await w.locator('#bk-email').fill(EMAIL);
await page.screenshot({ path: process.env.SHOTS + '/2-popup.png' }).catch(() => {});
await w.locator('form .bk-btn').click();
await w.locator('a.bk-btn').waitFor();
const href = await w.locator('a.bk-btn').getAttribute('href');
check('pay link carries the named price', /amount=0\.5\b/.test(href), href.slice(0, 70) + '…');
const sig = await payLink(href, await loadKey(process.env.PAYER || 'supporterA'), 0.5);
console.log('   paid 0.5 devnet USDC, tx', sig);
await w.locator('h2', { hasText: 'Thank you for your support' }).waitFor({ timeout: 90000 }).catch(() => {});
check('widget says thank you once the payment lands', (await w.locator('#bk-title').textContent().catch(() => '')) === 'Thank you for your support');
await page.waitForFunction(() => document.documentElement.hasAttribute('data-backd-supporter'), null, { timeout: 15000 }).catch(() => {});
check('page unlocks the supporter feature (server said active)', await page.evaluate(() => document.documentElement.hasAttribute('data-backd-supporter')));
const token = await page.evaluate(() => document.querySelector('backd-support').unlockToken);
const r = await exportCall(token);
check('server now serves the gated feature', r.ok && (await r.json()).markdown === '- hello');
await w.locator('.launcher button').click().catch(() => {});
await page.locator('#note').fill('hello from a supporter');
await page.locator('#add').click();
await page.locator('#export').click().catch(() => {});
await page.waitForTimeout(800);
check('Export button works in the page', (await page.locator('#out').textContent()).includes('- hello from a supporter'), await page.locator('#out').textContent());
await page.screenshot({ path: process.env.SHOTS + '/3-unlocked.png' }).catch(() => {});
check('no page errors', errors.length === 0, errors.join('; '));
await browser.close();

const c = new Client({ name: 'step4-test', version: '1' });
await c.connect(new StdioClientTransport({ command: 'node', args: [new URL('../mcp/index.mjs', import.meta.url).pathname],
  env: { ...process.env, BACKD_API_URL: API }, stderr: 'ignore' }));
const res = JSON.parse((await c.callTool({ name: 'backd_check_supporter', arguments: { email: EMAIL } })).content[0].text);
check('plug-in backd_check_supporter says active', res.active === true, JSON.stringify(res));
const other = JSON.parse((await c.callTool({ name: 'backd_check_supporter', arguments: { email: 'nobody@example.com' } })).content[0].text);
check('and says no for someone who never paid', other.active === false);
await c.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
