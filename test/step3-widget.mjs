// Step 3 end-to-end test: the Support widget on a real page, real devnet USDC.
//   A. API the widget uses (amount in link, pay-status with claim secret, app-info, static files)
//   B. Real payment -> pay-status hands back an unlock token -> developer's server sees "active"
//   C. Real browser: open popup, name a price, pay from the link, widget flips to "Thank you";
//      then a returning supporter unlocks with an email code from the rainbow unlock button.
//      Rainbow buttons live only in the app (launcher, unlock); popup buttons are plain.
// Needs Playwright (pre-installed in the cloud sandbox) for part C; it is skipped otherwise.
import fs from 'fs';
import { createRequire } from 'module';
process.env.BACKD_DB ??= 'db-step3.json';
process.env.BACKD_SECRET ??= 'test-secret-' + Math.random();
process.env.BACKD_QUIET = '1';
delete process.env.RESEND_API_KEY; delete process.env.BACKD_EMAIL; // codes go to the in-memory outbox
fs.existsSync(process.env.BACKD_DB) && fs.unlinkSync(process.env.BACKD_DB);
const { USDC_MINT } = await import('../src/matching.mjs');
const { loadKey, payLink, sendSol, ata } = await import('../tools/wallet-sim.mjs');
const { chain, usdcAccountOf, parseSolanaPayUrl, solanaPayUrl, newReference } = await import('../src/solana.mjs');
const { registerDeveloper } = await import('../src/access.mjs');
const { outbox } = await import('../src/email.mjs');
const { startServer } = await import('../src/server.mjs');

const out = []; const log = (...a) => { const s = a.join(' '); console.log(s); out.push(s); };
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { ok ? pass++ : fail++; log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const shots = process.env.SHOTS_DIR;

const devWallet = (await loadKey('developer')).address, A = await loadKey('supporterA');
const app = await registerDeveloper({ name: 'Acme', wallet: devWallet, minUsdc: 0.01 }); // low minimum: test wallets hold little
const other = await registerDeveloper({ name: 'Other App', wallet: (await loadKey('supporterB')).address });
const srv = await startServer({ port: 0, watchEveryMs: 2000, log });
const base = `http://localhost:${srv.port}`;
async function call(path, body, key) {
  const r = await fetch(base + path, { method: 'POST', body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) } });
  return { status: r.status, ...(await r.json()) };
}
const usdc = await Number(await chain.tokenBalance(await usdcAccountOf(A.address))) / 1e6;
const onChain = usdc >= 2 && (await Number(await chain.solBalance(A.address))) / 1e9 >= 0.01;
log(`test supporter wallet has ${usdc} USDC${onChain ? '' : ' (not enough: on-chain parts skipped)'}`);

log('\n== A. What the widget calls');
const link = await call('/v1/pay-link', { appId: app.appId, email: 'dana@example.com', amount: '0.5' });
const parsed = parseSolanaPayUrl(link.url);
check('pay link carries the named price', parsed.amount?.toString() === '0.5', link.url.slice(0, 60) + '…');
check('pay link is USDC to the developer wallet', String(parsed.recipient) === devWallet && String(parsed.splToken) === USDC_MINT);
check('pay link comes with a QR code', /^<svg/.test(link.qrSvg));
check('a claim secret comes back, and it is not in the link', !!link.claim && !link.url.includes(link.claim));
for (const bad of ['0', '-3', 'abc', '10001', '1.1234567']) {
  const r = await call('/v1/pay-link', { appId: app.appId, email: 'dana@example.com', amount: bad });
  check(`amount "${bad}" is refused`, r.status === 400 && r.error === 'bad_amount');
}
check('status with the claim secret: pending', (await call('/v1/pay-status', { appId: app.appId, reference: link.reference, claim: link.claim })).status === 'pending');
check('status without the claim secret is refused (the reference is public on chain)',
  (await call('/v1/pay-status', { appId: app.appId, reference: link.reference, claim: 'guess' })).status === 404);
check('status through another app id is refused',
  (await call('/v1/pay-status', { appId: other.appId, reference: link.reference, claim: link.claim })).status === 404);
