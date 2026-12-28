// Step 23: the support page (/support/<appId>), the link an AI assistant gives its person when it has no wallet
// of its own. Runs offline. Checks:
//   A. The page: right app, wallet and amount; no framing; noindex; unknown apps and odd paths get a plain 404
//   B. Nothing from the address or an app's name can put markup on the page; bad amounts are ignored
//   C. Assistants get the link (HTTP door and plug-in), never with an email in it; x402 itself is unchanged
//   D. In a browser: opens on the asked amount, phone and desktop; opening it starts no payment; paying works and
//      says what to do next
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';
import { execSync } from 'child_process';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backd-support-'));
process.env.BACKD_DB = path.join(dir, 'db.json');
process.env.BACKD_SECRET = 'test-secret-' + Math.random();
for (const k of ['RESEND_API_KEY', 'BACKD_EMAIL', 'VERCEL', 'RAILWAY_ENVIRONMENT', 'CDP_API_KEY_ID', 'CDP_API_KEY_SECRET', 'BACKD_X402_FACILITATOR']) delete process.env[k];
process.env.BACKD_QUIET = '1';

const { chain } = await import('../src/matching.mjs');
chain.accountOwner = async () => null;
chain.signaturesFor = async () => [];
const { sql, _resetCounts } = await import('../src/store.mjs');
const { plant } = await import('./_records.mjs');
const { setFacilitator, X402_NETWORK } = await import('../src/x402.mjs');
const { decodePaymentRequiredHeader } = await import('@x402/core/http');
const { linkAmount } = await import('../src/supportpage.mjs');
const S = await import('../src/server.mjs');

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { ok ? pass++ : fail++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`); };
const srv = await S.startServer({ port: 0, watchEveryMs: 0, log: () => {} });
const base = `http://localhost:${srv.port}`;
const WALLET = 'A8LJtsii87rzV9rUWRA1hgYYz26qRJfbk1Poxh8WcEpE', APP = 'app_00000000000000aa', ODD = 'app_00000000000000bb';
await plant({ developers: {
  [APP]: { appId: APP, name: 'Acme Notes', wallet: WALLET, apiKeyHash: 'h1', minUsdc: 2 },
  [ODD]: { appId: ODD, name: '<img src=x onerror=alert(1)>"$&', wallet: WALLET, apiKeyHash: 'h2' }, // can't be registered; checked anyway
} });
const get = async p => { const r = await fetch(base + p); return { status: r.status, headers: r.headers, text: await r.text() }; };

// ---------- A. the page ----------
{
  const r = await get(`/support/${APP}?amount=5`);
  check('the page names the app and the wallet that is paid', r.status === 200 && /<title>Support Acme Notes · Backd<\/title>/.test(r.text) && r.text.includes(WALLET) && r.text.includes(`${WALLET.slice(0, 4)}…${WALLET.slice(-4)}`));
  check('the asked amount is passed on, and the page says where it came from', / amount="5"/.test(r.text) && /The \$5 came from your link/.test(r.text));
  check('says payments are final, that Backd vouches for nobody, and that it is test money', /Payments are final/.test(r.text) && /doesn't check who runs an app/.test(r.text) && /Test money only/.test(r.text));
  check('no framing by other sites, not cached, not indexed', r.headers.get('x-frame-options') === 'DENY' && /frame-ancestors 'none'/.test(r.headers.get('content-security-policy')) && r.headers.get('cache-control') === 'no-store' && /content="noindex"/.test(r.text));
  check('no amount in the link: none on the page', !/ amount="|came from your link/.test((await get(`/support/${APP}`)).text));
  for (const f of ['support.css', 'support.mjs']) check(`serves /support/${f}`, (await get(`/support/${f}`)).status === 200);
  const none = await get('/support/app_ffffffffffffffff');
  check('unknown app -> 404 that says nothing was paid', none.status === 404 && /Nothing was paid/.test(none.text));
  const odd = await Promise.all(['/support/', '/support/%2e%2e%2fserver.mjs', '/support/support.html', '/support/%E0%A4%A', '/support/constructor'].map(get));
  check('odd paths -> 404, no files leak', odd.every(x => x.status === 404 && !/import /.test(x.text)), odd.map(x => x.status).join());
}

// ---------- B. untrusted input ----------
{
  const r = await get(`/support/${ODD}?amount=5`);
  check('an app name can never become markup', !/<img/.test(r.text) && r.text.includes('&lt;img src=x onerror=alert(1)&gt;&quot;$&amp;'));
  const x = await get(`/support/${APP}?amount=${encodeURIComponent('5"><script>alert(1)</script>')}&email=sam@example.com`);
  check('nothing else in the address reaches the page', !/alert\(1\)|sam@example/.test(x.text) && !/ amount="/.test(x.text));
  check('amounts: plain numbers only, from the app\'s minimum up to 10000', linkAmount('5') === '5' && linkAmount('7.50') === '7.5'
    && [null, '', '0', '-5', '1e3', '5,00', '10001', ' ', '0x5', '1.234'].every(v => linkAmount(v) === null) && linkAmount('1', 2) === null);
}

// ---------- C. what assistants are told ----------
{
  setFacilitator({ getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: 'exact', network: X402_NETWORK, extra: { feePayer: WALLET } }], extensions: [], signers: {} }) });
  const door = await (await fetch(`${base}/api/x402/support?app=${APP}`)).json();
  check('the app\'s door explains the link', /\/support\/app_00000000000000aa$/.test(door.supportPage) && /approve in their own wallet/.test(door.noWallet));
  const r = await fetch(`${base}/api/x402/support?app=${APP}&email=sam@example.com&amount=5`), body = await r.json();
  const pr = decodePaymentRequiredHeader(r.headers.get('payment-required'));
  check('402: the x402 price is unchanged, the link comes beside it', r.status === 402 && !('noWallet' in pr) && pr.accepts[0].amount === '5000000' && pr.accepts[0].payTo === WALLET && body.noWallet.approveUrl.endsWith(`/support/${APP}?amount=5`));
  check('the email is not in the link', !/sam|email/i.test(body.noWallet.approveUrl));
  const m = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'backd_support_app', arguments: { app_id: APP, email: 'sam@example.com', amount: 5 } } }) });
  const t = await m.text(), res = JSON.parse(/^data: (.*)$/m.exec(t)?.[1] ?? t).result;
  const said = res.content.map(c => c.text).join('\n');
  check('plug-in: still "payment required" for x402 clients, and the link for everyone else', res.isError === true && res.structuredContent.x402Version === 2 && said.includes(`/support/${APP}?amount=5`) && /approve in their own wallet/.test(said));
  check('plug-in: no email in the link', !/support\/\S*sam@/.test(said));
}

