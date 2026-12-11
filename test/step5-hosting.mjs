// Step 5: what the hosted (Railway) version adds, end to end on devnet.
//   A. Hosting basics: health check, / goes to the demo, the demo app registers itself from
//      BACKD_DEMO_WALLET, and the data file survives a server restart.
//   B. The watcher no longer overwrites what the API saved while it was busy on the chain.
//   C. "Pay with wallet" (any Wallet Standard wallet inside the browser: an extension, or a wallet's own browser on a phone):
//      Backd builds an unsigned transfer, the wallet signs and sends it, the demo app's server
//      check says active and the supporter-only card unlocks. Real devnet USDC from supporter B.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backd-vol-'));
process.env.RAILWAY_VOLUME_MOUNT_PATH = dir;           // like a Railway volume
delete process.env.BACKD_DB;
process.env.BACKD_SECRET ??= 'test-secret-' + Math.random();
process.env.BACKD_QUIET = '1';
delete process.env.RESEND_API_KEY; delete process.env.BACKD_EMAIL;
const { chain, watchOnce } = await import('../src/matching.mjs');
const { usdcAccountOf } = await import('../src/solana.mjs');
const { loadKey, sendSigned } = await import('../tools/wallet-sim.mjs');
const { getBase64Encoder, getBase58Decoder, getTransactionDecoder, getCompiledTransactionMessageDecoder, signTransaction } = await import('@solana/kit');
const { snapshot: db } = await import('./_records.mjs');
const { ensureDemoApp, DEMO_APP_ID } = await import('../src/demo.mjs');
const { startServer } = await import('../src/server.mjs');

const out = []; const log = (...a) => { const s = a.join(' '); console.log(s); out.push(s); };
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { ok ? pass++ : fail++; log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const shots = process.env.SHOTS_DIR;

const devWallet = (await loadKey('developer')).address, B = await loadKey('supporterB');
process.env.BACKD_DEMO_WALLET = devWallet;
process.env.BACKD_DEMO_MIN = '0.1'; // test wallets hold little fake USDC
await ensureDemoApp(() => {});
let srv = await startServer({ port: 0, watchEveryMs: 0, log });
let base = `http://localhost:${srv.port}`;
const call = async (p, body) => { const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, ...(await r.json()) }; };

log('== A. Hosting basics');
const h = await fetch(base + '/health');
check('GET /health answers ok', h.ok && (await h.json()).ok === true);
const root = await fetch(base + '/', { redirect: 'manual' });
check('GET / sends visitors to the demo', root.status === 302 && root.headers.get('location') === '/demo');
check('demo app registered itself with the demo wallet', (await db()).developers[DEMO_APP_ID]?.wallet === devWallet);
const info = await call('/v1/app-info', { appId: DEMO_APP_ID });
check('demo app answers app-info', info.name === 'Acme');
check('demo server check refuses a made-up token', (await call('/demo/check', { unlockToken: 'ut_fake.00' })).status === 401);
const link = await call('/v1/pay-link', { appId: DEMO_APP_ID, email: 'restart@example.com', amount: '0.1' });
await srv.close(); await ensureDemoApp(() => {});
srv = await startServer({ port: 0, watchEveryMs: 0, log }); base = `http://localhost:${srv.port}`;
check('after a restart the open payment is still there', (await call('/v1/pay-status', { appId: DEMO_APP_ID, reference: link.reference, claim: link.claim })).status === 'pending');

// with no BACKD_SECRET, a secret is made once and kept with the data
{
  const saved = process.env.BACKD_SECRET; delete process.env.BACKD_SECRET;
  const store = await import('../src/store.mjs');
  store._forgetSecrets();
  const m1 = await import('../src/access.mjs?nosecret');
  await m1.loadSecret();
  const t1 = m1.makeToken('app_x', 'a@example.com');
  const kept = async () => (await store.sql("select value from kept_secrets where name = 'backd-secret'"))[0]?.value;
  const k = await kept();
  check('without BACKD_SECRET a secret is made and kept with the data', k?.length === 96 && /^ut_/.test(t1));
  store._forgetSecrets();
  const m2 = await import('../src/access.mjs?nosecret2');
  await m2.loadSecret();
  check('the kept secret is reused after a restart', await kept() === k && /^ut_/.test(m2.makeToken('app_x', 'b@example.com')));
  process.env.BACKD_SECRET = saved;
}

