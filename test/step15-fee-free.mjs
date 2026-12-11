// Step 15: Support-button payments with no SOL (src/feecover.mjs). The supporter's wallet signs only the
// USDC transfer; the x402 facilitator pays the SOL network fee and sends it. Real devnet payments.
// The supporter is test wallet "supporterNoSol", which holds test USDC and NO SOL at all. The facilitator is
// the real x402 facilitator code (@x402/svm) with test wallet A as its fee payer, standing in for Coinbase's.
//   A. Building: the fee-free transfer (facilitator pays the fee, this link's memo, nothing else to sign);
//      the usual transfer is still what a wallet that can't sign-only gets; without SOL the usual one stops
//   B. Paying from a computer (API level): sign, hand over, "paid", unlock token; the supporter still has 0 SOL
//   C. Refusals: another wallet's signature, another link's payment, unsigned, used twice
//   D. Fallbacks to the usual payment: facilitator down (fast), monthly cap, switched off, developer
//      without a USDC account, facilitator refusing to send
//   E. Phone browser through the wallet app's deeplinks: the transfer to approve is fee-free; finish sends it
//   F. The real widget in a browser: a wallet with signTransaction pays with no SOL; when the facilitator is
//      down the widget falls back to the usual payment (and, with no SOL, says so)
// Needs devnet test wallets in keys/ (test money only, never committed). Each run moves
// about 0.4 test USDC developer -> no-SOL wallet -> developer, so balances barely change.
import fs from 'fs';
import { createRequire } from 'module';
process.env.BACKD_DB ??= 'db-step15.json';
process.env.BACKD_SECRET ??= 'test-secret-' + Math.random();
process.env.BACKD_QUIET = '1';
process.env.BACKD_FEE_COVER_PER_WALLET_DAY ??= '1000'; process.env.BACKD_FEE_COVER_PER_APP ??= '1000'; // the fair-share caps have their own test (step16)
delete process.env.RESEND_API_KEY; delete process.env.BACKD_EMAIL; delete process.env.VERCEL;
delete process.env.CDP_API_KEY_ID; delete process.env.CDP_API_KEY_SECRET; delete process.env.BACKD_FEE_COVER; delete process.env.BACKD_FEE_COVER_MONTHLY;
fs.existsSync(process.env.BACKD_DB) && fs.unlinkSync(process.env.BACKD_DB);
const nacl = (await import('tweetnacl')).default;
const K = await import('@solana/kit');
const { getTransferCheckedInstruction, getCreateAssociatedTokenIdempotentInstruction } = await import('@solana-program/token');
const { loadKey, ata, sendIxs } = await import('../tools/wallet-sim.mjs');
const { chain, usdcAccountOf, USDC_MINT } = await import('../src/solana.mjs');
const { registerDeveloper } = await import('../src/access.mjs');
const { startServer } = await import('../src/server.mjs');
const { _resetCounts, sql } = await import('../src/store.mjs');
const { setFacilitator, X402_NETWORK } = await import('../src/x402.mjs');
const { MEMO_PROGRAM, _coverUp, memoFor, COVERED_COMPUTE_UNITS } = await import('../src/feecover.mjs');
const { x402Facilitator } = await import('@x402/core/facilitator');
const { ExactSvmScheme: FacScheme } = await import('@x402/svm/exact/facilitator');
const { toFacilitatorSvmSigner } = await import('@x402/svm');