// ---------- D. in a browser ----------
let pw = null;
try { pw = createRequire(import.meta.url)('playwright'); } catch { try { pw = createRequire(execSync('npm root -g').toString().trim() + '/')('playwright'); } catch {} }
if (!pw) check('Playwright is installed (browser checks)', false, 'not found');
else {
  const b = await pw.chromium.launch();
  for (const [kind, opt] of [['phone', pw.devices['iPhone 13']], ['desktop', { viewport: { width: 1280, height: 860 } }]]) {
    const { defaultBrowserType, ...o } = opt;
    const p = await (await b.newContext(o)).newPage(), errors = [];
    p.on('pageerror', e => errors.push(e.message));
    const links = async () => (await sql('select count(*)::int as n from pay_links'))[0].n;
    const before = await links();
    await p.goto(`${base}/support/${APP}?amount=5`);
    const btn = p.locator('[data-form="amount"] .bk-btn');
    await btn.waitFor();
    await p.waitForTimeout(500);
    check(`${kind}: opens on the asked amount`, (await btn.innerText()).replace(/\s+/g, '') === 'Supportwith$5' && await p.locator('.seg button[aria-pressed="true"]').innerText() === '$5');
    check(`${kind}: opening the page starts no payment`, await links() === before);
    const box = await p.locator('.panel').boundingBox(), vw = p.viewportSize().width;
    check(`${kind}: the popup sits in the middle, no sideways scroll, no launcher or close button`, Math.abs(box.x + box.width / 2 - vw / 2) < 1.5
      && await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth) && !(await p.locator('.launcher').isVisible()) && !(await p.locator('.x').isVisible()));
    await p.keyboard.press('Escape');
    check(`${kind}: Escape doesn't make it vanish`, await btn.isVisible());
    await p.goto(`${base}/support/${APP}?amount=7.5`); await btn.waitFor(); await p.waitForTimeout(500);
    check(`${kind}: an unusual amount is filled in as "Other"`, /7\.50?$/.test((await btn.innerText()).replace(/\s+/g, '')), await btn.innerText());
    const email = `${kind}@example.com`;
    await p.locator('#bk-email').fill(email); await btn.click();
    await p.locator('.wait').waitFor();
    const [link] = await sql('select * from pay_links where email = $1', [email]);
    check(`${kind}: the payment is for this app's wallet`, link?.recipient === WALLET && link?.app === APP);
    await sql("update pay_links set status = 'paid' where reference = $1", [link.reference]); // as if the wallet had paid
    await p.locator('#next').waitFor({ timeout: 10_000 });
    check(`${kind}: once paid it says what to do next, with the email`, (await p.locator('#who').innerText()) === email && !(await p.locator('#facts').isVisible()) && await p.getByText('Thank you for your support').isVisible());
    check(`${kind}: no script errors`, errors.length === 0, errors.join('; '));
    _resetCounts?.();
  }
  await b.close();
}

await srv.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
