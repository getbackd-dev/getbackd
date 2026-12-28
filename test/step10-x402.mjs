// Step 10: the agent payment door (x402) at /api/x402/support and the paid backd_support_app tool.
// Offline by default: the facilitator and Solana are fakes, so no devnet USDC is spent.
//   A. A request with no payment gets a 402 that says: this many USDC, Backd's USDC mint, Solana,
//      paid to the developer's own wallet. The email never goes into the address shown to the facilitator.
//   B. Untrusted input: unknown app, bad email, bad amount, below the app's minimum, huge or broken
//      payment headers, x402 version 1, a payment for another wallet or amount: all refused
//   C. A good payment: Backd re-checks the transaction on chain, the email becomes an active supporter
//      for 30 days (the existing access check answers yes), and the same transaction can't be used twice
//   D. If the chain doesn't show the developer receiving the price, no access, whatever the facilitator says
//   E. Per-caller limit on the route; the MCP tool answers "payment required" then pays the same way
// With --devnet: a real payment on Solana devnet. A test wallet acts as the agent (real @x402/fetch
// client), another test wallet acts as the facilitator (the real x402 facilitator code), and the
// developer test wallet receives 1 fake USDC.
import fs from 'fs';
import os from 'os';
import path from 'path';
const DEVNET = process.argv.includes('--devnet');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backd-x402-'));
process.env.BACKD_DB = path.join(dir, 'db.json');
process.env.BACKD_SECRET = 'test-secret-' + Math.random();
delete process.env.VERCEL; delete process.env.RAILWAY_ENVIRONMENT;

