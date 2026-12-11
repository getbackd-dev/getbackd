// Step 13: the real-money switch, offline (no chain, no facilitator, no USDC spent).
// The network is read once when Backd starts, so each part runs in its own Node process with its own
// settings. Run: npm run test:step13
//   A. Test money (the default): every answer says so; keys are sk_test_; agent door on PayAI
//   B. Real money (BACKD_NETWORK=mainnet): real USDC mint and network ids; /health says REAL money and
//      what is missing; its own database and Redis keys; no demo; sk_live_ keys; agent door shut
//      (503, nothing charged) until a payment service is chosen
//   C. Coinbase's facilitator (CDP key set): Backd signs in with a correct short-lived token, built by
//      Coinbase's SDK, for each facilitator call
//   D. Confirmation level setting, and a wrong setting stops Backd from starting
//   E. Sanctions: a listed wallet can't register, change to, or receive payments (links or agents);
//      the daily refresh adds new addresses and keeps the old list when a download looks broken
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const ME = fileURLToPath(import.meta.url);
const part = process.argv.find(a => a.startsWith('--part='))?.slice(7);
const SANCTIONED = '42RLPACwZPx3vYYmxSueqsogfynBDqXK298EDsNoyoHi'; // on the OFAC list (snapshot in src/data)

// ---------- parent: run each part in a clean process ----------
if (!part) {
  const out = []; let pass = 0, fail = 0;
  const clean = { ...process.env };
  for (const k of ['BACKD_NETWORK', 'BACKD_COMMITMENT', 'BACKD_X402_FACILITATOR', 'CDP_API_KEY_ID', 'CDP_API_KEY_SECRET', 'DATABASE_URL', 'POSTGRES_URL',
    'BACKD_MAINNET_DATABASE_URL', 'KV_REST_API_URL', 'UPSTASH_REDIS_REST_URL', 'HELIUS_API_KEY', 'BACKD_RPC', 'VERCEL', 'RAILWAY_ENVIRONMENT', 'BACKD_DEMO_WALLET', 'BACKD_REDIS_PREFIX']) delete clean[k];
  const run = (name, env, title) => {
    out.push(`== ${title}`); console.log(`== ${title}`);
    const r = spawnSync(process.execPath, [ME, `--part=${name}`], { env: { ...clean, BACKD_QUIET: '1', BACKD_SECRET: 'test-' + Math.random(), ...env }, encoding: 'utf8', timeout: 120_000 });
    const lines = (r.stdout + r.stderr).split('\n').filter(l => /^(PASS|FAIL) /.test(l));
    for (const l of lines) { l.startsWith('PASS') ? pass++ : fail++; out.push(l); console.log(l); }
    if (r.status !== 0 || !lines.length) { fail++; const l = `FAIL  ${name} part did not finish (exit ${r.status}) ${(r.stderr || '').split('\n').slice(-4).join(' | ')}`; out.push(l); console.log(l); }
  };
  run('test', {}, 'A. Test money (default)');
  run('real', { BACKD_NETWORK: 'mainnet' }, 'B. Real money, nothing else set');
  run('cdp', { BACKD_NETWORK: 'mainnet', HELIUS_API_KEY: 'test-helius-key' }, 'C. Real money with the Coinbase key');
  run('commitment', { BACKD_COMMITMENT: 'finalized' }, 'D. Confirmation level');
  run('sanctions', {}, 'E. Sanctions list');
  const s = `\n${pass} passed, ${fail} failed`;
  out.push(s); console.log(s);
  fs.writeFileSync(new URL('./step13-real-money-log.txt', import.meta.url), out.join('\n') + '\n');
  process.exit(fail ? 1 : 0);
}

// ---------- child parts ----------
let failed = 0;
const check = (name, ok, detail = '') => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`); };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'backd-s13-'));
const json = async r => ({ status: r.status, body: await r.json().catch(() => null) });

async function server() {
  const { chain } = await import('../src/solana.mjs');
  chain.accountOwner = async () => null; // offline: no wallet has accounts yet
  const { startServer } = await import('../src/server.mjs');
  const srv = await startServer({ port: 0, watchEveryMs: 0, log: () => {} });
  const base = `http://localhost:${srv.port}`;
  const post = (p, b) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }).then(json);
  return { srv, base, post, get: p => fetch(base + p).then(json) };
}
const wallet = async () => (await (await import('@solana/kit')).generateKeyPairSigner()).address;