// A phone hands the payment to a wallet app: the wallet's browser knows only the reference (already in the public link).
const pi = await call('/v1/pay-info', { appId: app.appId, reference: link.reference });
check('pay info (reference only): amount, "pending" and the network, nothing else', pi.status === 'pending' && pi.amount === 0.5 && Object.keys(pi).sort().join() === 'amount,network,status,testMoney');
check('pay info through another app id is refused', (await call('/v1/pay-info', { appId: other.appId, reference: link.reference })).status === 404);
check('pay info for an unknown reference is refused', (await call('/v1/pay-info', { appId: app.appId, reference: newReference().toString() })).status === 404);
const tx0 = await call('/v1/pay-tx', { appId: app.appId, reference: link.reference, account: A.address });
check('pay-tx without the claim builds the transfer for the wallet app (or says why not)', !!(tx0.transaction || tx0.message) || /USDC|SOL/.test(tx0.message ?? ''), tx0.error ?? 'built');
check('pay-tx with a wrong claim is still refused', (await call('/v1/pay-tx', { appId: app.appId, reference: link.reference, claim: 'guess', account: A.address })).status === 404);
const icon = await fetch(base + '/widget/wallet-phantom.svg');
check('wallet icons are served next to the widget as SVG', icon.ok && icon.headers.get('content-type') === 'image/svg+xml' && (await fetch(base + '/widget/wallet-solflare.svg')).ok);
const info0 = await call('/v1/app-info', { appId: app.appId });
check('app info gives the name and supporter count for the badge', info0.name === 'Acme' && info0.supporters === 0);
const js = await fetch(base + '/widget/backd-widget.mjs');
check('widget script is served as JavaScript', js.ok && /javascript/.test(js.headers.get('content-type')));
check('rainbow button module is served next to it', (await fetch(base + '/widget/rainbow-button.mjs')).ok);
check('nothing else is served (no path tricks)', (await fetch(base + '/widget/..%2Fserver.mjs')).status === 404 && (await fetch(base + '/src/server.mjs')).status === 404);
check('demo page is served', (await fetch(base + '/demo')).ok);

log('\n== B. Real payment, then the widget gets supporter access without a code');
if (onChain) {
  const sig = await payLink(link.url, A, 0.5);
  log(`  dana paid 0.5 USDC: ${sig}`);
  let st;
  for (let i = 0; i < 40; i++) { await sleep(1500); st = await call('/v1/pay-status', { appId: app.appId, reference: link.reference, claim: link.claim }); if (st.status === 'paid') break; }
  check('pay status turns to paid', st.status === 'paid');
  check('it hands back an unlock token for that email', !!st.unlockToken && st.email === 'dana@example.com');
  const a = await call('/v1/access', { unlockToken: st.unlockToken }, app.apiKey);
  check("developer's server asks: active? -> YES", a.active === true);
  check('badge count goes up to 1', (await call('/v1/app-info', { appId: app.appId })).supporters === 1);
} else log('  SKIPPED (no test funds)');

