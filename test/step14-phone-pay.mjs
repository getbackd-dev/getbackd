// Step 14: paying from a phone's own browser (Safari, Chrome) through the wallet app, and coming back.
// The test plays the wallet app (Phantom's documented deeplinks): it opens Backd's connect link, answers
// encrypted, opens the signTransaction link, signs the transfer with devnet test wallet B, and sends the
// supporter back. Backd sends the signed transfer to Solana devnet for real (about 0.5 test USDC, B -> developer).
//   A. The links: only what the protocol needs, the way back only to the page that asked, claim needed
//   B. The answers: cancel, junk, a payment for another link, another wallet's signature are all refused
//   C. Real phone browser (emulated iPhone): tap Phantom, come back in a new tab, approve, come back,
//      "Thank you" (and the first tab sees it too); the next payment is one trip (remembered wallet)
//   D. Reload, another browser, a refused remembered wallet, computers unchanged, no page errors
// Needs devnet test wallets in keys/ (test money only, never committed) and Playwright.
import fs from 'fs';
import { createRequire } from 'module';
process.env.BACKD_DB ??= 'db-step14.json';
process.env.BACKD_SECRET ??= 'test-secret-' + Math.random();
process.env.BACKD_QUIET = '1';
process.env.BACKD_FEE_COVER_PER_WALLET_DAY ??= '1000'; process.env.BACKD_FEE_COVER_PER_APP ??= '1000'; // the fair-share caps have their own test (step16)
delete process.env.RESEND_API_KEY; delete process.env.BACKD_EMAIL; delete process.env.VERCEL;
fs.existsSync(process.env.BACKD_DB) && fs.unlinkSync(process.env.BACKD_DB);
const nacl = (await import('tweetnacl')).default;
const K = await import('@solana/kit');
const { loadKey } = await import('../tools/wallet-sim.mjs');
const { chain, usdcAccountOf } = await import('../src/solana.mjs');
const { registerDeveloper } = await import('../src/access.mjs');
const { startServer } = await import('../src/server.mjs');
const { _resetCounts } = await import('../src/store.mjs');

const out = []; const log = (...a) => { const s = a.join(' '); console.log(s); out.push(s); };
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { ok ? pass++ : fail++; log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`); };
const shots = process.env.SHOTS_DIR;
const enc58 = b => K.getBase58Decoder().decode(Uint8Array.from(b)), dec58 = s => Uint8Array.from(K.getBase58Encoder().encode(s));

const devWallet = (await loadKey('developer')).address, B = await loadKey('supporterB'), A = await loadKey('supporterA');
const app = await registerDeveloper({ name: 'Acme', wallet: devWallet, minUsdc: 0.01 });
const srv = await startServer({ port: 0, watchEveryMs: 2000, log: () => {} });
const base = `http://localhost:${srv.port}`, ORIGIN = base;
async function call(path, body, { origin = ORIGIN } = {}) {
  const r = await fetch(base + path, { method: 'POST', body: JSON.stringify({ appId: app.appId, ...body }),
    headers: { 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}) } });
  return { status: r.status, ...(await r.json()) };
}
const usdcB = Number(await chain.tokenBalance(await usdcAccountOf(B.address))) / 1e6;
const solB = Number(await chain.solBalance(B.address)) / 1e9;
const onChain = usdcB >= 1 && solB >= 0.005;
log(`wallet B has ${usdcB} USDC and ${solB} SOL${onChain ? '' : ' (not enough: on-chain parts skipped)'}`);

