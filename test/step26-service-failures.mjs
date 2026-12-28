// Step 26: what happens when an outside service fails. Offline: a pretend Solana, Redis, facilitator and email
// service that can each be told to go down, hang or answer wrongly. No network, no money (real or test) moves.
// The question behind every check: can someone pay and end up without access, or can a developer miss a payment?
//   A. Solana down, hanging, behind or giving half an answer
//   B. The fee-free and agent payments (facilitator): sent, and then something breaks before it is written down
//   C. Redis down, hanging, or having lost Backd's signing secret
//   D. The database dropping out (needs DATABASE_URL: a real, empty Postgres; skipped on PGlite)
//   E. The email service down
//   F. Many payments at once, the same one twice, and one payment code paid more than once
//   G. Backups: a real restore into a fresh database, and what is noticed when backups stop
// Run it on both networks: `npm run test:step26` and `BACKD_NETWORK=mainnet npm run test:step26` (still the pretend chain).
import crypto from 'crypto';
import http from 'http';
import net from 'net';
for (const k of ['VERCEL', 'RAILWAY_ENVIRONMENT', 'BACKD_EMAIL', 'HELIUS_API_KEY', 'CDP_API_KEY_ID', 'CDP_API_KEY_SECRET', 'BACKD_FEE_COVER', 'BACKD_SECRET', 'BACKD_CARD_CHECKOUT',
  'BACKD_DEMO_WALLET', 'POSTGRES_URL', 'DATABASE_URL_UNPOOLED', 'POSTGRES_URL_NON_POOLING', 'BACKD_MAINNET_DATABASE_URL', 'BACKD_COMMITMENT']) delete process.env[k];
Object.assign(process.env, { BACKD_QUIET: '1', BACKD_TRUST_PROXY: '1', RESEND_API_KEY: 'test', BACKD_X402_FACILITATOR: 'http://localhost:1',
  BACKD_FEE_COVER_PER_WALLET_DAY: '1000', BACKD_FEE_COVER_PER_APP: '1000', BACKD_AGENT_PER_WALLET_DAY: '1000' });
const wait = ms => new Promise(r => setTimeout(r, ms)), never = () => new Promise(() => {});
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { ok ? pass++ : fail++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== '' ? '  (' + detail + ')' : ''}`); };
const only = process.argv[2]; // e.g. `node test/step26-service-failures.mjs B`: just that section
const section = async (title, f) => { if (only && !title.startsWith(only)) return; console.log(`\n== ${title}`); const late = AbortSignal.timeout(60_000); try { await Promise.race([f(), new Promise((_, no) => late.addEventListener('abort', () => no(new Error('stuck: gave up after 60 seconds'))))]); } catch (e) { check(`${title}: ran to the end`, false, e.stack?.split('\n').slice(0, 3).join(' | ')); } finally { heal(); } };
const timed = async f => { const t0 = Date.now(); let v, e; try { v = await f(); } catch (x) { e = x; } return { v, e, ms: Date.now() - t0 }; };

// ---------- pretend Redis (Upstash's REST API) ----------
const kv = new Map(); let redisMode = 'ok', redisCalls = 0;
const redisSrv = http.createServer(async (req, res) => {
  let raw = ''; for await (const c of req) raw += c;
  redisCalls++;
  if (redisMode === 'hang') return void 0; // never answers
  if (redisMode === 'down') { res.writeHead(500); return res.end('upstream error'); }
  if (redisMode === 'quota') { res.writeHead(400); return res.end(JSON.stringify({ error: 'ERR max requests limit exceeded. Limit: 500000, Usage: 500001.' })); }
  const [cmd, k, ...a] = JSON.parse(raw); let r = null; const get = x => { const e = kv.get(x); if (e?.until && e.until < Date.now()) { kv.delete(x); return null; } return e?.v ?? null; };
  if (cmd === 'GET') r = get(k); else if (cmd === 'GETDEL') { r = get(k); kv.delete(k); }
  else if (cmd === 'SET') { if (!(a.includes('NX') && get(k) != null)) { const i = a.indexOf('EX'); kv.set(k, { v: a[0], until: i > 0 ? Date.now() + Number(a[i + 1]) * 1e3 : 0 }); r = 'OK'; } }
  else if (cmd === 'INCR' || cmd === 'INCRBY') { r = Number(get(k) ?? 0) + Number(a[0] ?? 1); kv.set(k, { v: String(r) }); }
  else if (cmd === 'DEL') r = kv.delete(k) ? 1 : 0; else if (cmd === 'EXPIRE') r = 1;
  else if (cmd === 'KEYS') r = [...kv.keys()].filter(x => x.startsWith(k.replace('*', '')));
  res.end(JSON.stringify({ result: r }));
});
await new Promise(r => redisSrv.listen(0, r));
Object.assign(process.env, { KV_REST_API_URL: `http://localhost:${redisSrv.address().port}`, KV_REST_API_TOKEN: 't' });