// Vercel's Node runtime can't require() ES modules (unlike Node 22 locally): the whole app must
// load with that switched off, or every request crashes with ERR_REQUIRE_ESM.
{
  const { execFileSync } = await import('child_process');
  let ok = true, why = '';
  try { execFileSync(process.execPath, ['--no-experimental-require-module', '--input-type=module', '-e', "await import('./api/index.mjs')"], { stdio: 'pipe', env: { ...process.env, BACKD_QUIET: '1' } }); }
  catch (e) { ok = false; why = String(e.stderr).match(/Error[^\n]*/)?.[0] ?? e.message; }
  check('the app loads the way Vercel runs it (no require of ES modules)', ok, why);
}

log('\n== B. The watcher keeps what the API saved meanwhile');
const pass1 = watchOnce(() => {});            // goes to the chain for each open payment
const during = await call('/v1/pay-link', { appId: DEMO_APP_ID, email: 'during@example.com', amount: '2' });
await pass1;
check('a link made while the watcher ran is not lost', (await call('/v1/pay-status', { appId: DEMO_APP_ID, reference: during.reference, claim: during.claim })).status === 'pending');

log('\n== C. Pay with a wallet inside the browser');
check('pay-tx needs the claim secret', (await call('/v1/pay-tx', { appId: DEMO_APP_ID, reference: link.reference, claim: 'guess', account: B.address })).status === 404);
const poor = await call('/v1/pay-tx', { appId: DEMO_APP_ID, reference: during.reference, claim: during.claim, account: (await (await import('@solana/kit')).generateKeyPairSigner()).address }); // an empty wallet
check('a wallet without enough fake USDC gets a plain message', poor.status === 400 && /USDC|SOL/.test(poor.message), poor.message);
const tx1 = await call('/v1/pay-tx', { appId: DEMO_APP_ID, reference: link.reference, claim: link.claim, account: B.address });
const t = getTransactionDecoder().decode(getBase64Encoder().encode(tx1.transaction));
const keys = getCompiledTransactionMessageDecoder().decode(t.messageBytes).staticAccounts.map(String);
check('the transfer is unsigned and paid by the supporter', Object.values(t.signatures).every(s => !s) && keys[0] === B.address);
check('it sends USDC straight to the developer, with the reference on it',
  keys.includes(await usdcAccountOf(devWallet)) && keys.includes(link.reference));
check('it carries a priority fee (compute budget) for busy times', keys.includes('ComputeBudget111111111111111111111111111111') && tx1.priorityFee >= 50_000, `${tx1.priorityFee} micro-lamports/unit`);
check('it names the network for the wallet, and still offers the older Phantom format',
  tx1.chain === 'solana:devnet' && tx1.message === getBase58Decoder().decode(t.messageBytes));
await srv.close();