// ---- the wallet app (as Phantom's docs describe it) ----
const walletSession = 'phantom-session-' + Math.random().toString(36).slice(2);
function walletConnect(link, w, { id = 'phantom', cancel = false } = {}) {
  const u = new URL(link), keys = nacl.box.keyPair();
  const dappPub = dec58(u.searchParams.get('dapp_encryption_public_key'));
  const shared = nacl.box.before(dappPub, keys.secretKey), nonce = nacl.randomBytes(24);
  const data = nacl.box.after(Buffer.from(JSON.stringify({ public_key: w.address, session: walletSession })), nonce, shared);
  const answer = cancel ? { errorCode: '4001', errorMessage: 'User rejected the request.' }
    : { [`${id}_encryption_public_key`]: enc58(keys.publicKey), nonce: enc58(nonce), data: enc58(data) };
  return { shared, u, answer };
}
function readSignLink(link, shared) {
  const u = new URL(link);
  const p = JSON.parse(Buffer.from(nacl.box.open.after(dec58(u.searchParams.get('payload')), dec58(u.searchParams.get('nonce')), shared)).toString('utf8'));
  return { u, p, tx: K.getTransactionDecoder().decode(dec58(p.transaction)) };
}
async function walletSign(link, shared, signer = B) {
  const { u, p, tx } = readSignLink(link, shared);
  // the right wallet signs as the wallet app would; "another wallet" puts its own signature in the payer's slot
  const signed = signer === B ? await K.partiallySignTransaction([signer.keyPair], tx)
    : { ...tx, signatures: { ...tx.signatures, [B.address]: await K.signBytes(signer.keyPair.privateKey, tx.messageBytes) } };
  const nonce = nacl.randomBytes(24);
  const data = nacl.box.after(Buffer.from(JSON.stringify({ transaction: enc58(K.getTransactionEncoder().encode(signed)) })), nonce, shared);
  return { u, p, tx, answer: { nonce: enc58(nonce), data: enc58(data) } };
}
const returnUrl = (redirect, answer) => { const r = new URL(redirect); for (const [k, v] of Object.entries(answer)) r.searchParams.set(k, v); return r.href; };

log('\n== A. The links');
const back = `${base}/demo?app=${app.appId}&tab=pro#top`;
const link = await call('/v1/pay-link', { email: 'phone@example.com', amount: '0.5' });
const own = { reference: link.reference, claim: link.claim };
const st = await call('/v1/pay-phone/start', { ...own, back });
const pl = new URL(st.links?.phantom ?? 'x:'), sl = new URL(st.links?.solflare ?? 'x:');
check('start: Phantom and Solflare each get their documented connect link', pl.origin + pl.pathname === 'https://phantom.com/ul/v1/connect' && sl.origin + sl.pathname === 'https://solflare.com/ul/v1/connect');
check('connect link holds only what the protocol needs: the site, a fresh public key, the way back, the network',
  [...pl.searchParams.keys()].sort().join() === 'app_url,cluster,dapp_encryption_public_key,redirect_link' && pl.searchParams.get('app_url') === ORIGIN
  && pl.searchParams.get('cluster') === 'devnet' && dec58(pl.searchParams.get('dapp_encryption_public_key')).length === 32);
check('the way back is the same page (its own query kept, no #hash) plus backd_wallet=connect',
  pl.searchParams.get('redirect_link') === `${base}/demo?app=${app.appId}&tab=pro&backd_wallet=connect`);
check('the claim and the flow token are in no link', !JSON.stringify(st.links).includes(link.claim) && !JSON.stringify(st.links).includes(st.token));
check('each start gets a fresh key', (await call('/v1/pay-phone/start', { ...own, back })).links.phantom !== st.links.phantom);
check('without the claim: refused', (await call('/v1/pay-phone/start', { reference: link.reference, claim: 'guess', back })).status === 404);
check('way back to another site than the one asking: refused', (await call('/v1/pay-phone/start', { ...own, back: 'https://evil.example/x' })).error === 'bad_back');
check('way back that is not https (or localhost): refused', (await call('/v1/pay-phone/start', { ...own, back: 'http://acme.example/x' }, { origin: 'http://acme.example' })).error === 'bad_back'
  && (await call('/v1/pay-phone/start', { ...own, back: 'javascript:alert(1)' }, { origin: null })).error === 'bad_back');
check('a made-up flow token: "started in another browser"', (await call('/v1/pay-phone/sign-link', { ...own, token: 'x'.repeat(43) })).error === 'no_phone_payment');