// ---------- a wire to the real database that can be cut (only with DATABASE_URL) ----------
let pgMode = 'ok'; const pgSockets = new Set(); let cutOn = null;
const realPg = process.env.DATABASE_URL;
if (realPg) {
  const target = new URL(realPg), to = [Number(target.port || 5432), target.hostname];
  const wire = net.createServer(c => {
    if (pgMode === 'down') return c.destroy();
    const s = net.connect(...to); pgSockets.add(c);
    const end = () => { c.destroy(); s.destroy(); pgSockets.delete(c); };
    c.on('data', d => { if (pgMode === 'hang') return; if (cutOn && d.toString('latin1').includes(cutOn)) { cutOn = null; return end(); } s.write(d); });
    s.on('data', d => { if (pgMode !== 'hang') c.write(d); });
    for (const x of [c, s]) { x.on('error', end); x.on('close', end); }
  });
  await new Promise(r => wire.listen(0, r)); wire.unref();
  target.hostname = '127.0.0.1'; target.port = String(wire.address().port); process.env.DATABASE_URL = target.href;
}
const cutDb = () => { pgMode = 'down'; for (const c of pgSockets) c.destroy(); };
let crashes = [], started = false; for (const kind of ['uncaughtException', 'unhandledRejection']) process.on(kind, e => { if (!started) { console.log(e); process.exit(1); } crashes.push(`${kind}: ${e?.message}`); });

// ---------- the internet: the email service and one Solana address; anything else is refused ----------
let mailMode = 'ok', listHangs = false; const inbox = [], strays = [], realFetch = globalThis.fetch;
const orAbort = signal => new Promise((_, no) => signal?.addEventListener('abort', () => no(signal.reason)));
// The main Solana connection, with a key in its address like the real one. It hangs unless a test sets what it answers.
const RPC_MAIN = 'http://rpc.main.test/?api-key=SECRETKEY'; process.env.BACKD_RPC = RPC_MAIN; let rpcSays = null, backupSays = null; const backupAsked = [];
const rpcAnswer = (o, says) => { const a = says(JSON.parse(o.body)); return new Response(typeof a.body === 'string' ? a.body : JSON.stringify({ jsonrpc: '2.0', id: 1, ...a.body }), { status: a.status ?? 200, headers: { 'Content-Type': 'application/json' } }); };
globalThis.fetch = async (url, o = {}) => {
  const u = String(url?.url ?? url);
  if (/^http:\/\/(localhost|127\.0\.0\.1):/.test(u)) return realFetch(url, o);
  if (u.startsWith('https://api.resend.com/')) {
    if (mailMode === 'down') return new Response('{"message":"internal"}', { status: 500 });
    if (mailMode === 'hang') return orAbort(o.signal);
    const m = JSON.parse(o.body); inbox.push({ to: m.to, code: /\b(\d{6})\b/.exec(m.subject)?.[1] }); return new Response('{"id":"1"}');
  }
  if (u.startsWith(RPC_MAIN)) return rpcSays ? rpcAnswer(o, rpcSays) : orAbort(o.signal);
  if (/^https:\/\/api\.(devnet|mainnet-beta)\.solana\.com/.test(u)) { backupAsked.push(JSON.parse(o.body).method); if (backupSays) return rpcAnswer(o, backupSays); return new Response(JSON.stringify({ jsonrpc: '2.0', id: JSON.parse(o.body).id, result: [{ signature: 'fromTheBackup', err: null, slot: 1 }] }), { headers: { 'Content-Type': 'application/json' } }); }
  if (listHangs && u.includes('ofac-sanctioned')) return new Promise((_, no) => setTimeout(() => no(new Error('late')), 40_000).unref());
  strays.push(u); throw new Error('no internet in this test: ' + u.slice(0, 40));
};