const usdcB = Number(await chain.tokenBalance(await usdcAccountOf(B.address))) / 1e6;
const solB = Number(await chain.solBalance(B.address)) / 1e9;
let chromium = null; try { chromium = createRequire(import.meta.url)('playwright').chromium; } catch {}
if (usdcB < 0.1 || solB < 0.003 || !chromium) log(`  SKIPPED browser payment (B has ${usdcB} USDC, ${solB} SOL; playwright ${!!chromium})`);
else {
  srv = await startServer({ port: 0, watchEveryMs: 0, log: () => {} }); base = `http://localhost:${srv.port}`; // no background watcher, like Vercel
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2,
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Phantom' });
  // Stand-in for a wallet in the browser that follows the Wallet Standard (as Phantom, Solflare and
  // Backpack do), registering itself the standard way and signing with supporter B. There is no
  // window.phantom here, so this only works through the Wallet Standard path.
  await ctx.exposeBinding('__wsSign', async (_, b64) => {
    const tx = getTransactionDecoder().decode(getBase64Encoder().encode(b64));
    return sendSigned(await signTransaction([B.keyPair], tx));
  });
  await ctx.addInitScript(addr => {
    const account = { address: addr, publicKey: new Uint8Array(32), chains: ['solana:devnet'], features: ['solana:signAndSendTransaction'] };
    const wallet = { version: '1.0.0', name: 'Test Wallet', icon: 'data:image/svg+xml;base64,PHN2Zy8+', chains: ['solana:mainnet', 'solana:devnet'], accounts: [],
      features: {
        'standard:connect': { version: '1.0.0', connect: async () => { wallet.accounts = [account]; return { accounts: [account] }; } },
        'standard:events': { version: '1.0.0', on: () => () => {} },
        'solana:signAndSendTransaction': { version: '1.0.0', supportedTransactionVersions: ['legacy', 0],
          signAndSendTransaction: async (...inputs) => Promise.all(inputs.map(async i => {
            window.__walletCalls = (window.__walletCalls || []).concat({ chain: i.chain, account: i.account.address });
            await window.__wsSign(btoa(String.fromCharCode(...i.transaction)));
            return { signature: new Uint8Array(64) };
          })) } } };
    const register = api => api.register(wallet);
    window.addEventListener('wallet-standard:app-ready', e => register(e.detail));
    window.dispatchEvent(new CustomEvent('wallet-standard:register-wallet', { detail: register }));
  }, B.address);
  const page = await ctx.newPage();
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  await page.goto(base + '/');
  check('the demo opens from the home address', page.url().endsWith('/demo'));
  const w = page.locator('backd-support');
  await w.locator('.launcher .backd-rainbow').click();
  await w.locator('#bk-custom').fill('0.1');
  await w.locator('#bk-email').fill('phone@example.com');
  shots && await page.screenshot({ path: `${shots}/1-amount.png` });
  await w.locator('form .bk-btn').click();
  await w.locator('[data-act="pay-wallet"]').waitFor();
  check('with a wallet in the browser: one "Pay with wallet" button, no QR', await w.locator('.qr').count() === 0);
  shots && await page.screenshot({ path: `${shots}/2-pay-with-wallet.png` });
  await w.locator('[data-act="pay-wallet"]').click();
  await w.locator('h2', { hasText: 'Thank you' }).waitFor({ timeout: 90_000 }).catch(() => {});
  check('after paying, the popup says thank you (found on request, no background watcher)', await w.locator('h2', { hasText: 'Thank you' }).count() === 1);
  const calls = await page.evaluate(() => window.__walletCalls || []);
  check('paid through the Wallet Standard (not Phantom-only), on devnet, from the connected account',
    calls.length === 1 && calls[0].chain === 'solana:devnet' && calls[0].account === B.address, JSON.stringify(calls));
  await page.locator('#state', { hasText: 'Unlocked' }).waitFor({ timeout: 10_000 }).catch(() => {});
  check("demo app's server check says active, and the card unlocks", (await page.locator('#state').textContent()) === 'Unlocked');
  shots && await page.screenshot({ path: `${shots}/3-unlocked.png` });
  await page.reload();
  await page.locator('#state', { hasText: 'Unlocked' }).waitFor({ timeout: 10_000 }).catch(() => {});
  check('still unlocked after reloading the page', (await page.locator('#state').textContent()) === 'Unlocked');
  // a phone browser without a wallet: wallet app buttons (deeplinks back to this page), QR on request
  const plain = await (await browser.newContext({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari' })).newPage();
  await plain.goto(base + '/demo');
  const w2 = plain.locator('backd-support');
  await w2.locator('.launcher .backd-rainbow').click();
  await w2.locator('#bk-custom').fill('1'); await w2.locator('#bk-email').fill('x@example.com');
  await w2.locator('form .bk-btn').click(); await w2.locator('a.wal').first().waitFor();
  const ph = await w2.locator('a.wal[data-w="Phantom"]').getAttribute('href');
  check('phone without a wallet: Phantom and Solflare tiles ask the wallet app and come back here', ph.startsWith('https://phantom.com/ul/v1/connect?') && await w2.locator('a.wal').count() === 2);
  check('no page errors', errors.length === 0, errors.join('; '));
  await browser.close(); await srv.close();
}

log('\n== D. Vercel: records in Postgres, short-lived things in Redis (Upstash REST API), one handler for every path');
{
  // A stand-in for Upstash's REST API: the commands Backd uses, with the same JSON shapes.
  const http = await import('http');
  const kv = new Map(); let calls = 0;
  const mock = http.createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c;
    calls++;
    if (req.headers.authorization !== 'Bearer test-token') { res.writeHead(401); return res.end(JSON.stringify({ error: 'Unauthorized' })); }
    const [cmd, ...a] = JSON.parse(raw); let result;
    if (cmd === 'GET') result = kv.get(a[0]) ?? null;
    else if (cmd === 'SET') { if (a[2] === 'NX' && kv.has(a[0])) result = null; else { kv.set(a[0], a[1]); result = 'OK'; } }
    else if (cmd === 'INCR') { result = Number(kv.get(a[0]) ?? 0) + 1; kv.set(a[0], String(result)); } // per-IP limits
    else if (cmd === 'EXPIRE') result = 1;
    else { res.writeHead(400); return res.end(JSON.stringify({ error: 'unknown command ' + cmd })); }
    await sleep(Math.random() * 15); // network jitter, so writes really do overlap
    res.end(JSON.stringify({ result }));
  });
  await new Promise(r => mock.listen(0, r));
  process.env.KV_REST_API_URL = `http://localhost:${mock.address().port}`;
  process.env.KV_REST_API_TOKEN = 'test-token';
  const store = await import('../src/store.mjs');
  check('with Upstash settings, Backd uses Redis for short-lived things', store.usingRedis());
  await ensureDemoApp(() => {});
  check('demo app is a row in Postgres, not a Redis document', (await db()).developers[DEMO_APP_ID]?.wallet === devWallet && !kv.has('backd:db'));
  const s1 = await store.keptSecret('t-secret'), s2 = await store.keptSecret('t-secret');
  check('the secret is made once and kept in Redis', s1 === s2 && s1.length === 96);

  const { handle } = await import('../src/server.mjs');
  const fake = (method, url, body) => new Promise(resolve => {
    const res = { status: 0, headers: {}, writeHead(st, h) { this.status = st; Object.assign(this.headers, h); }, end(b) { resolve({ status: this.status, headers: this.headers, body: b }); } };
    handle({ method, url, headers: { 'x-forwarded-for': '1.2.3.4' }, body, socket: {} }, res, () => {});
  });
  const hh = await fake('GET', '/api/index?path=/health');
  check('Vercel path rewrite: /health answers', hh.status === 200 && JSON.parse(hh.body).ok === true);
  const home = await fake('GET', '/api/index?path=/');
  check('Vercel path rewrite: / goes to the demo', home.status === 302 && home.headers.Location === '/demo');
  check('Vercel path rewrite: demo page and widget are served',
    (await fake('GET', '/api/index?path=/demo')).status === 200 && (await fake('GET', '/api/index?path=/widget/backd-widget.mjs')).status === 200);
  const ai = await fake('POST', '/api/index?path=/v1/app-info', { appId: DEMO_APP_ID });
  check('a body Vercel already parsed is used as is', ai.status === 200 && JSON.parse(ai.body).name === 'Acme', ai.status + ' ' + String(ai.body).slice(0, 120));
  const pl = await fake('POST', '/api/index?path=/v1/pay-link', { appId: DEMO_APP_ID, email: 'kv@example.com', amount: '1' });
  const plj = JSON.parse(pl.body);
  const ps = await fake('POST', '/api/index?path=/v1/pay-status', { appId: DEMO_APP_ID, reference: plj.reference, claim: plj.claim });
  check('pay link + status work from Redis (status checked on chain on request)', JSON.parse(ps.body).status === 'pending');
  check('the cron sweep runs', JSON.parse((await fake('GET', '/api/cron')).body).ok === true);
  check('the payment link is a row in Postgres, nothing about it in Redis', !!(await db()).requests[plj.reference] && ![...kv.values()].some(v => String(v).includes(plj.reference) && !String(v).startsWith('{"format":"backd-backup-1"')));
  check('the cron sweep left a daily backup in Redis', [...kv.keys()].some(k => /^backd:backup:\d{4}-\d\d-\d\d$/.test(k)));
  log(`  (${calls} Redis calls)`);
  delete process.env.KV_REST_API_URL; delete process.env.KV_REST_API_TOKEN;
  mock.close();
}

log(`\n${pass} passed, ${fail} failed`);
fs.writeFileSync('test/step5-hosting-log.txt', out.join('\n') + '\n');
process.exit(fail ? 1 : 0);