const { chain, USDC_MINT, usdcAccountOf } = await import('../src/solana.mjs');
const { generateKeyPairSigner } = await import('@solana/kit');
const { startServer } = await import('../src/server.mjs');
const { setFacilitator, X402_NETWORK, X402_PER_HOUR } = await import('../src/x402.mjs');
const { registerDeveloper } = await import('../src/access.mjs');
const { supporterStatus } = await import('../src/matching.mjs');
const { _resetCounts } = await import('../src/store.mjs');
const { snapshot: db } = await import('./_records.mjs');
const { encodePaymentSignatureHeader, decodePaymentRequiredHeader } = await import('@x402/core/http');
const { Client, StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client');

const out = []; const log = (...a) => { const s = a.join(' '); console.log(s); out.push(s); };
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { ok ? pass++ : fail++; log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`); };
const logged = [];
const srv = await startServer({ port: 0, watchEveryMs: 0, log: (...a) => logged.push(a.join(' ')) });
const base = `http://localhost:${srv.port}`;
const url = q => `${base}/api/x402/support?${new URLSearchParams(q)}`;
const EMAIL = 'agent.person@example.com';

if (!DEVNET) {
  // ---------- fakes ----------
  const feePayer = (await generateKeyPairSigner()).address;
  let settled = 0, facilitatorSaw = [];
  let nextSig = () => 'sig' + Math.random().toString(36).slice(2).padEnd(60, 'x');
  let settleSig = null, settleMode = null, verifyMode = null;
  setFacilitator({
    getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: 'exact', network: X402_NETWORK, extra: { feePayer } }], extensions: [], signers: {} }),
    verify: async (p, r) => { facilitatorSaw.push(JSON.stringify({ p, r })); if (verifyMode) return verifyMode(); return { isValid: true, payer: 'AgentWa11et' }; },
    settle: async (p, r) => { settled++; facilitatorSaw.push(JSON.stringify({ p, r })); if (settleMode) return settleMode(r);
      return { success: true, transaction: settleSig, network: r.network, payer: 'AgentWa11et' }; },
  });
  // fake chain: a transaction where the developer's USDC account went up by `micro`
  const txs = {};
  chain.accountOwner = async () => null;
  chain.signaturesFor = async addr => Object.keys(txs).reverse().filter(k => txs[k].accountKeys.includes(String(addr))).map(signature => ({ signature, err: null }));
  chain.getTransaction = async sig => txs[sig] ?? null;
  let currentAgentSig = () => null;
  const fakeTx = async (sig, wallet, micro, mint = String(USDC_MINT), agentSig = currentAgentSig()) => {
    const ata = String(await usdcAccountOf(wallet));
    txs[sig] = { err: null, blockTime: Math.floor(Date.now() / 1000), accountKeys: ['AgentWa11et', ata], signatures: [sig, agentSig],
      preTokenBalances: [{ accountIndex: 1, mint, amount: '0' }], postTokenBalances: [{ accountIndex: 1, mint, amount: String(micro) }] };
  };

  const wallet = (await generateKeyPairSigner()).address;
  const { appId } = await registerDeveloper({ name: 'Agent Demo', wallet, minUsdc: 1 });
  const otherWallet = (await generateKeyPairSigner()).address;

  log('== A. 402 with the price');
  let r = await fetch(url({ app: appId, email: EMAIL, amount: '5' }));
  const pr = r.status === 402 ? decodePaymentRequiredHeader(r.headers.get('payment-required')) : null;
  const body = await r.json();
  const a = pr?.accepts?.[0] ?? {};
  check('No payment -> 402 with a PAYMENT-REQUIRED header', r.status === 402 && !!pr, String(r.status));
  check('x402 version 2, scheme exact, Solana devnet', pr?.x402Version === 2 && a.scheme === 'exact' && a.network === 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1');
  check('Pays the developer\'s own wallet', a.payTo === wallet);
  check('Exactly the named price, in Backd\'s USDC', a.amount === '5000000' && a.asset === String(USDC_MINT), `${a.amount} ${a.asset}`);
  check('Facilitator\'s fee payer passed on (Backd pays no fees, signs nothing)', a.extra?.feePayer === feePayer);
  check('Body carries the same answer, says payments are final', body.accepts?.[0]?.payTo === wallet && /final/i.test(body.resource?.description ?? ''));
  check('Email is not in the address the facilitator sees', !JSON.stringify(pr).includes(EMAIL) && !JSON.stringify(pr).includes('example.com'));
  check('CORS: agents in browsers can read the payment headers', /PAYMENT-REQUIRED/.test(r.headers.get('access-control-expose-headers') ?? ''));
  r = await fetch(base + '/api/x402/support', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ app: appId, email: EMAIL, amount: 2.5 }) });
  check('POST with a JSON body works the same', r.status === 402 && decodePaymentRequiredHeader(r.headers.get('payment-required')).accepts[0].amount === '2500000');
  check('Nothing paid, nothing recorded', settled === 0 && !(await supporterStatus(EMAIL, appId)).active);

  r = await fetch(url({ app: appId }));
  const door = await r.json();
  check('App id alone -> the app\'s door explained (name, minimum, how to pay, confirm first)', r.status === 200 && door.name === 'Agent Demo' && door.minAmount === 1 && /confirm/.test(door.howToSupport) && door.accepts === 'x402', JSON.stringify(door).slice(0, 100));
  check('Door shows nothing private (no key, no supporters)', !/apiKey|supporters/.test(JSON.stringify(door)));

  log('== B. Untrusted input');
  const st = async q => (await fetch(url(q))).status;
  const err = async q => (await (await fetch(url(q))).json()).error;
  check('Unknown app -> 404', await st({ app: 'app_0000000000000000', email: EMAIL, amount: '5' }) === 404);
  check('Odd app ids (__proto__) -> 404', await st({ app: '__proto__', email: EMAIL, amount: '5' }) === 404);
  check('Bad email -> 400', await err({ app: appId, email: 'nope', amount: '5' }) === 'bad_email');
  for (const amt of ['', '0', '-1', 'abc', '1e3', '5.1234567', '1000.01', '99999999'])
    check(`Bad amount "${amt}" -> refused`, await err({ app: appId, email: EMAIL, amount: amt }) === 'bad_amount');
  check('Below the app minimum ($1) -> refused', await err({ app: appId, email: EMAIL, amount: '0.5' }) === 'below_minimum');
  check('Other methods refused', (await fetch(url({ app: appId }), { method: 'PUT' })).status === 405);
  // A real partially signed Solana transaction (the agent's signature only), like an x402 client sends.
  const kit = await import('@solana/kit');
  const agentKey = await generateKeyPairSigner();
  const signedTx = async () => {
    const memo = { programAddress: kit.address('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr'), accounts: [{ address: agentKey.address, role: kit.AccountRole.READONLY_SIGNER, signer: agentKey }], data: new TextEncoder().encode(Math.random().toString(36)) };
    const msg = kit.pipe(kit.createTransactionMessage({ version: 0 }), m => kit.setTransactionMessageFeePayer(kit.address(feePayer), m),
      m => kit.setTransactionMessageLifetimeUsingBlockhash({ blockhash: kit.blockhash('EZ3rST5dvHmbanh75jc4PuLfV96vp9fEYBVeNk4FfM1k'), lastValidBlockHeight: 1n }, m),
      m => kit.appendTransactionMessageInstruction(memo, m));
    const tx = await kit.partiallySignTransactionMessageWithSigners(msg);
    return { b64: kit.getBase64EncodedWireTransaction(tx), agentSig: kit.getBase58Decoder().decode(tx.signatures[agentKey.address]) };
  };
  let lastTx = await signedTx();
  currentAgentSig = () => lastTx.agentSig;
  const pay = async (q, payload, raw) => fetch(url(q), { headers: { 'PAYMENT-SIGNATURE': raw ?? encodePaymentSignatureHeader(payload) } });
  for (const n of [17000, 9000]) { // Node refuses headers over 16 KB itself (431); Backd caps the payment lower
    const s3 = (await pay({ app: appId, email: EMAIL, amount: '5' }, null, 'A'.repeat(n)).catch(() => ({ status: 431 }))).status;
    check(`Huge payment header (${n} bytes) -> refused`, (s3 === 413 || s3 === 431) && settled === 0, String(s3));
  }
  r = await pay({ app: appId, email: EMAIL, amount: '5' }, null, 'not-base64-json!!');
  check('Broken payment header -> 402 again, nothing settled', r.status === 402 && settled === 0);
  const payload = (accepted, v = 2) => ({ x402Version: v, resource: { url: 'x' }, accepted, payload: { transaction: lastTx.b64 } });
  const fresh = async () => { lastTx = await signedTx(); };
  r = await pay({ app: appId, email: EMAIL, amount: '5' }, payload(a, 1));
  check('x402 version 1 payment -> refused', r.status === 402 && settled === 0);
  r = await pay({ app: appId, email: EMAIL, amount: '5' }, payload({ ...a, payTo: otherWallet }));
  check('Payment to another wallet -> refused before the facilitator settles', r.status === 402 && settled === 0);
  r = await pay({ app: appId, email: EMAIL, amount: '5' }, payload({ ...a, amount: '1000000' }));
  check('Payment for less than the named price -> refused', r.status === 402 && settled === 0);
  r = await pay({ app: appId, email: EMAIL, amount: '5' }, payload({ ...a, asset: 'So11111111111111111111111111111111111111112' }));
  check('Payment in another token -> refused', r.status === 402 && settled === 0);

  log('== C. A good payment');
  settleSig = nextSig(); await fakeTx(settleSig, wallet, 5_000_000);
  r = await pay({ app: appId, email: EMAIL, amount: '5' }, payload(a));
  const okBody = await r.json();
  check('Paid -> 200, supporter: true', r.status === 200 && okBody.supporter === true, JSON.stringify(okBody).slice(0, 120));
  check('PAYMENT-RESPONSE header carries the transaction', !!r.headers.get('payment-response') && okBody.transaction === settleSig);
  const days = (new Date(okBody.activeUntil) - Date.now()) / 864e5;
  check('Active for 30 days', days > 29.9 && days <= 30.01, days.toFixed(2));
  check('Existing access check says active (unchanged code path)', (await supporterStatus(EMAIL, appId)).active);
  check('Other apps unaffected', !(await supporterStatus(EMAIL, 'app_ffffffffffffffff')).active);
  const pRec = (await db()).payments[settleSig];
  check('Payment recorded once, marked x402, right amount', pRec?.via === 'x402' && pRec.amountUsdc === 5 && pRec.app === appId);
  check('The email never reached the facilitator', !facilitatorSaw.some(s => s.includes(EMAIL)));
  r = await pay({ app: appId, email: 'someone.else@example.com', amount: '5' }, payload(a));
  check('Same transaction for another email -> 409', r.status === 409);
  check('No email in server logs', !logged.some(l => l.includes('example.com')));

  log('== D. The chain has the last word');
  settleSig = nextSig(); await fakeTx(settleSig, wallet, 1_000_000);  // facilitator says yes, chain shows only $1
  r = await pay({ app: appId, email: 'short@example.com', amount: '5' }, payload(a));
  check('Chain shows less than the price -> no access', r.status === 502 && !(await supporterStatus('short@example.com', appId)).active);
  settleSig = nextSig(); await fakeTx(settleSig, otherWallet, 5_000_000); // money went somewhere else
  r = await pay({ app: appId, email: 'elsewhere@example.com', amount: '5' }, payload(a));
  check('Chain shows the money went elsewhere -> no access', r.status === 502 && !(await supporterStatus('elsewhere@example.com', appId)).active);
  settleSig = nextSig(); await fakeTx(settleSig, wallet, 5_000_000, 'FakeMint1111111111111111111111111111111111');
  r = await pay({ app: appId, email: 'fakemint@example.com', amount: '5' }, payload(a));
  check('Chain shows a fake token -> no access', r.status === 502 && !(await supporterStatus('fakemint@example.com', appId)).active);

  settleSig = nextSig(); // facilitator sent it, Solana hasn't shown it yet
  r = await pay({ app: appId, email: 'slow@example.com', amount: '5' }, payload(a));
  const slow = await r.json();
  check('Sent but not yet on chain -> 202 pending, claim kept', r.status === 202 && slow.pending && slow.transaction === settleSig);
  check('Someone else quoting that transaction -> 404', (await fetch(url({ app: appId, email: 'thief@example.com', amount: '5', transaction: settleSig }))).status === 404);
  await fakeTx(settleSig, wallet, 5_000_000);
  r = await fetch(url({ app: appId, email: 'slow@example.com', amount: '5', transaction: settleSig }));
  check('Agent asks again with transaction= -> supporter', r.status === 200 && (await r.json()).supporter && (await supporterStatus('slow@example.com', appId)).active);
  check('Unknown transaction -> 404', (await fetch(url({ app: appId, email: 'slow@example.com', amount: '5', transaction: 'nope' }))).status === 404);
  settleSig = nextSig();
  await pay({ app: appId, email: 'sweep@example.com', amount: '5' }, payload(a));
  await fakeTx(settleSig, wallet, 5_000_000);
  const { sweepPending } = await import('../src/x402.mjs'); await sweepPending();
  check('Daily sweep finishes a waiting claim', (await supporterStatus('sweep@example.com', appId)).active && !Object.keys((await db()).x402pending).length);

  log('== D2. When the facilitator lies, stalls or is down');
  const { SettleError } = await import('@x402/core/types');
  await fresh(); settleSig = nextSig(); await fakeTx(settleSig, wallet, 5_000_000, String(USDC_MINT), 'SomeoneElsesSignature1111111111111111111111');
  r = await pay({ app: appId, email: 'liar@example.com', amount: '5' }, payload(a));
  check('Facilitator points at someone else\'s real payment to the developer -> no access', r.status === 502 && !(await supporterStatus('liar@example.com', appId)).active, String(r.status));
  await fresh(); settleSig = nextSig(); settleMode = req => ({ success: false, errorReason: 'settlement_pending', transaction: settleSig, network: req.network });
  r = await pay({ app: appId, email: 'pending@example.com', amount: '5' }, payload(a));
  const pend = await r.json();
  check('Facilitator says "settlement_pending" -> 202 "do not pay again", not a new 402', r.status === 202 && pend.pending && /not pay again/i.test(pend.message), `${r.status} ${JSON.stringify(pend).slice(0, 80)}`);
  await fakeTx(settleSig, wallet, 5_000_000);
  r = await fetch(url({ app: appId, email: 'pending@example.com', amount: '5', transaction: settleSig }));
  check('...and asking again with transaction= finishes it', r.status === 200 && (await supporterStatus('pending@example.com', appId)).active);
  await fresh(); settleMode = req => { throw new SettleError(400, { success: false, errorReason: 'insufficient_funds', transaction: '', network: req.network }); };
  r = await pay({ app: appId, email: 'broke@example.com', amount: '5' }, payload(a));
  const pres = r.headers.get('payment-response');
  check('Facilitator refuses to settle (HTTP error) -> 402 with a failed PAYMENT-RESPONSE, not a 500', r.status === 402 && !!pres && JSON.parse(Buffer.from(pres, 'base64').toString()).success === false, String(r.status));
  await fresh(); settleMode = () => { throw new Error('Facilitator settle request timed out after 20000ms'); };
  r = await pay({ app: appId, email: 'lost@example.com', amount: '5' }, payload(a));
  const lost = await r.json();
  check('Settle times out -> 202 "do not pay again", claim kept', r.status === 202 && /not pay again/i.test(lost.message) && Object.keys((await db()).x402lost ?? {}).includes(lastTx.agentSig), `${r.status}`);
  const before = settled; settleMode = null;
  const lostSig = nextSig(); await fakeTx(lostSig, wallet, 5_000_000);  // it did land after all
  r = await pay({ app: appId, email: 'lost@example.com', amount: '5' }, payload(a));
  const found = await r.json();
  check('Same payment again -> found on chain by the agent\'s signature, supporter, not sent twice', r.status === 200 && found.transaction === lostSig && settled === before && (await supporterStatus('lost@example.com', appId)).active, `${r.status} ${found.transaction === lostSig}`);
  await fresh(); settleMode = () => { throw new Error('fetch failed'); };
  await pay({ app: appId, email: 'neverlanded@example.com', amount: '5' }, payload(a));
  settleMode = null; settleSig = nextSig(); const settledBefore = settled;
  r = await pay({ app: appId, email: 'neverlanded@example.com', amount: '5' }, payload(a));
  check('Lost payment not on chain yet -> still 202, nothing re-sent', r.status === 202 && settled === settledBefore && !(await supporterStatus('neverlanded@example.com', appId)).active);
  const { _travel, _resetClock } = await import('../src/store.mjs'); const { LOST_GIVE_UP_MS } = await import('../src/x402.mjs');
  _travel(LOST_GIVE_UP_MS + 60e3);
  r = await pay({ app: appId, email: 'neverlanded@example.com', amount: '5' }, payload(a));
  check('Long after (it can no longer land) -> claim dropped, the facilitator judges it again', settled === settledBefore + 1 && !Object.keys((await db()).x402lost ?? {}).includes(lastTx.agentSig), String(r.status));
  _resetClock();
  await fresh(); settleSig = nextSig(); await fakeTx(settleSig, wallet, 5_000_000);
  settleMode = async req => { await new Promise(res => setTimeout(res, 400)); return { success: true, transaction: settleSig, network: req.network, payer: 'AgentWa11et' }; };
  const beforeDup = settled;
  const [d1, d2] = await Promise.all([pay({ app: appId, email: 'dup1@example.com', amount: '5' }, payload(a)), pay({ app: appId, email: 'dup2@example.com', amount: '5' }, payload(a))]);
  const okCount = [d1, d2].filter(x => x.status === 200).length;
  check('Same signed payment sent twice at once -> settled once, one email only', okCount === 1 && [d1.status, d2.status].includes(409) && settled - beforeDup === 1, `${d1.status} ${d2.status}`);
  settleMode = null;
  await fresh(); verifyMode = () => { throw new Error('fetch failed'); };
  r = await pay({ app: appId, email: 'down@example.com', amount: '5' }, payload(a));
  check('Facilitator down -> 503 "nothing was charged", not a 500', r.status === 503 && /nothing was charged/i.test((await r.json()).message));
  verifyMode = null;
  check('Still no email in server logs', !logged.some(l => l.includes('example.com')));

  log('== E. MCP tool and limits');
  const c = new Client({ name: 'agent', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp')));
  const tools = (await c.listTools()).tools;
  const t = tools.find(x => x.name === 'backd_support_app');
  check('backd_support_app listed, says to confirm with the person and that payments are final', !!t && /confirm/i.test(t.description) && /final/i.test(t.description));
  let res = await c.callTool({ name: 'backd_support_app', arguments: { app_id: appId, email: 'mcp@example.com', amount: 3 } });
  const prM = res.structuredContent;
  check('First call -> "payment required" (x402 MCP shape)', res.isError === true && prM?.x402Version === 2 && prM.accepts[0].amount === '3000000' && prM.accepts[0].payTo === wallet);
  check('Text fallback is the same JSON', JSON.parse(res.content[0].text).accepts[0].payTo === wallet);
  settleSig = nextSig(); await fakeTx(settleSig, wallet, 3_000_000);
  res = await c.callTool({ name: 'backd_support_app', arguments: { app_id: appId, email: 'mcp@example.com', amount: 3 }, _meta: { 'x402/payment': payload(prM.accepts[0]) } });
  check('Call with _meta x402/payment -> supporter', !res.isError && res.structuredContent?.supporter === true && res._meta?.['x402/payment-response']?.transaction === settleSig, JSON.stringify(res).slice(0, 160));
  check('MCP payment gives access through the same check', (await supporterStatus('mcp@example.com', appId)).active);
  res = await c.callTool({ name: 'backd_support_app', arguments: { app_id: appId, email: 'mcp@example.com', amount: 0.5 } });
  check('MCP below minimum -> plain error', res.isError && /minimum/i.test(res.content[0].text));
  await c.close();
  // Coinbase's free allowance: at the monthly cap the door pauses (503, nothing charged) instead of running up a bill.
  const keep = { id: process.env.CDP_API_KEY_ID, secret: process.env.CDP_API_KEY_SECRET, cap: process.env.BACKD_FEE_COVER_MONTHLY };
  Object.assign(process.env, { CDP_API_KEY_ID: 'test-key-id', CDP_API_KEY_SECRET: 'test-key-secret', BACKD_FEE_COVER_MONTHLY: '0' });
  const paused = await fetch(url({ app: appId, email: EMAIL, amount: '5' }));
  const pausedBody = await paused.json().catch(() => ({}));
  check('Coinbase free monthly allowance used up -> 503 paused, no 402 offered', paused.status === 503 && pausedBody.error === 'agent_payments_paused' && !paused.headers.get('payment-required'), `${paused.status} ${pausedBody.error}`);
  process.env.BACKD_FEE_COVER_MONTHLY = '1000';
  check('Under the allowance -> asks for payment as usual', (await st({ app: appId, email: EMAIL, amount: '5' })) === 402);
  for (const [k, v] of [['CDP_API_KEY_ID', keep.id], ['CDP_API_KEY_SECRET', keep.secret], ['BACKD_FEE_COVER_MONTHLY', keep.cap]]) v === undefined ? delete process.env[k] : process.env[k] = v;
  _resetCounts();
  let limited = false;
  for (let i = 0; i <= X402_PER_HOUR; i++) { const s2 = await st({ app: appId, email: EMAIL, amount: '5' }); if (s2 === 429) { limited = true; break; } }
  check(`Per-caller limit (${X402_PER_HOUR}/hour) -> 429`, limited);
} else {
  // ---------- real devnet ----------
  const { x402Facilitator } = await import('@x402/core/facilitator');
  const { ExactSvmScheme: FacScheme } = await import('@x402/svm/exact/facilitator');
  const { toFacilitatorSvmSigner, toClientSvmSigner } = await import('@x402/svm');
  const { ExactSvmScheme: ClientScheme } = await import('@x402/svm/exact/client');
  const { x402Client } = await import('@x402/core/client');
  const { wrapFetchWithPayment } = await import('@x402/fetch');
  const { loadKey, ata } = await import('../tools/wallet-sim.mjs');
  const rpcUrl = 'https://api.devnet.solana.com';
  const facKey = await loadKey('supporterB'), agentKey = await loadKey('supporterA'), dev = await loadKey('developer');
  const fac = new x402Facilitator().register(X402_NETWORK, new FacScheme(toFacilitatorSvmSigner(facKey, { defaultRpcUrl: rpcUrl })));
  setFacilitator({ getSupported: async () => fac.getSupported(), verify: (p, r) => fac.verify(p, r), settle: (p, r) => fac.settle(p, r) });
  const { appId } = await registerDeveloper({ name: 'Agent Demo', wallet: String(dev.address), minUsdc: 1 });
  const devAta = await ata(dev.address, USDC_MINT), agentAta = await ata(agentKey.address, USDC_MINT);
  const before = await chain.tokenBalance(devAta), agentBefore = await chain.tokenBalance(agentAta);
  log(`developer ${dev.address} has ${Number(before) / 1e6} USDC; agent ${agentKey.address} has ${Number(agentBefore) / 1e6}`);
  const client = new x402Client().register('solana:*', new ClientScheme(toClientSvmSigner(agentKey), { rpcUrl }));
  const paidFetch = wrapFetchWithPayment(fetch, client);
  const r = await paidFetch(url({ app: appId, email: EMAIL, amount: '1' }));
  const body = await r.json();
  log(JSON.stringify(body));
  check('Agent paid through the x402 handshake -> 200 supporter', r.status === 200 && body.supporter === true);
  const after = await chain.tokenBalance(devAta), agentAfter = await chain.tokenBalance(agentAta);
  check('Developer wallet received exactly 1 USDC', after - before === 1_000_000n, `${Number(before) / 1e6} -> ${Number(after) / 1e6}`);
  check('Agent wallet paid exactly 1 USDC', agentBefore - agentAfter === 1_000_000n);
  check('Email is an active supporter (existing check)', (await supporterStatus(EMAIL, appId)).active);
  log(`transaction: https://explorer.solana.com/tx/${body.transaction}?cluster=devnet`);
}

await srv.close();
log(`\n${pass} passed, ${fail} failed`);
fs.writeFileSync(new URL(DEVNET ? './step10-x402-devnet-log.txt' : './step10-x402-log.txt', import.meta.url), out.join('\n') + '\n');
process.exit(fail ? 1 : 0);