// ---------- pretend Solana ----------
const K = await import('@solana/kit');
const { chain, USDC_MINT, usdcAccountOf, NETWORK, isWalletAddress } = await import('../src/solana.mjs');
const realChain = { ...chain };
const txs = new Map(), byKey = new Map(), brokenTx = new Set(); let chainMode = 'ok';
const mood = async () => { if (chainMode === 'down') throw new Error('Solana RPC unavailable (503)'); if (chainMode === 'hang') return never(); };
chain.signaturesFor = async (a, { limit = 1000, before } = {}) => {
  await mood(); if (chainMode === 'behind') return [];
  let l = [...(byKey.get(String(a)) ?? [])].reverse(); if (before) l = l.slice(l.indexOf(before) + 1);
  return l.slice(0, limit).map(s => ({ signature: s, err: txs.get(s).err, blockTime: txs.get(s).blockTime }));
};
chain.getTransaction = async s => { await mood(); if (brokenTx.has(s) || chainMode === 'txdown') throw new Error('Solana RPC unavailable (502)'); return chainMode === 'behind' ? null : txs.get(s) ?? null; };
chain.solBalance = async () => { await mood(); return 50_000_000n; };
chain.tokenBalance = async () => { await mood(); return 1_000_000_000n; };
chain.accountOwner = async a => { await mood(); return K.isOffCurveAddress(String(a)) ? 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' : null; };
chain.recentPriorityFees = async () => []; chain.latestBlockhash = async () => { await mood(); return { blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 1n }; };
chain.simulate = async () => ({ err: null, units: 1, logs: [] });
const store = await import('../src/store.mjs');
const { sql, now, _travel, _resetClock, _resetCounts, _forgetSecrets } = store;
const rndSig = () => K.getBase58Decoder().decode(crypto.randomBytes(64)), rndWallet = async () => String((await K.generateKeyPairSigner()).address);
async function land({ wallet, amount, reference = [], payer = 'SimPayer', signatures = [], sig = rndSig(), blockTime = Math.floor(now() / 1000), err = null }) {
  const ata = String(await usdcAccountOf(wallet));
  txs.set(sig, { err, blockTime, accountKeys: [payer, ata, ...reference], signatures: [sig, ...signatures], preTokenBalances: [{ accountIndex: 1, mint: String(USDC_MINT), amount: '0' }],
    postTokenBalances: [{ accountIndex: 1, mint: String(USDC_MINT), amount: String(Math.round(amount * 1e6)) }] });
  for (const k of [ata, ...reference]) byKey.set(k, [...(byKey.get(k) ?? []), sig]);
  return sig;
}

// ---------- pretend facilitator (the service that sends fee-free and agent payments) ----------
const { setFacilitator, X402_NETWORK, sweepPending, finishLost, LOST_GIVE_UP_MS } = await import('../src/x402.mjs');
const feePayer = await K.generateKeyPairSigner(); let settle = null, settles = 0;
setFacilitator({ getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: 'exact', network: X402_NETWORK, extra: { feePayer: feePayer.address } }], extensions: [], signers: {} }),
  verify: async () => ({ isValid: true, payer: 'x' }), settle: async (p, r) => { settles++; return settle(p, r); } });

const { handle, startServer } = await import('../src/server.mjs');
const { _coverUp } = await import('../src/feecover.mjs');
const { supporterStatus } = await import('../src/matching.mjs');
const { exportAll, restoreAll, readBackup, listBackups } = await import('../src/backup.mjs');
const { _forgetSanctions } = await import('../src/sanctions.mjs');
await store._resetDb();
const logs = []; const srv = await startServer({ port: 0, watchEveryMs: 0, log: (...a) => logs.push(a.join(' ')) }); const base = `http://localhost:${srv.port}`;
const heal = () => { redisMode = chainMode = pgMode = mailMode = 'ok'; listHangs = false; rpcSays = backupSays = null; brokenTx.clear(); settle = null; _coverUp(); _resetClock(); };
let ipn = 1;
const call = async (path, body, key) => { const n = ipn++; const r = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `10.1.${n >> 8}.${n & 255}`, ...(key ? { Authorization: 'Bearer ' + key } : {}) }, body: JSON.stringify(body) }); return { http: r.status, ...(await r.json().catch(() => ({}))) }; };
const newApp = async (name = 'Shop') => { const wallet = await rndWallet(); const a = await call('/v1/register', { name, wallet }); return { ...a, wallet }; };
const link = async (app, email, amount = '5') => { const l = await call('/v1/pay-link', { appId: app.appId, email, amount }); return { ...l, email, own: { appId: app.appId, reference: l.reference, claim: l.claim } }; };
const pay = (app, l, amount = 5, x = {}) => land({ wallet: app.wallet, amount, reference: [l.reference], ...x });
const status = l => call('/v1/pay-status', l.own);
const access = (app, token) => call('/v1/access', { unlockToken: token }, app.apiKey);
const active = async (app, email) => (await call('/v1/supporter-status', { email }, app.apiKey)).active;
const payments = async app => sql('select * from payments where app = $1 order by seq', [app.appId]);
const sweep = async () => { await sql("delete from limit_hits where key = 'sweep'"); return (await fetch(base + '/api/cron')).json(); };
const oldLink = l => sql('update pay_links set created_at = created_at - $2, expires_at = expires_at - $2 where reference = $1', [l.reference, 40 * 60e3]);
// a fee-free payment signed by a supporter's wallet, ready to hand over
async function covered(app, email, amount = '5') {
  _coverUp(); // a refusal just before would pause the fee-free way for a minute
  const l = await link(app, email, amount), w = await K.generateKeyPairSigner();
  const b = await call('/v1/pay-tx', { ...l.own, account: w.address, covered: true });
  if (!b.covered) throw new Error('not covered: ' + JSON.stringify(b));
  const tx = K.getTransactionDecoder().decode(K.getBase64Encoder().encode(b.transaction)), signed = await K.partiallySignTransaction([w.keyPair], tx);
  const sig = K.getBase58Decoder().decode(signed.signatures[w.address]);
  return { l, wallet: w, sig, go: () => call('/v1/pay-covered', { ...l.own, transaction: K.getBase64EncodedWireTransaction(signed) }), land: (x = {}) => land({ wallet: app.wallet, amount: Number(amount), payer: String(feePayer.address), signatures: [sig], ...x }) };
}
const claims = async () => (await sql('select (select count(*)::int from x402_lost) + (select count(*)::int from x402_pending) as n'))[0].n;
started = true; console.log(`network: ${NETWORK.id} (pretend chain), database: ${realPg ? 'Postgres' : 'PGlite'}`);