log('\n== C. The widget in a real browser');
let chromium = null, devices = {};
try { ({ chromium, devices } = createRequire(import.meta.url)('playwright')); } catch {
  try { const { execSync } = await import('child_process'); ({ chromium, devices } = createRequire(execSync('npm root -g').toString().trim() + '/')('playwright')); } catch {}
}
if (!chromium) log('  SKIPPED (Playwright not installed)');
else {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, colorScheme: 'dark' });
  const page = await ctx.newPage();
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  await page.goto(`${base}/demo?app=${app.appId}`);
  const w = page.locator('backd-support');
  await w.locator('.launcher .backd-rainbow').waitFor();
  const shownLabel = () => w.locator('.launcher .launch .face:not([aria-hidden])').textContent().then(t => t.trim());
  check('launcher shows a rainbow Support button', await w.locator('.launcher .backd-rainbow').count() === 1 && await shownLabel() === 'Support');
  await w.locator('.launch').evaluate(b => { b.__same = true; });
  if (onChain) { // the badge only shows once the app has a supporter (part B makes one)
    await page.waitForFunction(() => document.querySelector('backd-support').shadowRoot.querySelector('.count'));
    check('launcher shows "Backd by N" (full sentence for screen readers)', /^Backd by \d+$/.test(await w.locator('.count [aria-hidden]').textContent()) && /Backd by \d+ supporter/.test(await w.locator('.count .sr').textContent()));
  } else check('no supporters yet -> no badge count', await w.locator('.count').count() === 0);
  check('feature card has the rainbow unlock button', await page.locator('backd-unlock').locator('.backd-rainbow').isVisible());
  shots && await page.screenshot({ path: `${shots}/1-closed-dark.png` });

  await w.locator('.launcher .backd-rainbow').click();
  check('popup opens with title and preset amounts', await w.locator('h2:not(#bk-leave)').textContent() === 'Support Acme' && await w.locator('.seg button').count() === 3);
  check('card glow sits behind the card (static)', await w.locator('.backd-glow[data-mode="static"]').count() === 1);
  check('close (X) is a faint red: red icon on a light red tint', await w.locator('.x').evaluate(x => { const c = getComputedStyle(x), err = getComputedStyle(x).getPropertyValue('--bk-err').trim();
    const red = v => { const [r, g, b] = v.match(/[\d.]+/g).map(Number); return r > g + 40 && r > b + 40; };
    return red(c.color) && /^(rgba|color)\(/.test(c.backgroundColor) && err.length > 0; }));
  check('footer shows the real Backd B mark, not a letter', await w.locator('.powered svg.mark path').count() === 4 && await w.locator('.powered b').count() === 0);
  check('no rainbow buttons inside the popup (the glow is enough)', await w.locator('.panel .backd-rainbow').count() === 0);
  check('popup buttons are plain: no animation', await w.locator('form .bk-btn').evaluate(b => getComputedStyle(b).animationName) === 'none');
  await page.waitForTimeout(500); // let the Support -> Close morph finish
  check('launcher turns into a plain "Close" while the popup is open (the plain layer covers the rainbow)',
    await shownLabel() === 'Close' && await w.locator('.launch').evaluate(b => getComputedStyle(b, '::after').opacity === '1'
      && getComputedStyle(b, '::before').opacity === '0' && b.getAttribute('aria-expanded') === 'true' && b.dataset.act === 'close'));
  check('Support -> Close is one button that morphs (same element, width eases to the new label)',
    await w.locator('.launch').evaluate(b => b.__same === true && /width/.test(getComputedStyle(b).transitionProperty)
      && Math.abs(b.getBoundingClientRect().width - b.querySelector('.face-close').offsetWidth - 2.56) < 1.5));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  check('reduced motion: the launcher swaps without moving', await w.locator('.launch').evaluate(b =>
    [b, ...b.querySelectorAll('.face')].every(x => getComputedStyle(x).transitionDuration.split(',').every(d => parseFloat(d) === 0))));
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await w.locator('.seg button', { hasText: '$20' }).click();
  check('picking a preset updates the button', (await w.locator('form .bk-btn').textContent()).includes('$20'));
  shots && await page.screenshot({ path: `${shots}/2-amount-dark.png` });
  await w.locator('form .bk-btn').click();
  check('no email -> asks for one, stays put', /email/i.test(await w.locator('.err').textContent()));
  await w.locator('#bk-custom').fill('1');
  check('typing a custom price updates the button', (await w.locator('form .bk-btn').textContent()).trim() === 'Support with $1');
  await w.locator('#bk-email').fill('erin@example.com');
  await w.locator('form .bk-btn').click();
  await w.locator('.qr svg').waitFor();
  const href = await w.evaluate(el => el.s.pay.url);
  check('pay step holds a Solana Pay link for $1', href.startsWith('solana:') && parseSolanaPayUrl(href).amount?.toString() === '1');
  check('pay step leads with the amount: "Pay from your wallet" is for screen readers only', await w.locator('.paid .sr#bk-title').textContent() === 'Pay from your wallet' && await w.locator('.paid .lbl').count() === 0);
  check('computer pay step: the QR code and one line, no buttons', await w.locator('.qr svg').count() === 1 && /phone's wallet app/.test(await w.locator('.step p').first().textContent()) && await w.locator('.step .bk-btn:visible, .wal:visible').count() === 0);
  shots && await page.screenshot({ path: `${shots}/3-pay-dark.png` });

  if (onChain) {
    let got = null;
    await page.exposeFunction('__unlocked', d => { got = d; });
    await page.evaluate(() => document.addEventListener('backd:unlocked', e => window.__unlocked(e.detail)));
    const sig = await payLink(href, A, 1); // the supporter's wallet pays exactly what the link asks
    log(`  erin paid 1 USDC from the widget's link: ${sig}`);
    await w.locator('h2:not(#bk-leave)', { hasText: 'Thank you for your support' }).waitFor({ timeout: 90_000 }).catch(() => {});
    check('widget flips to "Thank you" on its own once paid', await w.locator('h2:not(#bk-leave)').textContent().catch(() => '') === 'Thank you for your support');
    await sleep(300);
    check('page gets a backd:unlocked event with a token', got?.email === 'erin@example.com' && !!got.unlockToken);
    check('demo feature unlocks and its unlock button hides', (await page.locator('#state').textContent()) === 'Unlocked' && !(await page.locator('backd-unlock').isVisible()));
    const a = got && await call('/v1/access', { unlockToken: got.unlockToken }, app.apiKey);
    check("developer's server checks that token -> active YES", a?.active === true);
    shots && await page.screenshot({ path: `${shots}/4-done-dark.png` });
  } else log('  payment part SKIPPED (no test funds)');

  // a returning supporter on a new device: no token stored yet
  const page2 = await (await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, colorScheme: 'light' })).newPage();
  page2.on('pageerror', e => errors.push(e.message));
  await page2.goto(`${base}/demo?app=${app.appId}`);
  const w2 = page2.locator('backd-support');
  await page2.locator('backd-unlock').locator('button').click();
  check('rainbow unlock button opens the Support screen (most tapping it have not paid yet)', (await w2.locator('h2:not(#bk-leave)').textContent()).startsWith('Support '));
  await w2.locator('button[data-act="to-unlock"]').click();
  check('"Already a supporter?" opens "Supporter access"', await w2.locator('h2:not(#bk-leave)').textContent() === 'Supporter access');
  check('unlock popup has no rainbow buttons', await w2.locator('.panel .backd-rainbow').count() === 0);
  shots && await page2.screenshot({ path: `${shots}/5-unlock-light.png` });
  await w2.locator('#bk-uemail').fill('dana@example.com');
  await w2.locator('form .bk-btn').click();
  await w2.locator('#bk-code').waitFor();
  await w2.locator('#bk-code').fill('123456' === outbox.at(-1)?.code ? '654321' : '123456');
  await w2.locator('form .bk-btn').click();
  await w2.locator('.err').filter({ hasText: /Wrong code/ }).waitFor();
  check('wrong code shows an error', true);
  await w2.locator('#bk-code').fill(outbox.filter(m => m.email === 'dana@example.com').at(-1).code);
  await w2.locator('form .bk-btn').click();
  await w2.locator('h2:not(#bk-leave)', { hasText: 'Supporter access unlocked' }).waitFor({ timeout: 10_000 }).catch(() => {});
  check('right code unlocks', await w2.locator('h2:not(#bk-leave)').textContent() === 'Supporter access unlocked');
  const token2 = await page2.evaluate(() => document.querySelector('backd-support').unlockToken);
  if (onChain) check('dana (paid in part B) checks out as active', (await call('/v1/access', { unlockToken: token2 }, app.apiKey)).active === true);
  shots && await page2.screenshot({ path: `${shots}/6-unlocked-light.png` });
  await page2.locator('#theme').selectOption('dark');
  check('theme switch reaches the widget', await w2.getAttribute('data-theme') === 'dark');

  // A phone browser (no wallet inside): wallet buttons that open this page in the wallet app on the same payment
  const phone = await browser.newContext({ ...devices['iPhone 13'], colorScheme: 'dark' });
  const pp = await phone.newPage(); pp.on('pageerror', e => errors.push(e.message));
  await pp.goto(`${base}/demo?app=${app.appId}`);
  const wp = pp.locator('backd-support');
  await wp.locator('button[data-act="open"]').click();
  await wp.locator('#bk-email').fill('phone@example.com');
  await wp.locator('form .bk-btn').click();
  await wp.locator('.wal').first().waitFor();
  const ref = await wp.evaluate(el => el.s.pay.reference), claim = await wp.evaluate(el => el.s.pay.claim);
  const tiles = await wp.locator('.wal').evaluateAll(as => as.map(a => [a.textContent.trim(), a.getAttribute('href'), a.querySelector('img').naturalWidth]));
  check('phone pay step: Phantom and Solflare buttons with their icons', tiles.map(t => t[0]).join() === 'Phantom,Solflare' && tiles.every(t => t[2] > 0));
  // (2026-12-07) each asks its wallet app to connect and come back to this page; full flow in test/step14-phone-pay.mjs
  check('each asks that wallet app to connect and come back here (no in-app browser), and the claim never leaves',
    tiles[0][1].startsWith('https://phantom.com/ul/v1/connect?') && tiles[1][1].startsWith('https://solflare.com/ul/v1/connect?')
    && tiles.every(t => !decodeURIComponent(t[1]).includes(claim) && !decodeURIComponent(t[1]).includes(ref)));
  check('"Other wallet" is the plain Solana Pay link', (await wp.locator('a[data-w="other"]').getAttribute('href')).startsWith('solana:'));
  check('QR code is tucked away on phones until asked for', await wp.locator('.qr').count() === 0);
  await wp.locator('[data-act="qr"]').click();
  check('"Show QR code" shows it', await wp.locator('.qr svg').count() === 1);
  shots && await pp.screenshot({ path: `${shots}/7-pay-phone-dark.png` });
  // ...and inside the wallet app's browser (a wallet is present): the popup opens on that payment
  const inWallet = await phone.newPage(); inWallet.on('pageerror', e => errors.push(e.message));
  await inWallet.addInitScript(() => { window.phantom = { solana: { connect: async () => ({ publicKey: { toString: () => 'x' } }), request: async () => ({}) } }; });
  await inWallet.goto(`${base}/demo?app=${app.appId}#backd-pay=${ref}`);
  const ww = inWallet.locator('backd-support');
  await ww.locator('[data-act="pay-wallet"]').waitFor({ timeout: 10_000 }).catch(() => {});
  check('in the wallet app: opens on the same payment with "Pay with wallet"', await ww.locator('[data-act="pay-wallet"]').count() === 1 && /\$10\b/.test(await ww.locator(".big").textContent()));
  check('the reference is cleared from the address bar', !(await inWallet.evaluate(() => location.hash)));
  await phone.close();

  const p3 = await (await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, colorScheme: 'light' })).newPage();
  await p3.goto(`${base}/demo?app=${app.appId}&glow=%23f472b6`);
  await p3.locator('backd-support').evaluate(el => el.style.setProperty('--backd-accent', 'rgb(37, 99, 235)'));
  await p3.locator('backd-support').evaluate(el => el.open());
  check('--backd-accent colours the popup buttons', await p3.locator('backd-support').locator('form .bk-btn').evaluate(b => getComputedStyle(b).backgroundColor) === 'rgb(37, 99, 235)');
  check('glow-color sets the developer\'s own colour', await p3.locator('backd-support').evaluate(el => el.style.getPropertyValue('--backd-glow-3')) === '#f472b6');
  check('no page errors', errors.length === 0, errors.join(' | '));
  await browser.close();
}

await srv.close();
log(`\n== Summary: ${pass} passed, ${fail} failed`);
fs.writeFileSync('test/step3-widget-log.txt', out.join('\n') + '\n');
fs.existsSync(process.env.BACKD_DB) && fs.unlinkSync(process.env.BACKD_DB);
process.exit(fail ? 1 : 0);