log('\n== B. The answers');
check('cancel at connect: "Payment cancelled", nothing else happens', (await call('/v1/pay-phone/connect', { ...own, token: st.token, answer: walletConnect(st.links.phantom, B, { cancel: true }).answer })).error === 'cancelled');
check('junk at connect: refused', (await call('/v1/pay-phone/connect', { ...own, token: st.token, answer: { phantom_encryption_public_key: enc58(nacl.randomBytes(32)), nonce: enc58(nacl.randomBytes(24)), data: enc58(nacl.randomBytes(80)) } })).error === 'bad_answer');
const wc = walletConnect(st.links.phantom, B);
const cn = await call('/v1/pay-phone/connect', { ...own, token: st.token, answer: wc.answer });
if (cn.link) {
  const { u, p, tx } = readSignLink(cn.link, wc.shared);
  const msg = K.getCompiledTransactionMessageDecoder().decode(tx.messageBytes), keys = msg.staticAccounts.map(String);
  check('connect answered with the documented signTransaction link, back to the same page', u.origin + u.pathname === 'https://phantom.com/ul/v1/signTransaction'
    && [...u.searchParams.keys()].sort().join() === 'dapp_encryption_public_key,nonce,payload,redirect_link' && u.searchParams.get('redirect_link').endsWith('&backd_wallet=sign'));
  check('the transfer: paid by the supporter\'s wallet, to the developer\'s USDC account, with this payment\'s reference, unsigned',
    keys[0] === B.address && keys.includes(String(await usdcAccountOf(devWallet))) && keys.includes(link.reference) && Object.values(tx.signatures).every(s => s === null));
  check('the wallet\'s own session goes back to it inside the encrypted payload', p.session === walletSession);
  check('Backd shows who connected, shortened', cn.name === 'Phantom' && cn.address === `${B.address.slice(0, 4)}…${B.address.slice(-4)}`);
  // a signature from another wallet
  const other = await walletSign(cn.link, wc.shared, A);
  check('a transfer signed by another wallet: refused', (await call('/v1/pay-phone/finish', { ...own, token: st.token, answer: other.answer })).error === 'bad_answer');
  // a signed payment for ANOTHER link, sent back to this flow
  const link2 = await call('/v1/pay-link', { email: 'phone@example.com', amount: '0.5' });
  const st2 = await call('/v1/pay-phone/start', { reference: link2.reference, claim: link2.claim, back });
  const wc2 = walletConnect(st2.links.phantom, B);
  const cn2 = await call('/v1/pay-phone/connect', { reference: link2.reference, claim: link2.claim, token: st2.token, answer: wc2.answer });
  const s2 = await walletSign(cn2.link, wc2.shared);
  const enc = nacl.randomBytes(24);
  const swapped = { nonce: enc58(enc), data: enc58(nacl.box.after(Buffer.from(JSON.stringify({ transaction: JSON.parse(Buffer.from(nacl.box.open.after(dec58(s2.answer.data), dec58(s2.answer.nonce), wc2.shared)).toString()).transaction })), enc, wc.shared)) };
  check('a signed payment for another link: refused (the reference must be this payment\'s)', (await call('/v1/pay-phone/finish', { ...own, token: st.token, answer: swapped })).error === 'bad_answer');
  check('cancel at approve: "Payment cancelled", the same wallet can be asked again in one tap',
    (await call('/v1/pay-phone/finish', { ...own, token: st.token, answer: { errorCode: '4001' } })).error === 'cancelled'
    && !!(await call('/v1/pay-phone/sign-link', { ...own, token: st.token })).link);
  check('another browser\'s flow token can\'t carry on this payment', (await call('/v1/pay-phone/sign-link', { ...own, token: st2.token })).error === 'no_phone_payment');
} else check('connect answered with a sign link', false, JSON.stringify(cn));