await section('A. Solana', async () => {
  const app = await newApp();
  const old = await link(app, 'old@example.com'); await pay(app, old); const tok = (await status(old)).unlockToken;
  check('baseline: a payment gives access', (await access(app, tok)).active === true);
  const l = await link(app, 'new@example.com'); await pay(app, l);
  chainMode = 'down'; let r = await status(l);
  check('Solana down while paying: the page is told to keep waiting', r.http === 200 && r.status === 'pending', `${r.http} ${r.status ?? r.error}`);
  chainMode = 'txdown'; r = await status(l);
  check('Solana lists the payment but can\'t show it: keep waiting, not an error', r.http === 200 && r.status === 'pending', `${r.http} ${r.status ?? r.error}`);
  await link(app, 'old@example.com').then(x => pay(app, x)); r = await access(app, tok);
  check('...and a current supporter who is renewing keeps their access', r.active === true, `${r.http} ${r.active ?? r.error}`);
  chainMode = 'ok'; check('Solana back: the payment counts', (await status(l)).status === 'paid');
  await link(app, 'old@example.com'); chainMode = 'hang'; let t = await timed(() => access(app, tok));
  check('Solana hanging: a current supporter still gets a yes, within 10 seconds', t.v?.active === true && t.ms < 10_000, `${t.ms} ms`);
  chainMode = 'ok';
  const a = await link(app, 'a@example.com'), b = await link(app, 'b@example.com'); brokenTx.add(await pay(app, a)); await pay(app, b); await sweep();
  check('one unreadable payment doesn\'t stop the daily sweep for everyone else', (await payments(app)).some(p => p.email === 'b@example.com') && (await listBackups()).length > 0, `backups: ${(await listBackups()).length}`);
  brokenTx.clear(); check('...and is picked up once it can be read', await active(app, 'a@example.com'));
  const n = await link(app, 'notime@example.com'); await pay(app, n, 5, { blockTime: null }); r = await status(n); const acc = r.unlockToken && await access(app, r.unlockToken);
  check('Solana leaves out the payment\'s time: still 30 days of access from now', acc?.active === true && new Date(acc.activeUntil) - Date.now() > 29.9 * 864e5, `${r.status}, until ${acc?.activeUntil}`);
  const h = await link(app, 'behind@example.com'); await pay(app, h); chainMode = 'behind'; await oldLink(h); r = await status(h);
  chainMode = 'ok'; await sweep(); check('Solana behind while the link runs out: the sweep still finds the payment', await active(app, 'behind@example.com'), `page said ${r.status}`);
  kv.clear(); listHangs = true; t = await timed(sweep); check('one outside service hanging (the sanctions list) doesn\'t cost the day its backup', t.v?.failed?.join() === 'sanctions list' && (await listBackups()).length > 0 && t.ms < 27_000, `${t.ms} ms, failed: ${t.v?.failed}`); listHangs = false;
  t = await timed(() => realChain.signaturesFor(app.wallet));
  check('a Solana service that hangs is given up on, and the public one is asked', t.v?.[0]?.signature === 'fromTheBackup' && t.ms < 10_000, `${t.ms} ms ${t.e?.message ?? ''}`);
});

await section('A2. A phone payment the network took, but answered badly', async () => {
  const { sendSigned } = await import('../src/payphone.mjs'); const keep = chain.sendRaw;
  if (!sendSigned) return check('sending has its own guard', false);
  const solanaSays = err => K.getSolanaErrorFromJsonRpcError({ code: -32002, message: 'Transaction simulation failed', data: { err, logs: [], accounts: null, unitsConsumed: 0, returnData: null } }); // as it really arrives
  chain.sendRaw = async () => { throw solanaSays('AlreadyProcessed'); };
  check('"already processed" means it was sent', (await sendSigned('x').catch(e => e)).sent === true);
  chain.sendRaw = async () => { throw new Error('Solana RPC unavailable (network error)'); };
  check('no answer at all: may have been sent, so keep watching instead of asking to pay again', (await sendSigned('x').catch(e => e)).sent === true);
  chain.sendRaw = async () => { throw solanaSays('BlockhashNotFound'); };
  check('refused: nothing was sent, and it says so', (await sendSigned('x').catch(e => e)).code === 'too_slow');
  chain.sendRaw = keep;
});