if (part === 'test') {
  const { NETWORK, USDC_MINT, COMMITMENT } = await import('../src/solana.mjs');
  const { X402_NETWORK, facilitatorChoice } = await import('../src/x402.mjs');
  const { PREFIX } = await import('../src/store.mjs');
  check('network is devnet, test money', NETWORK.id === 'devnet' && NETWORK.testMoney === true && /test money/.test(NETWORK.name));
  check('devnet USDC (Circle\'s test USDC)', String(USDC_MINT) === '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU');
  check('agent door network is Solana devnet', X402_NETWORK === 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1');
  check('confirmation level "confirmed" by default', COMMITMENT === 'confirmed');
  check('agent door uses PayAI on test money (no key needed)', facilitatorChoice().name === 'payai');
  check('Redis keys unchanged on test money', PREFIX() === 'backd');
  const { srv, post, get } = await server();
  const h = (await get('/health')).body;
  check('/health says TEST money', h?.testMoney === true && h?.money === 'TEST money (no value)' && h?.network === 'solana-devnet' && h?.realMoneyReady === undefined, JSON.stringify(h));
  check('/health: the database answers, no payment problems', h?.databaseAnswers === true && h?.paymentProblems?.rejected24h === 0 && h?.paymentProblems?.unfinished === 0, JSON.stringify(h?.paymentProblems));
  const { sql: q } = await import('../src/store.mjs');
  await q("insert into rejected (signature, reference, email, why, at) values ('sigTest', 'refTest', 'p@example.com', 'wrong amount', $1)", [Date.now()]);
  await q("insert into x402_lost (key, app, email, micro, at) values ('lostTest', 'app_x', 'p@example.com', 1000000, $1)", [Date.now() - 20 * 60e3]);
  const h2 = (await get('/health')).body;
  check('/health counts a rejected payment and an unfinished one (counts only, nothing personal)', h2?.paymentProblems?.rejected24h === 1 && h2?.paymentProblems?.unfinished === 1 && !/p@example|sigTest|refTest/.test(JSON.stringify(h2)), JSON.stringify(h2?.paymentProblems));
  await q("delete from rejected where signature = 'sigTest'"); await q("delete from x402_lost where key = 'lostTest'");
  const reg = await post('/v1/register', { name: 'Test App', wallet: await wallet() });
  check('test keys start sk_test_', /^sk_test_/.test(reg.body?.apiKey ?? ''), reg.status);
  const link = await post('/v1/pay-link', { appId: reg.body.appId, email: 'a@example.com', amount: '2' });
  check('payment link says test money (answer and wallet message)', link.body?.testMoney === true && link.body?.network === 'solana-devnet' && /test%20money/.test(link.body?.url), link.body?.url);
  const info = await post('/v1/app-info', { appId: reg.body.appId });
  check('widget\'s app info names the network', info.body?.testMoney === true && info.body?.network === 'solana-devnet');
  await srv.close?.(); process.exit(failed ? 1 : 0);
}

if (part === 'real') {
  const { NETWORK, USDC_MINT } = await import('../src/solana.mjs');
  const { X402_NETWORK, facilitatorChoice, agentSupport } = await import('../src/x402.mjs');
  const store = await import('../src/store.mjs');
  check('network is mainnet, real money', NETWORK.id === 'mainnet' && NETWORK.testMoney === false && NETWORK.name === 'Solana mainnet (real USDC)');
  check('mainnet USDC is Circle\'s real USDC', String(USDC_MINT) === 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
  check('agent door network is Solana mainnet', X402_NETWORK === 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp');
  check('wallets are asked for solana:mainnet', NETWORK.chain === 'solana:mainnet');
  check('Redis keys kept apart: backd:mainnet', store.PREFIX() === 'backd:mainnet');
  // its own database: the name is worked out from the test one, never the same
  process.env.DATABASE_URL = 'postgres://user@db.example.com/neondb?sslmode=require';
  check('own database next to the test one (neondb -> neondb_mainnet)', store.databaseName() === 'neondb_mainnet', store.databaseName());
  process.env.BACKD_MAINNET_DATABASE_URL = 'postgres://user@other.example.com/realmoney';
  check('or the database named in BACKD_MAINNET_DATABASE_URL', store.databaseName() === 'realmoney');
  delete process.env.DATABASE_URL; delete process.env.BACKD_MAINNET_DATABASE_URL;
  check('no payment service chosen: agent door is off', facilitatorChoice().name === 'off');
  process.env.BACKD_X402_FACILITATOR = 'cdp';
  check('Coinbase chosen without its key: still off', facilitatorChoice().name === 'off' && /CDP_API_KEY/.test(facilitatorChoice().why));
  process.env.BACKD_X402_FACILITATOR = 'http://evil.example.com';
  check('a plain-http payment service is refused', facilitatorChoice().name === 'off');
  delete process.env.BACKD_X402_FACILITATOR;
  process.env.VERCEL = '1'; // the hosted demo would fall back to the test wallet here: not on real money
  const { ensureDemoApp } = await import('../src/demo.mjs');
  check('no demo app on real money (even hosted)', await ensureDemoApp(() => {}) === null);
  delete process.env.VERCEL;
  const { srv, post, get } = await server();
  const h = (await get('/health')).body;
  check('/health says REAL money and what is missing', h?.testMoney === false && h?.money === 'REAL money' && h?.realMoneyReady === false
    && h.missing.some(m => /HELIUS/.test(m)) && h.missing.some(m => /agent payments/.test(m)) && h.usdcMint === 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', JSON.stringify(h));
  check('/health shows no keys or addresses', !/postgres:\/\/|api-key|sk_/.test(JSON.stringify(h)));
  check('/demo is gone on real money', (await get('/demo')).status === 404);
  const reg = await post('/v1/register', { name: 'Real App', wallet: await wallet() });
  check('real-money keys start sk_live_', /^sk_live_/.test(reg.body?.apiKey ?? '') && reg.body?.network === 'solana-mainnet', reg.status);
  const link = await post('/v1/pay-link', { appId: reg.body.appId, email: 'a@example.com', amount: '2' });
  check('payment link: real USDC, no "test money" in the wallet message', link.body?.testMoney === false && link.body.url.includes('spl-token=EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v') && !/test/.test(link.body.url));
  let err = null;
  try { await agentSupport({ app: reg.body.appId, email: 'a@example.com', amount: '2' }, null, { resourceUrl: 'x' }); } catch (e) { err = e; }
  check('agent door answers 503 "not switched on", nothing charged', err?.status === 503 && err?.code === 'agent_payments_off' && /Nothing was charged/.test(err.message), err?.code);
  const door = await get(`/api/x402/support?app=${reg.body.appId}`);
  check('the public agent door says agent payments are off', door.body?.agentPaymentsOn === false && door.body?.testMoney === false, JSON.stringify(door.body));
  const { MCP_INSTRUCTIONS } = await import('../src/mcp-hosted.mjs').catch(() => ({}));
  if (MCP_INSTRUCTIONS) check('plug-in tells agents it is real USDC', /Solana mainnet \(real USDC\)/.test(MCP_INSTRUCTIONS));
  await srv.close?.(); process.exit(failed ? 1 : 0);
}

if (part === 'cdp') {
  const crypto = await import('crypto');
  // A throwaway key in the shape Coinbase hands out for Ed25519 keys: base64 of seed + public key.
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const seed = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32), pub = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  process.env.CDP_API_KEY_ID = 'test-key-id-1234';
  process.env.CDP_API_KEY_SECRET = Buffer.concat([seed, pub]).toString('base64');
  const { facilitatorChoice, cdpAuthHeaders, CDP_FACILITATOR_URL } = await import('../src/x402.mjs');
  const f = facilitatorChoice();
  check('key set: Coinbase\'s facilitator, chosen on its own', f.name === 'cdp' && f.url === 'https://api.cdp.coinbase.com/platform/v2/x402');
  const hdrs = await cdpAuthHeaders()();
  const tok = hdrs.settle.Authorization.replace(/^Bearer /, '');
  const [h64, p64, s64] = tok.split('.');
  const head = JSON.parse(Buffer.from(h64, 'base64url')), claims = JSON.parse(Buffer.from(p64, 'base64url'));
  const sigOk = crypto.verify(null, Buffer.from(`${h64}.${p64}`), publicKey, Buffer.from(s64, 'base64url'));
  check('token signed with the key (EdDSA), named by key id', sigOk && head.alg === 'EdDSA' && head.kid === 'test-key-id-1234', JSON.stringify(head));
  check('token is for this one call, lives 2 minutes', claims.iss === 'cdp' && claims.sub === 'test-key-id-1234'
    && claims.uris?.[0] === 'POST api.cdp.coinbase.com/platform/v2/x402/settle' && claims.exp - claims.nbf === 120, JSON.stringify(claims));
  const sup = JSON.parse(Buffer.from(hdrs.supported.Authorization.split('.')[1], 'base64url'));
  check('verify and supported get their own tokens', sup.uris?.[0] === 'GET api.cdp.coinbase.com/platform/v2/x402/supported' && /x402\/verify$/.test(JSON.parse(Buffer.from(hdrs.verify.Authorization.split('.')[1], 'base64url')).uris[0]));
  // EC keys pasted into a host's settings often arrive with \n written out: still read
  const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const pem = ec.privateKey.export({ format: 'pem', type: 'pkcs8' }).replace(/\n/g, '\\n');
  const ecTok = (await cdpAuthHeaders('ec-key', pem)()).verify.Authorization.replace(/^Bearer /, '').split('.');
  check('EC (ES256) keys with written-out line breaks work too', crypto.verify('sha256', Buffer.from(`${ecTok[0]}.${ecTok[1]}`), { key: ec.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(ecTok[2], 'base64url')));
  // Pasted with quotes and spaces, or as Coinbase's whole downloaded key file: still the same key
  const { cdpKey } = await import('../src/x402.mjs');
  const fileKey = cdpKey('', JSON.stringify({ id: 'file-key-id', privateKey: process.env.CDP_API_KEY_SECRET }));
  const quoted = cdpKey(' "test-key-id-1234" ', ` '${process.env.CDP_API_KEY_SECRET}' `);
  check('keys pasted with quotes or as the downloaded key file are read right', fileKey.keyId === 'file-key-id' && fileKey.keySecret === process.env.CDP_API_KEY_SECRET
    && quoted.keyId === 'test-key-id-1234' && quoted.keySecret === process.env.CDP_API_KEY_SECRET);
  // The real wiring: the x402 library calls Coinbase's address with the token (network faked here)
  const seen = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (u, o = {}) => {
    if (String(u).startsWith(CDP_FACILITATOR_URL)) { seen.push({ u: String(u), auth: new Headers(o.headers).get('authorization') }); return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 }); }
    return realFetch(u, o);
  };
  const { srv, post, get } = await server();
  const h = (await get('/health')).body;
  check('/health: real money ready (Helius + Coinbase + sanctions list)', h?.agentPayments === 'cdp' && h?.realMoneyReady === true && h.missing.length === 0, JSON.stringify(h));
  const reg = await post('/v1/register', { name: 'Agent App', wallet: await wallet() });
  const r = await get(`/api/x402/support?app=${reg.body.appId}&email=a%40example.com&amount=2`);
  check('asks Coinbase what it supports, signed in', seen.some(s => s.u === `${CDP_FACILITATOR_URL}/supported` && /^Bearer ey/.test(s.auth ?? '')), JSON.stringify(seen.map(s => s.u)));
  check('Coinbase saying no: 503 "nothing was charged", not a crash', r.status === 503 && /Nothing was charged/.test(r.body?.message ?? ''), `${r.status} ${JSON.stringify(r.body)}`);
  await srv.close?.(); process.exit(failed ? 1 : 0);
}

if (part === 'commitment') {
  const { COMMITMENT } = await import('../src/solana.mjs');
  check('BACKD_COMMITMENT=finalized is used', COMMITMENT === 'finalized');
  const r = spawnSync(process.execPath, ['-e', "import('./src/solana.mjs')"], { cwd: path.join(path.dirname(ME), '..'), env: { ...process.env, BACKD_COMMITMENT: 'processed' }, encoding: 'utf8' });
  check('a wrong confirmation level stops Backd from starting', r.status !== 0 && /BACKD_COMMITMENT must be confirmed or finalized/.test(r.stderr));
  const r2 = spawnSync(process.execPath, ['-e', "import('./src/solana.mjs')"], { cwd: path.join(path.dirname(ME), '..'), env: { ...process.env, BACKD_NETWORK: 'mainet' }, encoding: 'utf8' });
  check('a mistyped network stops Backd from starting', r2.status !== 0 && /BACKD_NETWORK must be devnet or mainnet/.test(r2.stderr));
  process.exit(failed ? 1 : 0);
}

if (part === 'sanctions') {
  const { srv, post } = await server();
  const reg0 = await post('/v1/register', { name: 'Blocked App', wallet: SANCTIONED });
  check('a sanctioned wallet can\'t register', reg0.status === 403 && reg0.body?.error === 'sanctioned_wallet', JSON.stringify(reg0.body));
  const { checkWallet } = await import('../src/developers.mjs');
  let e1 = null; try { await checkWallet(SANCTIONED); } catch (e) { e1 = e; }
  check('payout wallet changes are checked the same way (dashboard uses checkWallet)', e1?.code === 'sanctioned_wallet');
  // An app whose wallet is listed later: no new payment links, no agent payments
  const { registerDeveloper } = await import('../src/access.mjs');
  const later = await wallet();
  const { appId } = await registerDeveloper({ name: 'Listed Later', wallet: later, minUsdc: 1 });
  const before = await post('/v1/pay-link', { appId, email: 'a@example.com', amount: '2' });
  const { refreshSanctionsList, isSanctioned, sanctionsListInfo } = await import('../src/sanctions.mjs');
  const snap = JSON.parse(fs.readFileSync(new URL('../src/data/ofac-solana.json', import.meta.url))).addresses;
  const fakeMirror = list => async u => new Response(/_SOL\.txt$/.test(u) ? list.join('\n') + '\n' : '0x983a81ca6FB1e441266D2FbcB7D8E530AC2E05A2\n1CF46Rfbp97absrs7zb7dFfZS6qBXUm9EP\n', { status: 200 });
  const r = await refreshSanctionsList(fakeMirror([...snap, later]));
  check('daily refresh keeps only Solana addresses and adds new ones', r.addresses === snap.length + 1 && await isSanctioned(later) && !(await isSanctioned('0x983a81ca6FB1e441266D2FbcB7D8E530AC2E05A2')));
  const after = await post('/v1/pay-link', { appId, email: 'a@example.com', amount: '2' });
  check('listed later: payment links stop', before.status === 200 && after.status === 403 && after.body?.error === 'sanctioned_wallet', `${before.status} -> ${after.status}`);
  const { agentSupport } = await import('../src/x402.mjs');
  let e2 = null; try { await agentSupport({ app: appId, email: 'a@example.com', amount: '2' }, null, { resourceUrl: 'x' }); } catch (e) { e2 = e; }
  check('listed later: agent payments stop', e2?.code === 'sanctioned_wallet');
  let e3 = null; try { await refreshSanctionsList(fakeMirror([])); } catch (e) { e3 = e; }
  check('an empty download is refused, old list kept', /looks broken/.test(e3?.message ?? '') && await isSanctioned(later) && (await sanctionsListInfo()).addresses === snap.length + 1);
  let e4 = null; try { await refreshSanctionsList(async () => new Response('', { status: 503 })); } catch (e) { e4 = e; }
  check('a failed download keeps the old list', /HTTP 503/.test(e4?.message ?? '') && await isSanctioned(later));
  await srv.close?.(); process.exit(failed ? 1 : 0);
}