const out = []; const log = (...a) => { const s = a.join(' '); console.log(s); out.push(s); };
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { ok ? pass++ : fail++; log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`); };
const shots = process.env.SHOTS_DIR;
const enc58 = b => K.getBase58Decoder().decode(Uint8Array.from(b)), dec58 = s => Uint8Array.from(K.getBase58Encoder().encode(s));
const b64 = b => Buffer.from(b).toString('base64');

const dev = await loadKey('developer'), A = await loadKey('supporterA'), B = await loadKey('supporterB'), Z = await loadKey('supporterNoSol');
const devWallet = String(dev.address);
const usdc = async w => Number(await chain.tokenBalance(await usdcAccountOf(w))) / 1e6;
const sol = async w => Number(await chain.solBalance(w)) / 1e9;

// ---- the facilitator: the real x402 code, wallet A pays the fees; switchable to "down" or "refuses" ----
const fac = new x402Facilitator().register(X402_NETWORK, new FacScheme(toFacilitatorSvmSigner(A, { defaultRpcUrl: 'https://api.devnet.solana.com' })));
let mode = 'up', settles = 0;
const useFacilitator = () => { setFacilitator({
  getSupported: async () => { if (mode === 'down') throw new Error('connect ECONNREFUSED'); return fac.getSupported(); },
  verify: async (p, r) => mode === 'reject' ? { isValid: false, invalidReason: 'invalid_exact_svm_payload_transaction_simulation_failed', payer: '' } : fac.verify(p, r),
  settle: async (p, r) => { settles++; if (mode === 'refuse') return { success: false, errorReason: 'transaction_simulation_failed', transaction: '', network: X402_NETWORK }; return fac.settle(p, r); },
}); _coverUp(); };
useFacilitator();

// ---- the no-SOL supporter: top up its test USDC from the developer wallet (it never gets SOL) ----
log(`no-SOL wallet ${Z.address}: ${await usdc(Z.address)} USDC, ${await sol(Z.address)} SOL; fee payer (A) ${await sol(A.address)} SOL`);
if (await usdc(Z.address) < 0.5) {
  const from = await ata(dev.address, USDC_MINT), to = await ata(Z.address, USDC_MINT);
  await sendIxs(dev, [getCreateAssociatedTokenIdempotentInstruction({ payer: dev, ata: to, owner: Z.address, mint: USDC_MINT }),
    getTransferCheckedInstruction({ source: from, mint: USDC_MINT, destination: to, authority: dev, amount: 1_000_000n, decimals: 6 })]);
  log(`  topped up: ${await usdc(Z.address)} USDC`);
}
check('the supporter wallet holds USDC and no SOL at all', await usdc(Z.address) >= 0.5 && await sol(Z.address) === 0);

const app = await registerDeveloper({ name: 'Acme', wallet: devWallet, minUsdc: 0.01 });
const srv = await startServer({ port: 0, watchEveryMs: 0, log: () => {} }); // no background watcher, like Vercel
const base = `http://localhost:${srv.port}`;
async function call(path, body, { appId = app.appId } = {}) {
  const r = await fetch(base + path, { method: 'POST', body: JSON.stringify({ appId, ...body }), headers: { 'Content-Type': 'application/json', Origin: base } });
  return { status: r.status, ...(await r.json()) };
}
const newLink = async (amount = '0.1', email = 'nosol@example.com') => { const l = await call('/v1/pay-link', { email, amount }); return { ...l, own: { reference: l.reference, claim: l.claim } }; };
const decode = t => { const tx = K.getTransactionDecoder().decode(K.getBase64Encoder().encode(t)); return { tx, msg: K.getCompiledTransactionMessageDecoder().decode(tx.messageBytes) }; };
const sign = async (t, signer = Z) => { const { tx } = decode(t); return b64(K.getTransactionEncoder().encode(await K.partiallySignTransaction([signer.keyPair], tx))); };
const feePayer = (await fac.getSupported()).kinds.find(k => k.network === X402_NETWORK).extra.feePayer;

log('\n== A. Building');
const L1 = await newLink();
const built = await call('/v1/pay-tx', { ...L1.own, account: Z.address, covered: true });
if (built.covered) {
  const { tx, msg } = decode(built.transaction), keys = msg.staticAccounts.map(String);
  const memo = msg.instructions.find(i => keys[i.programAddressIndex] === MEMO_PROGRAM);
  check('fee-free transfer: the facilitator pays the fee (first account), the supporter is the only other signer',
    keys[0] === feePayer && built.feePayer === feePayer && msg.header.numSignerAccounts === 2 && keys[1] === Z.address);
  check('it pays the developer\'s USDC account, carries this link\'s reference as its memo, and nothing is signed yet',
    keys.includes(String(await usdcAccountOf(devWallet))) && new TextDecoder().decode(Uint8Array.from(memo?.data ?? [])) === memoFor(L1.reference) && memoFor(L1.reference).length === 16
    && Object.values(tx.signatures).every(s => s === null));
  check('only the compute budget, the USDC transfer and the memo (what x402 facilitators accept)', msg.instructions.length === 4 && !keys.includes(L1.reference));
  const sim = await chain.simulate(built.transaction);
  check('room for what a wallet adds (Phantom adds its own checks): the payment uses under 10,000 of its compute units',
    !sim.err && sim.units < 10_000 && COVERED_COMPUTE_UNITS - sim.units >= 40_000, `${sim.units} of ${COVERED_COMPUTE_UNITS}`);
} else check('pay-tx with covered:true answers the fee-free transfer', false, JSON.stringify(built));
check('a wallet that can\'t sign without sending gets the usual transfer (and, with no SOL, the usual message)',
  (await call('/v1/pay-tx', { ...L1.own, account: Z.address })).error === 'not_enough_sol' && (await call('/v1/pay-tx', { ...L1.own, account: Z.address, covered: false })).error === 'not_enough_sol');
const withSol = await call('/v1/pay-tx', { ...L1.own, account: B.address });
check('a wallet with SOL and no sign-only still gets the usual transfer, unchanged', !withSol.covered && decode(withSol.transaction).msg.staticAccounts.map(String)[0] === B.address);
check('the facilitator\'s own fee-payer wallet never gets a fee-free transfer', !(await call('/v1/pay-tx', { ...L1.own, account: A.address, covered: true })).covered);
check('paying from the app\'s own payout wallet: said plainly (never "needs SOL"), fee-free or not',
  (await call('/v1/pay-tx', { ...L1.own, account: devWallet, covered: true })).error === 'own_wallet' && (await call('/v1/pay-tx', { ...L1.own, account: devWallet })).error === 'own_wallet');
check('not enough USDC: said plainly before the wallet opens', (await call('/v1/pay-tx', { ...(await newLink('900')).own, account: Z.address, covered: true })).error === 'not_enough_usdc');

log('\n== B. Paying from a computer (real devnet payment, 0.1 test USDC)');
const devBefore = await usdc(devWallet), zBefore = await usdc(Z.address), aSolBefore = await sol(A.address);
const signed = await sign(built.transaction);
const sent = await call('/v1/pay-covered', { ...L1.own, transaction: signed });
check('signed by the supporter, handed over: sent', sent.sent === true, JSON.stringify(sent));
const st = await call('/v1/pay-status', L1.own);
check('the popup\'s check says paid and hands back the unlock token', st.status === 'paid' && !!st.unlockToken && st.email === 'nosol@example.com', JSON.stringify(st).slice(0, 120));
check('developer received exactly 0.1 USDC, straight from the supporter', Math.abs((await usdc(devWallet)) - devBefore - 0.1) < 1e-9 && Math.abs(zBefore - (await usdc(Z.address)) - 0.1) < 1e-9);
check('the supporter still has 0 SOL: the fee was paid by the facilitator', await sol(Z.address) === 0 && (await sol(A.address)) < aSolBefore);
const row = (await sql('select * from payments where reference = $1', [L1.reference]))[0];
check('recorded under this payment link, marked fee-free', row?.via === 'feecover' && !!row?.signature);
log(`  transaction: https://explorer.solana.com/tx/${row?.signature}?cluster=devnet`);
check('the same signed payment again: refused (the link is paid)', (await call('/v1/pay-covered', { ...L1.own, transaction: signed })).error === 'not_pending');

log('\n== C. Refusals (nothing reaches the facilitator)');
const before = settles;
const L2 = await newLink(), b2 = await call('/v1/pay-tx', { ...L2.own, account: Z.address, covered: true });
const forged = (() => { const { tx } = decode(b2.transaction); return b64(K.getTransactionEncoder().encode({ ...tx, signatures: { ...tx.signatures, [Z.address]: nacl.randomBytes(64) } })); })();
check('a forged signature: refused', (await call('/v1/pay-covered', { ...L2.own, transaction: forged })).error === 'bad_payment');
check('unsigned: refused', (await call('/v1/pay-covered', { ...L2.own, transaction: b2.transaction })).error === 'bad_payment');
const L3 = await newLink(), b3 = await call('/v1/pay-tx', { ...L3.own, account: Z.address, covered: true });
if (!b3.transaction) log('  pay-tx said: ' + JSON.stringify(b3));
check('a signed payment for another link: refused (memo must be this link\'s)', (await call('/v1/pay-covered', { ...L2.own, transaction: await sign(b3.transaction) })).error === 'bad_payment');
check('junk: refused', (await call('/v1/pay-covered', { ...L2.own, transaction: 'AAAA' })).error === 'bad_payment');
check('without the claim on someone else\'s link: unknown', (await call('/v1/pay-covered', { reference: L2.reference, claim: 'guess', transaction: await sign(b2.transaction) })).status === 404);
check('none of these reached the facilitator', settles === before);

log('\n== D. Fallbacks to the usual payment');
mode = 'down'; useFacilitator();
let t0 = Date.now(); const down = await call('/v1/pay-tx', { ...L2.own, account: B.address, covered: true });
check('facilitator down: the usual transfer, quickly', !down.covered && !!down.transaction && Date.now() - t0 < 8000, `${Date.now() - t0} ms`);
t0 = Date.now(); await call('/v1/pay-tx', { ...L2.own, account: B.address, covered: true });
check('and the next one does not wait on it again', Date.now() - t0 < 3000, `${Date.now() - t0} ms`);
mode = 'up'; useFacilitator();
const h = await (await fetch(base + '/health')).json();
check('/health says who pays supporters\' fees', /x402/.test(h.supporterFees), h.supporterFees);
process.env.BACKD_FEE_COVER_MONTHLY = '0';
check('monthly cap reached: the usual transfer', !(await call('/v1/pay-tx', { ...L2.own, account: B.address, covered: true })).covered);
delete process.env.BACKD_FEE_COVER_MONTHLY;
process.env.BACKD_FEE_COVER = 'off';
check('switched off (BACKD_FEE_COVER=off): the usual transfer', !(await call('/v1/pay-tx', { ...L2.own, account: B.address, covered: true })).covered);
delete process.env.BACKD_FEE_COVER;
check('back on: fee-free again', (await call('/v1/pay-tx', { ...L2.own, account: B.address, covered: true })).covered === true);
const fresh = await K.generateKeyPairSigner();
const app2 = await registerDeveloper({ name: 'New dev', wallet: String(fresh.address), minUsdc: 0.01 });
const L4 = await call('/v1/pay-link', { email: 'nosol@example.com', amount: '0.1' }, { appId: app2.appId });
check('developer without a USDC account yet: the usual transfer (it creates the account)',
  !(await call('/v1/pay-tx', { reference: L4.reference, claim: L4.claim, account: B.address, covered: true }, { appId: app2.appId })).covered);
mode = 'refuse';
const L5 = await newLink(), b5 = await call('/v1/pay-tx', { ...L5.own, account: Z.address, covered: true });
const zHas = await usdc(Z.address);
const refused = await call('/v1/pay-covered', { ...L5.own, transaction: await sign(b5.transaction) });
check('facilitator refuses to send: 503 cover_unavailable, nothing paid', refused.status === 503 && refused.error === 'cover_unavailable' && await usdc(Z.address) === zHas && (await call('/v1/pay-status', L5.own)).status === 'pending');
mode = 'reject'; useFacilitator();
const L6 = await newLink(), b6 = await call('/v1/pay-tx', { ...L6.own, account: Z.address, covered: true });
const rj = await call('/v1/pay-covered', { ...L6.own, transaction: await sign(b6.transaction) });
check('facilitator refuses the payment itself: "didn\'t go through, nothing was paid, approve once more", and the fee-free way stays on',
  rj.error === 'cover_refused' && /Nothing was paid/.test(rj.message) && (await call('/v1/pay-tx', { ...L6.own, account: Z.address, covered: true })).covered === true, rj.error);
mode = 'up'; useFacilitator();

log('\n== E. Phone browser through the wallet app (real devnet payment, 0.1 test USDC)');
const walletSession = 'phantom-session-' + Math.random().toString(36).slice(2);
function walletConnect(link, w) {
  const u = new URL(link), keys = nacl.box.keyPair();
  const shared = nacl.box.before(dec58(u.searchParams.get('dapp_encryption_public_key')), keys.secretKey), nonce = nacl.randomBytes(24);
  const data = nacl.box.after(Buffer.from(JSON.stringify({ public_key: w.address, session: walletSession })), nonce, shared);
  return { shared, answer: { phantom_encryption_public_key: enc58(keys.publicKey), nonce: enc58(nonce), data: enc58(data) } };
}
async function walletSign(link, shared, signer = Z) {
  const u = new URL(link);
  const p = JSON.parse(Buffer.from(nacl.box.open.after(dec58(u.searchParams.get('payload')), dec58(u.searchParams.get('nonce')), shared)).toString('utf8'));
  const tx = K.getTransactionDecoder().decode(dec58(p.transaction));
  const signedTx = signer === Z ? await K.partiallySignTransaction([signer.keyPair], tx)
    : { ...tx, signatures: { ...tx.signatures, [Z.address]: await K.signBytes(signer.keyPair.privateKey, tx.messageBytes) } };
  const nonce = nacl.randomBytes(24);
  const data = nacl.box.after(Buffer.from(JSON.stringify({ transaction: enc58(K.getTransactionEncoder().encode(signedTx)) })), nonce, shared);
  return { tx, answer: { nonce: enc58(nonce), data: enc58(data) } };
}
const P = await newLink('0.1', 'phone-nosol@example.com');
const ps = await call('/v1/pay-phone/start', { ...P.own, back: `${base}/demo?app=${app.appId}` });
const wc = walletConnect(ps.links.phantom, Z);
const cn = await call('/v1/pay-phone/connect', { ...P.own, token: ps.token, answer: wc.answer });
if (cn.link) {
  const other = await walletSign(cn.link, wc.shared, A);
  const keys = K.getCompiledTransactionMessageDecoder().decode(other.tx.messageBytes).staticAccounts.map(String);
  check('the payment Phantom is asked to approve is fee-free (facilitator pays the fee)', keys[0] === feePayer && keys[1] === Z.address);
  check('signed by another wallet: refused', (await call('/v1/pay-phone/finish', { ...P.own, token: ps.token, answer: other.answer })).error === 'bad_answer'
    || (await call('/v1/pay-phone/finish', { ...P.own, token: ps.token, answer: other.answer })).error === 'bad_payment');
  const fresh2 = await call('/v1/pay-phone/sign-link', { ...P.own, token: ps.token });
  const ok = await walletSign(fresh2.link, wc.shared);
  const fin = await call('/v1/pay-phone/finish', { ...P.own, token: ps.token, answer: ok.answer });
  check('approved in the wallet app, back in the browser: sent, wallet remembered for next time', fin.sent === true && !!fin.remembered, JSON.stringify(fin).slice(0, 120));
  check('paid, unlock token, and still 0 SOL', (await call('/v1/pay-status', P.own)).status === 'paid' && await sol(Z.address) === 0);
} else check('connect answered with a sign link', false, JSON.stringify(cn));
{
  const O = await newLink('0.1', 'phone-own@example.com');
  const os = await call('/v1/pay-phone/start', { ...O.own, back: `${base}/demo?app=${app.appId}` });
  const oc = await call('/v1/pay-phone/connect', { ...O.own, token: os.token, answer: walletConnect(os.links.phantom, dev).answer });
  check('phone: connecting the app\'s own payout wallet says so plainly', oc.error === 'own_wallet' && /different wallet/.test(oc.message ?? ''), oc.error);
}
// facilitator refusing at the phone's finish: the next approval is the usual payment
{
  mode = 'refuse';
  const Q = await newLink('0.1', 'phone-nosol@example.com');
  const qs = await call('/v1/pay-phone/start', { ...Q.own, back: `${base}/demo?app=${app.appId}` });
  const qc = walletConnect(qs.links.phantom, B); // B has a little SOL, so its usual payment can be built
  const qn = await call('/v1/pay-phone/connect', { ...Q.own, token: qs.token, answer: qc.answer });
  const u = new URL(qn.link);
  const p = JSON.parse(Buffer.from(nacl.box.open.after(dec58(u.searchParams.get('payload')), dec58(u.searchParams.get('nonce')), qc.shared)).toString('utf8'));
  const tx = K.getTransactionDecoder().decode(dec58(p.transaction)), signedTx = await K.partiallySignTransaction([B.keyPair], tx), nonce = nacl.randomBytes(24);
  const ans = { nonce: enc58(nonce), data: enc58(nacl.box.after(Buffer.from(JSON.stringify({ transaction: enc58(K.getTransactionEncoder().encode(signedTx)) })), nonce, qc.shared)) };
  const r = await call('/v1/pay-phone/finish', { ...Q.own, token: qs.token, answer: ans });
  mode = 'up'; useFacilitator();
  const again = await call('/v1/pay-phone/sign-link', { ...Q.own, token: qs.token });
  const u2 = new URL(again.link);
  const p2 = JSON.parse(Buffer.from(nacl.box.open.after(dec58(u2.searchParams.get('payload')), dec58(u2.searchParams.get('nonce')), qc.shared)).toString('utf8'));
  const k2 = K.getCompiledTransactionMessageDecoder().decode(K.getTransactionDecoder().decode(dec58(p2.transaction)).messageBytes).staticAccounts.map(String);
  check('phone: facilitator refuses -> "nothing was paid", and the next approval is the usual payment', r.error === 'cover_unavailable' && k2[0] === B.address, `${r.error} ${k2[0]}`);
}

log('\n== F. The real widget in a browser');
let pw = null;
try { pw = createRequire(import.meta.url)('playwright'); } catch {}
const errors = [];
if (!pw) log('SKIP  Playwright not installed');
else {
  _resetCounts();
  const browser = await pw.chromium.launch();
  // A Wallet Standard wallet (as Phantom, Solflare, Backpack are) holding the no-SOL test wallet. It can sign
  // without sending (solana:signTransaction) and sign and send (which, with no SOL, fails on chain).
  const walletCtx = async (opts) => {
    const ctx = await browser.newContext(opts);
    await ctx.exposeBinding('__sign', async (_, t) => sign(t));
    await ctx.exposeBinding('__send', async () => { throw new Error('Insufficient SOL for the network fee'); });
    await ctx.addInitScript(addr => {
      const account = { address: addr, publicKey: new Uint8Array(32), chains: ['solana:devnet'], features: ['solana:signAndSendTransaction', 'solana:signTransaction'] };
      const fromB64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0)), toB64 = b => btoa(String.fromCharCode(...b));
      const calls = window.__walletCalls = [];
      const wallet = { version: '1.0.0', name: 'Test Wallet', icon: 'data:image/svg+xml;base64,PHN2Zy8+', chains: ['solana:devnet'], accounts: [],
        features: {
          'standard:connect': { version: '1.0.0', connect: async () => { wallet.accounts = [account]; return { accounts: [account] }; } },
          'standard:events': { version: '1.0.0', on: () => () => {} },
          'solana:signTransaction': { version: '1.0.0', supportedTransactionVersions: ['legacy', 0],
            signTransaction: async (...inputs) => Promise.all(inputs.map(async i => { calls.push('signTransaction'); return { signedTransaction: fromB64(await window.__sign(toB64(i.transaction))) }; })) },
          'solana:signAndSendTransaction': { version: '1.0.0', supportedTransactionVersions: ['legacy', 0],
            signAndSendTransaction: async (...inputs) => Promise.all(inputs.map(async () => { calls.push('signAndSendTransaction'); await window.__send(); })) } } };
      const register = api => api.register(wallet);
      window.addEventListener('wallet-standard:app-ready', e => register(e.detail));
      window.dispatchEvent(new CustomEvent('wallet-standard:register-wallet', { detail: register }));
    }, Z.address);
    return ctx;
  };
  const payOnce = async (page, email) => {
    const w = page.locator('backd-support');
    await w.locator('button[data-act="open"]').click();
    await w.locator('#bk-custom').fill('0.1');
    await w.locator('#bk-email').fill(email);
    await w.locator('form .bk-btn').click();
    await w.locator('[data-act="pay-wallet"]').waitFor();
    await w.locator('[data-act="pay-wallet"]').click();
    return w;
  };
  for (const [label, opts] of [['computer, dark', { viewport: { width: 1280, height: 800 }, colorScheme: 'dark' }], ['phone with a wallet browser, light', { ...pw.devices['iPhone 13'], colorScheme: 'light' }]]) {
    const ctx = await walletCtx(opts), page = await ctx.newPage(); page.on('pageerror', e => errors.push(e.message));
    await page.goto(`${base}/demo?app=${app.appId}`);
    const w = await payOnce(page, `widget-${label.split(',')[0].replace(/\W/g, '')}@example.com`);
    await w.locator('h2', { hasText: 'Thank you' }).waitFor({ timeout: 90_000 }).catch(() => {});
    const calls = await page.evaluate(() => window.__walletCalls);
    check(`${label}: a wallet with no SOL pays, "Thank you"; the wallet only signed (never sent)`, await w.locator('h2', { hasText: 'Thank you' }).count() === 1 && calls.join() === 'signTransaction', calls.join());
    shots && await page.screenshot({ path: `${shots}/${label.replace(/\W+/g, '-')}-thanks.png` });
    await ctx.close();
  }
  // facilitator refuses: the widget asks the wallet once more for the usual payment; with no SOL that fails, said plainly
  mode = 'refuse';
  const ctx = await walletCtx({ viewport: { width: 1280, height: 800 }, colorScheme: 'dark' }), page = await ctx.newPage(); page.on('pageerror', e => errors.push(e.message));
  await page.goto(`${base}/demo?app=${app.appId}`);
  const w = await payOnce(page, 'widget-fallback@example.com');
  await w.locator('.err', { hasText: 'SOL' }).first().waitFor({ timeout: 30_000 }).catch(() => {});
  const calls = await page.evaluate(() => window.__walletCalls);
  const msg = (await w.locator('.err', { hasText: 'SOL' }).first().textContent().catch(() => '')) ?? '';
  check('facilitator refuses: the widget falls back to the usual payment, which with no SOL stops before the wallet is asked again, said plainly',
    calls.join() === 'signTransaction' && /needs a little SOL/i.test(msg), `${calls.join()} | ${msg.trim().slice(0, 80)}`);
  shots && await page.screenshot({ path: `${shots}/fallback-no-sol.png` });
  mode = 'up';
  await browser.close();
}
check('no page errors', errors.length === 0, errors.join('; '));

await srv.close();
log(`\n${pass} passed, ${fail} failed`);
log(`after: developer ${await usdc(devWallet)} USDC; no-SOL wallet ${await usdc(Z.address)} USDC, ${await sol(Z.address)} SOL; fee payer A ${await sol(A.address)} SOL`);
fs.writeFileSync('test/step15-fee-free-log.txt', out.join('\n') + '\n');
fs.existsSync(process.env.BACKD_DB) && fs.unlinkSync(process.env.BACKD_DB);
process.exit(fail ? 1 : 0);