await section('A3. The main Solana connection answers, but with an error inside', async () => {
  const w = await rndWallet(), err = (code, message = 'x SECRETKEY') => () => ({ body: { error: { code, message } } });
  const said = [], keepLog = console.log; const quietly = async f => { console.log = (...a) => said.push(a.join(' ')); try { return await f(); } finally { console.log = keepLog; } };
  const sigs = () => quietly(() => timed(() => realChain.signaturesFor(w)));
  for (const [what, says] of [['key refused (-32401)', err(-32401)], ['internal error (-32603)', err(-32603)], ['too many requests (-32429)', err(-32429)], ['behind the network (-32005)', err(-32005)],
    ['an error without a code', () => ({ body: { error: 'no' } })], ['a page instead of an answer', () => ({ body: '<html>' })], ['an empty answer', () => ({ body: 'null' })], ['HTTP 401', () => ({ status: 401, body: {} })]]) {
    rpcSays = says; const t = await sigs(); check(`${what}: the public one is asked`, t.v?.[0]?.signature === 'fromTheBackup' && t.ms < 5000, `${t.ms} ms ${t.e?.message ?? ''}`);
  }
  check('the log says which connection failed and why, without the key', said.some(x => /custom connection failed \(error -32401\) on getSignaturesForAddress/.test(x)) && !said.join().includes('SECRETKEY'), said[0]);
  backupSays = err(-32005); let t = await sigs();
  check('both failing: "unavailable" with the reason, without the key', /^Solana RPC unavailable \(error -32005\)$/.test(t.e?.message), t.e?.message);
  // Solana's own answers are final: asking someone else would only repeat them
  const { sendSigned } = await import('../src/payphone.mjs'); backupSays = null; backupAsked.length = 0;
  rpcSays = () => ({ body: { error: { code: -32002, message: 'Transaction simulation failed: Blockhash not found', data: { err: 'BlockhashNotFound', logs: [], accounts: null, unitsConsumed: 0, returnData: null } } } });
  const keep = chain.sendRaw; chain.sendRaw = realChain.sendRaw; const refused = await sendSigned('AQ==').catch(e => e); chain.sendRaw = keep;
  check('a payment Solana refuses is refused, not sent again elsewhere', refused.code === 'too_slow' && backupAsked.length === 0, `${refused.code} ${backupAsked}`);
  rpcSays = err(-32602, 'Invalid param: could not find account'); check('no USDC account yet: 0 USDC, nobody else asked', await realChain.tokenBalance(w) === 0n && backupAsked.length === 0);
  rpcSays = err(-32401); const real = Date.now, h = async () => { Date.now = () => real() + 31_000 * ++h.n; try { return JSON.parse(JSON.stringify(await (await fetch(base + '/health')).json())); } finally { Date.now = real; } }; h.n = 0;
  let r = await h(); check('/health: Solana answers through the public one, and the main one\'s error shows', r.solanaAnswers === true && r.solanaConnections.custom === 'error -32401' && r.solanaConnections.public === 'ok', JSON.stringify(r.solanaConnections));
  backupSays = () => ({ status: 429, body: {} }); r = await h(); check('/health: neither answers', r.solanaAnswers === false && r.solanaConnections.public === 'HTTP 429' && !JSON.stringify(r).includes('SECRETKEY'), JSON.stringify(r.solanaConnections));
});