log('\n== C. Real phone browser (emulated iPhone), real devnet payment');
let pw = null;
try { pw = createRequire(import.meta.url)('playwright'); } catch {}
const errors = [];
if (!pw) log('SKIP  Playwright not installed');
else {
  _resetCounts();
  const browser = await pw.chromium.launch();
  for (const scheme of ['dark', 'light']) {
    const phone = await browser.newContext({ ...pw.devices['iPhone 13'], colorScheme: scheme });
    const p1 = await phone.newPage(); p1.on('pageerror', e => errors.push(e.message));
    await p1.goto(`${base}/demo?app=${app.appId}`);
    const w1 = p1.locator('backd-support');
    await w1.locator('button[data-act="open"]').click();
    await w1.locator('.seg button', { hasText: '$5' }).click();
    await w1.locator('#bk-custom').fill('0.5');
    await w1.locator('#bk-email').fill(`phone-${scheme}@example.com`);
    await w1.locator('form .bk-btn').click();
    await w1.locator('.wal').first().waitFor();
    await p1.waitForTimeout(400);
    shots && await p1.screenshot({ path: `${shots}/phone-${scheme}-1-wallets.png` });
    const tiles = await w1.locator('.wal').evaluateAll(as => as.map(a => [a.textContent.trim(), a.getAttribute('href')]));
    check(`${scheme}: same pay screen: Phantom and Solflare buttons, Other wallet, QR on request`,
      tiles.map(t => t[0]).join() === 'Phantom,Solflare' && await w1.locator('a[data-w="other"]').count() === 1 && await w1.locator('.qr').count() === 0);
    check(`${scheme}: the buttons now ask the wallet app to connect and come back (no in-app browser)`,
      tiles[0][1].startsWith('https://phantom.com/ul/v1/connect?') && tiles[1][1].startsWith('https://solflare.com/ul/v1/connect?') && !tiles.some(t => /browse/.test(t[1])));
    if (!onChain) { await phone.close(); continue; }

    // the wallet app connects and sends the supporter back: iPhones often open the way back in a new tab
    const c = walletConnect(tiles[0][1], B);
    const p2 = await phone.newPage(); p2.on('pageerror', e => errors.push(e.message));
    await p2.goto(returnUrl(c.u.searchParams.get('redirect_link'), c.answer));
    const w2 = p2.locator('backd-support');
    await w2.locator('.wbtn').waitFor({ timeout: 20_000 }).catch(() => {});
    await p2.waitForTimeout(400);
    shots && await p2.screenshot({ path: `${shots}/phone-${scheme}-2-approve.png` });
    const approve = await w2.locator('.wbtn').getAttribute('href').catch(() => '');
    check(`${scheme}: back from connect: the popup is open on the same payment with one "Approve in Phantom" button`,
      /Approve in Phantom/.test(await w2.locator('.wbtn').textContent().catch(() => '')) && approve.startsWith('https://phantom.com/ul/v1/signTransaction?')
      && /\$0\.5\b/.test(await w2.locator('.big').textContent()));
    check(`${scheme}: the wallet's answer is cleared from the address bar, the page's own query kept`,
      await p2.evaluate(() => location.search) === `?app=${app.appId}`);
    // the wallet app shows the payment, the supporter approves, the wallet sends them back
    const s = await walletSign(approve, c.shared);
    const p3 = await phone.newPage(); p3.on('pageerror', e => errors.push(e.message));
    await p3.goto(returnUrl(s.u.searchParams.get('redirect_link'), s.answer));
    const w3 = p3.locator('backd-support');
    await w3.locator('.wait').waitFor({ timeout: 10_000 }).catch(() => {});
    shots && await p3.screenshot({ path: `${shots}/phone-${scheme}-3-confirming.png` });
    const confirming = await w3.locator('.wait').textContent().catch(() => '');
    await w3.locator('.ok').waitFor({ timeout: 90_000 }).catch(() => {});
    await p3.waitForTimeout(700);
    shots && await p3.screenshot({ path: `${shots}/phone-${scheme}-4-done.png` });
    check(`${scheme}: back from approving: "Confirming payment", then "Thank you" once it lands on chain`,
      /Confirming payment/.test(confirming) && /Thank you/.test(await w3.locator('#bk-title').textContent().catch(() => '')));
    const token = await w3.evaluate(el => el.unlockToken);
    const acc = await fetch(base + '/v1/access', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${app.apiKey}` }, body: JSON.stringify({ unlockToken: token }) }).then(r => r.json());
    check(`${scheme}: the payment is matched to the email: the developer's server sees an active supporter`, acc.active === true && acc.email === `phone-${scheme}@example.com`);
    await w1.locator('.ok').waitFor({ timeout: 15_000 }).catch(() => {});
    check(`${scheme}: the first tab sees it too ("Thank you")`, await w1.locator('.ok').count() === 1);
    check(`${scheme}: the payment in progress is cleared once paid`, await p3.evaluate(id => localStorage.getItem(`backd:${id}:pay`), app.appId) === null);
    check(`${scheme}: the wallet is remembered on this browser (sealed on Backd's side, key here)`, /^"[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}"$/.test(await p3.evaluate(() => localStorage.getItem('backd:wallet'))));

    // next payment from this browser: Phantom goes straight to the payment (one trip)
    await w3.locator('[data-act="done"]').click();
    await p3.waitForTimeout(300);
    await w3.evaluate(el => el.open());
    await w3.locator('#bk-custom').fill('0.5'); // wallet B holds little test USDC
    await w3.locator('#bk-email').fill(`phone-${scheme}@example.com`);
    await w3.locator('form .bk-btn').click();
    await w3.locator('.wal').first().waitFor();
    const t2 = await w3.locator('.wal').evaluateAll(as => as.map(a => a.getAttribute('href')));
    check(`${scheme}: next payment: Phantom opens straight on the payment (one trip), Solflare still connects`,
      t2[0].startsWith('https://phantom.com/ul/v1/signTransaction?') && t2[1].startsWith('https://solflare.com/ul/v1/connect?'));
    if (scheme === 'dark') {
      // the supporter cancels in Phantom: back, a clear message, and Phantom can be asked again in one tap
      const redirect = new URL(t2[0]).searchParams.get('redirect_link');
      const p4 = await phone.newPage(); p4.on('pageerror', e => errors.push(e.message));
      await p4.goto(returnUrl(redirect, { errorCode: '4001', errorMessage: 'User rejected the request.' }));
      const w4 = p4.locator('backd-support');
      await w4.locator('.err').filter({ hasText: /./ }).waitFor({ timeout: 10_000 }).catch(() => {});
      await p4.waitForTimeout(400);
      shots && await p4.screenshot({ path: `${shots}/phone-dark-5-cancelled.png` });
      check('cancel in the wallet: "Payment cancelled", the buttons are back, Phantom still one trip',
        /cancelled/i.test(await w4.locator('.err').textContent()) && (await w4.locator('.wal').first().getAttribute('href')).startsWith('https://phantom.com/ul/v1/signTransaction?'));
      // a reload carries on watching the same payment
      const ref = await w4.evaluate(el => el.s.pay.reference);
      await p4.reload();
      await p4.waitForTimeout(800);
      check('a reload keeps watching the same payment (it would unlock if it lands)', await p4.locator('backd-support').evaluate(el => el.s.pay?.reference) === ref);
      // Phantom refuses the remembered connection (not a cancel): forgotten, it connects again next time
      const p5 = await phone.newPage(); p5.on('pageerror', e => errors.push(e.message));
      await p5.goto(returnUrl(redirect, { errorCode: '-32603', errorMessage: 'Session invalid' }));
      const w5 = p5.locator('backd-support');
      await w5.locator('.err').filter({ hasText: /./ }).waitFor({ timeout: 10_000 }).catch(() => {});
      check('a refused remembered wallet is forgotten: Phantom connects again', /connect again/.test(await w5.locator('.err').textContent())
        && (await w5.locator('.wal').first().getAttribute('href')).startsWith('https://phantom.com/ul/v1/connect?')
        && await p5.evaluate(() => localStorage.getItem('backd:wallet')) === null);
      // the way back opened in another browser (no payment in progress there)
      const elsewhere = await (await browser.newContext({ ...pw.devices['iPhone 13'], colorScheme: 'dark' })).newPage();
      await elsewhere.goto(returnUrl(redirect, { nonce: 'x', data: 'y' }));
      await elsewhere.locator('backd-support').locator('.err').filter({ hasText: /./ }).waitFor({ timeout: 10_000 }).catch(() => {});
      check('the way back in another browser: "started in another browser... start again here"', /another browser/.test(await elsewhere.locator('backd-support').locator('.err').textContent()));
    }
    await phone.close();
  }
  // computers: unchanged (QR code), no deeplink calls
  for (const scheme of ['dark', 'light']) {
    const desk = await (await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: scheme })).newPage();
    desk.on('pageerror', e => errors.push(e.message));
    const calls = []; desk.on('request', r => calls.push(r.url()));
    await desk.goto(`${base}/demo?app=${app.appId}`);
    const wd = desk.locator('backd-support');
    await wd.evaluate(el => el.open());
    await wd.locator('#bk-email').fill('desk@example.com');
    await wd.locator('form .bk-btn').click();
    await wd.locator('.qr svg').waitFor();
    await desk.waitForTimeout(400);
    shots && await desk.screenshot({ path: `${shots}/desk-${scheme}-pay.png` });
    check(`computer (${scheme}): the QR code as before, no wallet app links`, await wd.locator('.wal, .wbtn').count() === 0 && !calls.some(u => u.includes('/pay-phone/')));
    await desk.context().close();
  }
  check('no page errors', errors.length === 0, errors.join(' | '));
  await browser.close();
}

await srv.close();
log(`\n== Summary: ${pass} passed, ${fail} failed`);
fs.writeFileSync('test/step14-phone-pay-log.txt', out.join('\n') + '\n');
fs.existsSync(process.env.BACKD_DB) && fs.unlinkSync(process.env.BACKD_DB);
process.exit(fail ? 1 : 0);