await section('B. Fee-free and agent payments', async () => {
  const app = await newApp();
  const ok = (sig, r) => ({ success: true, transaction: sig, network: r.network, payer: 'x' });
  let c = await covered(app, 'fine@example.com'); settle = async (p, r) => ok(await c.land(), r); let r = await c.go();
  check('baseline: sent, recorded, nothing left waiting', r.sent && (await status(c.l)).status === 'paid' && await claims() === 0, JSON.stringify(r));

  c = await covered(app, 'during@example.com'); let seen = null; settle = async (p, r2) => { seen = await claims(); return ok(await c.land(), r2); }; await c.go();
  check('written down before it is sent, so a server that stops half-way loses nothing', seen === 1, `claims while sending: ${seen}`);

  c = await covered(app, 'cut@example.com'); settle = async () => { await c.land(); return never(); }; c.go().catch(() => {}); await wait(700); // the server is stopped here
  r = await status(c.l); check('server stopped after sending: the page\'s next check finds the payment', r.status === 'paid' && await active(app, 'cut@example.com'), r.status);

  c = await covered(app, 'saidno@example.com'); settle = async (p, r2) => { await c.land(); return { success: false, errorReason: 'transaction_failed', transaction: '', network: r2.network }; };
  r = await c.go(); const s1 = await status(c.l); check('service says "failed" but the money arrived: it still counts', s1.status === 'paid', `${r.error ?? 'sent'}, then ${s1.status}`);

  c = await covered(app, 'refused@example.com'); settle = async (p, r2) => ({ success: false, errorReason: 'transaction_failed', transaction: await c.land({ err: { InstructionError: [2, 'x'] } }), network: r2.network });
  r = await c.go(); check('Solana refused it: the popup goes on to the usual payment, nothing recorded', r.error === 'cover_unavailable' && !await active(app, 'refused@example.com'), r.error);
  c = await covered(app, 'slowno@example.com'); settle = async (p, r2) => ({ success: false, errorReason: 'confirmation_timed_out', transaction: rndSig(), network: r2.network });
  r = await c.go(); await c.land(); check('service says "failed" but names a transaction: "still checking", not "pay again"', r.sent && r.pending && (await status(c.l)).status !== 'expired', JSON.stringify(r));

  c = await covered(app, 'outage@example.com'); settle = async () => { throw new Error('timed out'); }; await c.go(); await c.land();
  chainMode = 'down'; _travel(LOST_GIVE_UP_MS + 5 * 60e3); await sweepPending(); chainMode = 'ok';
  check('Solana down for longer than Backd waits: the claim is kept, not thrown away', (await sql("select 1 from x402_lost where email = 'outage@example.com'")).length === 1); await sweepPending();
  check('...and finished when Solana is back', await active(app, 'outage@example.com')); _resetClock();

  const busy = await newApp('Busy Shop'); c = await covered(busy, 'busy@example.com'); settle = async () => { throw new Error('timed out'); }; await c.go(); await c.land();
  for (let i = 0; i < 1100; i++) await land({ wallet: busy.wallet, amount: 1, blockTime: Math.floor(now() / 1000) + i * 30 });
  _travel(12 * 3600e3); await sweepPending(); check('found behind 1,100 newer payments to the same developer', await active(busy, 'busy@example.com')); _resetClock();

  const mover = await newApp('Moving Shop'); c = await covered(mover, 'moved@example.com'); settle = async () => { throw new Error('timed out'); }; await c.go(); await c.land();
  const c2 = await covered(mover, 'moved2@example.com'); const sig2 = rndSig(); settle = async (p, r2) => ({ success: false, errorReason: 'settlement_pending', transaction: sig2, network: r2.network }); await c2.go(); await c2.land({ sig: sig2 });
  await sql('update apps set wallet = $2 where app_id = $1', [mover.appId, await rndWallet()]); await sweepPending();
  check('developer changes payout wallet while payments are on their way: both still count', await active(mover, 'moved@example.com') && await active(mover, 'moved2@example.com'));

  // an agent's payment (x402 door), cut off the same way
  const { encodePaymentSignatureHeader, decodePaymentRequiredHeader } = await import('@x402/core/http');
  const door = `${base}/api/x402/support?${new URLSearchParams({ app: app.appId, email: 'agent@example.com', amount: '5' })}`;
  const need = decodePaymentRequiredHeader((await fetch(door)).headers.get('payment-required')), ag = await covered(app, 'unused@example.com');
  const wire = await (async () => { const w = await K.generateKeyPairSigner(); const m = K.pipe(K.createTransactionMessage({ version: 0 }), x => K.setTransactionMessageFeePayer(feePayer.address, x), x => K.setTransactionMessageLifetimeUsingBlockhash({ blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 1n }, x),
    x => K.appendTransactionMessageInstruction({ programAddress: 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr', accounts: [{ address: w.address, role: K.AccountRole.READONLY_SIGNER, signer: w }], data: new Uint8Array([1]) }, x)); const t = await K.partiallySignTransactionMessageWithSigners(m); return { b64: K.getBase64EncodedWireTransaction(t), sig: K.getBase58Decoder().decode(t.signatures[w.address]) }; })();
  settle = async () => { await land({ wallet: app.wallet, amount: 5, signatures: [wire.sig] }); return never(); };
  fetch(door, { headers: { 'PAYMENT-SIGNATURE': encodePaymentSignatureHeader({ x402Version: 2, resource: need.resource, accepted: need.accepts[0], payload: { transaction: wire.b64 } }) } }).catch(() => {}); await wait(700); await sweepPending();
  check('an agent\'s payment cut off the same way is found by the sweep', await active(app, 'agent@example.com'));
});

await section('C. Redis', async () => {
  const app = await newApp(); const o = await link(app, 'r@example.com'); await pay(app, o); const tok = (await status(o)).unlockToken;
  for (const mode of ['down', 'quota']) {
    redisMode = mode; const r = await access(app, tok);
    check(`Redis ${mode === 'down' ? 'down' : 'out of its free monthly allowance'}: supporters keep their access`, r.active === true, `${r.http} ${r.error ?? ''}`);
    const l = await link(app, `${mode}@example.com`); if (l.reference) await pay(app, l); const s = await status(l);
    check('...and new people can pay and get in', s.status === 'paid', `${l.http} ${l.error ?? s.status}`);
    const c = await call('/v1/unlock/start', { appId: app.appId, email: `${mode}@example.com` }), v = await call('/v1/unlock/verify', { appId: app.appId, email: `${mode}@example.com`, code: inbox.at(-1)?.code });
    check('...and unlock on a new device with an email code', c.sent && v.active === true, `${c.http} ${v.http}`);
  }
  redisMode = 'down'; const fw = await link(app, 'nofee@example.com'), built = await call('/v1/pay-tx', { ...fw.own, account: await rndWallet(), covered: true });
  check('Redis down: no fee-free payments (their free monthly count can\'t be kept), the usual payment is offered', built.http === 200 && !!built.transaction && !built.covered, `${built.http} ${built.error ?? ''}`);
  const same = i => fetch(base + '/v1/app-info', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.9.9.9' }, body: JSON.stringify({ appId: app.appId }) }).then(r => r.status);
  redisMode = 'hang'; const t = await timed(() => access(app, tok));
  check('Redis hanging: still a yes, within 10 seconds', t.v?.active === true && t.ms < 10_000, `${t.ms} ms`);
  const t2 = await timed(() => access(app, tok)); check('...and the next one doesn\'t wait again', t2.v?.active === true && t2.ms < 1000, `${t2.ms} ms`);
  let codes = []; redisMode = 'down'; for (let i = 0; i < 2500; i += 50) codes.push(...await Promise.all(Array.from({ length: 50 }, same)));
  check('limits still hold while Redis is down (counted by this server alone)', codes.filter(x => x === 429).length > 0 && codes.filter(x => x === 200).length >= 2300, `${codes.filter(x => x === 200).length} let through`);
  // a new server starting while Redis is down, and Redis losing the signing secret
  const { loadSecret, _forgetSecret } = await import('../src/access.mjs'); const fresh = () => { _forgetSecrets(); _forgetSecret?.(); };
  fresh(); redisMode = 'down'; let a = await access(app, tok); check('a server that starts while Redis is down still knows its signing secret', a.active === true, `${a.http} ${a.error ?? ''}`);
  redisMode = 'ok'; kv.delete([...kv.keys()].find(k => k.endsWith(':backd-secret'))); fresh(); a = _forgetSecret ? await access(app, tok) : {}; check('Redis loses the signing secret: supporters\' passes keep working', a.active === true, `${a.http} ${a.error ?? ''}`);
});

await section('D. The database', async () => {
  if (!realPg) return console.log('skipped: needs DATABASE_URL (a real, empty Postgres)');
  _resetCounts(); // Backd leaves Redis alone for 10 seconds after section C made it hang
  const app = await newApp(); const l = await link(app, 'db@example.com'); await pay(app, l);
  const inTx = store.tx(async q => { await q('select 1'); cutDb(); await wait(300); await q('select 1'); }).catch(e => e); await inTx;
  check('the connection dropped half-way through a save: an error, not a crash', crashes.length === 0, crashes.join('; ')); crashes = [];
  let r = await timed(() => status(l)); check('database down: a quick error, and the page keeps asking', r.v?.http >= 500 && r.ms < 20_000, `${r.v?.http} in ${r.ms} ms`);
  pgMode = 'ok'; r = await status(l); check('database back: the payment counts', r.status === 'paid', r.status);
  const l2 = await link(app, 'commit@example.com'); await pay(app, l2); cutOn = 'COMMIT'; await status(l2); r = await status(l2);
  check('cut at the very moment a payment is saved: recorded once by the next check', r.status === 'paid' && (await payments(app)).filter(p => p.email === 'commit@example.com').length === 1, r.status);
  const c = await covered(app, 'settled@example.com'); settle = async (p, r2) => { const s = await c.land(); cutDb(); return { success: true, transaction: s, network: r2.network, payer: 'x' }; };
  const g = await c.go(); pgMode = 'ok'; check('database drops right after a fee-free payment is sent: "sent, still checking", never "pay again"', g.sent === true && g.pending === true, JSON.stringify(g));
  check('...and it counts at the next check', (await status(c.l)).status === 'paid');
  pgMode = 'hang'; const h = await timed(() => status(l)); check('database hanging: given up on within 25 seconds (Vercel stops us at 30)', h.v?.http >= 500 && h.ms < 25_000, `${h.v?.http} in ${h.ms} ms`);
  pgMode = 'ok'; await wait(100); const again = await Promise.all(Array.from({ length: 8 }, () => timed(() => status(l)))); check('...and nothing is left stuck afterwards', again.every(x => x.v?.status === 'paid'), again.map(x => x.v?.http).join(','));
  check('no crash in any of this', crashes.length === 0, crashes.join('; '));
});

await section('E. Email', async () => {
  const app = await newApp(); const l = await link(app, 'mail@example.com'); await pay(app, l); await status(l); const start = () => call('/v1/unlock/start', { appId: app.appId, email: 'mail@example.com' });
  mailMode = 'down'; let r = await start(); check('email service down: said plainly, not "server error"', r.http === 503 && /email/i.test(r.message ?? ''), `${r.http} ${r.message ?? r.error}`);
  mailMode = 'ok'; r = await start(); check('...and trying again straight away works (no 60 second wait for a code that never came)', r.sent === true, `${r.http} ${r.message ?? ''}`);
  const v = await call('/v1/unlock/verify', { appId: app.appId, email: 'mail@example.com', code: inbox.at(-1).code }); check('...and the code gives access', v.active === true);
  mailMode = 'hang'; const t = await timed(() => call('/v1/unlock/start', { appId: app.appId, email: 'mail2@example.com' })); check('email service hanging: given up on within 15 seconds', t.v?.http === 503 && t.ms < 15_000, `${t.v?.http} in ${t.ms} ms`);
  mailMode = 'down'; for (let i = 0; i < 12; i++) r = await call('/v1/unlock/start', { appId: app.appId, email: 'flood@example.com' }); check('failing email can\'t be used to hammer the email service', r.http === 429, String(r.http));
});

await section('F. Many at once, and twice', async () => {
  const app = await newApp(); const N = 150, ls = []; for (let i = 0; i < N; i += 15) ls.push(...await Promise.all(Array.from({ length: 15 }, (_, j) => link(app, `many${i + j}@example.com`))));
  await Promise.all(ls.map(l => pay(app, l)));
  const t = await timed(() => Promise.all([...ls.map(status), ...ls.map(status), sweep(), sweep()])); const got = t.v?.slice(0, N * 2) ?? [];
  check(`${N} people paying at the same moment, each checked twice, with two sweeps running: everyone gets in`, got.length && got.every(r => r.status === 'paid'), `${got.filter(r => r.status === 'paid').length}/${N * 2} in ${t.ms} ms`);
  check('...and each payment is recorded once', (await payments(app)).length === N, String((await payments(app)).length));
  const l = await link(app, 'twice@example.com'); const s1 = await pay(app, l), s2 = await pay(app, l, 7); await status(l); const p = (await payments(app)).filter(x => x.email === 'twice@example.com');
  check('one payment code paid twice before Backd looks: both recorded', p.length === 2 && new Set(p.map(x => x.signature)).size === 2 && [s1, s2].every(s => p.some(x => x.signature === s)), `${p.length} recorded`);
  const m = await link(app, 'later@example.com'); const first = await pay(app, m); await status(m); await pay(app, m, 9); await sweep();
  const q = (await payments(app)).filter(x => x.email === 'later@example.com'); check('paid again after it already counted: the daily sweep records the second one too', q.length === 2 && q.some(x => x.amount_micro === 9_000_000), `${q.length} recorded`);
  check('...the link still points at the first payment, and it is one supporter, not two', (await sql('select signature from pay_links where reference = $1', [m.reference]))[0].signature === first && (await sql("select count(*)::int as n from supporters where app = $1 and email = 'later@example.com'", [app.appId]))[0].n === 1);
  await sweep(); check('...and looking again changes nothing', (await payments(app)).filter(x => x.email === 'later@example.com').length === 2);
  const d = await link(app, 'dust@example.com'); await pay(app, d); await status(d); await pay(app, d, 0.01); await sweep(); check('a second payment under the minimum adds no payment and takes no access away', (await payments(app)).filter(x => x.email === 'dust@example.com').length === 1 && await active(app, 'dust@example.com'));
});

await section('G. Backups', async () => {
  const app = await newApp('Restored Shop'); const l = await link(app, 'keep@example.com'); await pay(app, l); const st = await status(l);
  await call('/v1/remind', { ...l.own, on: true }); const waiting = await covered(app, 'inflight@example.com'); settle = async () => { throw new Error('timed out'); }; await waiting.go();
  await sweep(); const h = await (await fetch(base + '/health')).json(); check('/health says when the last backup was made', Date.now() - Date.parse(h.lastBackup) < 60e3, String(h.lastBackup));
  const key = (await listBackups()).at(-1), copy = await readBackup(key), before = Object.fromEntries(Object.entries(copy.tables).map(([k, v]) => [k, v.length]));
  // the database is gone; a new, empty one is connected, and visitors reach it before the copy is put back
  await store._resetDb(); await sql("insert into apps (app_id, name, wallet, min_micro, api_key_hash, created_at, demo) values ('app_demo', 'Acme', 'W', 1000000, 'h', 1, true)");
  const r = await restoreAll(copy).catch(e => e); check('a backup goes into a fresh database, even after the demo app has been made there', !(r instanceof Error), r.message ?? '');
  if (r instanceof Error) { await store._resetDb(); await restoreAll(copy); }
  const now2 = await exportAll(); check('every table comes back with the same number of rows', Object.keys(before).every(t => now2.tables[t].length === before[t]), JSON.stringify(Object.keys(before).filter(t => now2.tables[t].length !== before[t])));
  check('...the developer\'s key and the supporter\'s pass still work', (await access(app, st.unlockToken)).active === true);
  await waiting.land(); await sweepPending(); check('...a payment that was on its way when the copy was made still lands', await active(app, 'inflight@example.com'));
  const nl = await link(app, 'after@example.com'); await pay(app, nl); check('...and new payments work', (await status(nl)).status === 'paid');
  check('...restoring over real records is refused', (await restoreAll(copy).catch(e => e)) instanceof Error);
});

check('nothing in this test reached the internet except the sanctions list address', strays.every(s => s.startsWith('https://raw.githubusercontent.com/0xB10C/')), [...new Set(strays)].join(' ').slice(0, 200));
check('no crash anywhere', crashes.length === 0, crashes.join('; ').slice(0, 300));
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
