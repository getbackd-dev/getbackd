// Step 2 end-to-end test: real devnet USDC payment -> email code -> developer asks "active?".
// Runs the real HTTP API in-process. Codes come from the log mailbox (no real email yet).
import fs from 'fs';
process.env.BACKD_DB ??= 'db-step2.json';
process.env.BACKD_SECRET ??= 'test-secret-' + Math.random();
process.env.BACKD_QUIET = '1';
delete process.env.RESEND_API_KEY; delete process.env.BACKD_EMAIL; // codes go to the in-memory outbox
fs.existsSync(process.env.BACKD_DB) && fs.unlinkSync(process.env.BACKD_DB);
const { USDC_MINT } = await import('../src/matching.mjs');
const { loadKey, payLink, sendSol, ata } = await import('../tools/wallet-sim.mjs');
const { chain, usdcAccountOf, parseSolanaPayUrl, solanaPayUrl, newReference } = await import('../src/solana.mjs');
const { registerDeveloper } = await import('../src/access.mjs');
const { outbox } = await import('../src/email.mjs');
const { _travel, _resetClock, sql } = await import('../src/store.mjs');
const { startServer } = await import('../src/server.mjs');

const out = []; const log = (...a) => { const s = a.join(' '); console.log(s); out.push(s); };
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { ok ? pass++ : fail++; log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`); };
const sleep = ms => new Promise(r => setTimeout(r, ms));

const devWallet = (await loadKey('developer')).address, A = await loadKey('supporterA');
const otherWallet = (await loadKey('supporterB')).address; // stands in for a second, unrelated app's wallet
const app = await registerDeveloper({ name: 'Demo App', wallet: devWallet });
const app2 = await registerDeveloper({ name: 'Other App', wallet: otherWallet });
const srv = await startServer({ port: 0, watchEveryMs: 2000, log });
const base = `http://localhost:${srv.port}`;
async function call(path, body, key) {
  const r = await fetch(base + path, { method: 'POST', body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) } });
  return { status: r.status, ...(await r.json()) };
}
const lastCode = email => outbox.filter(m => m.email === email).at(-1)?.code;
async function unlock(a, email) {
  const s = await call('/v1/unlock/start', { appId: a.appId, email });
  if (!s.sent) return s;
  return call('/v1/unlock/verify', { appId: a.appId, email, code: lastCode(email.trim().toLowerCase()) });
}
const access = (a, token) => call('/v1/access', { unlockToken: token }, a.apiKey);

log('== Setup');
log('developer wallet', devWallet);
const usdc = await Number(await chain.tokenBalance(await usdcAccountOf(A.address))) / 1e6;
const sol = (await Number(await chain.solBalance(A.address))) / 1e9;
log(`test supporter wallet ${A.address} has ${usdc} USDC, ${sol} SOL`);
const onChain = usdc >= 2 && sol >= 0.01;
if (!onChain) log('!! supporter wallet not funded: on-chain tests will be skipped');

log('\n== 1. Real payment on devnet, then unlock with an email code');
let aliceToken;
if (onChain) {
  const link = await call('/v1/pay-link', { appId: app.appId, email: 'alice@example.com' });
  check('pay link needs no email code', !!link.url && outbox.length === 0);
  const t0 = Date.now();
  const sig = await payLink(link.url, A, 2);
  log(`  alice paid 2 USDC: ${sig}`);
  let matched = false;
  for (let i = 0; i < 30 && !matched; i++) { await sleep(1000); matched = (await sql('select 1 from payments where signature = $1', [sig])).length === 1; }
  check('watcher matched the payment', matched, `${((Date.now() - t0) / 1e3).toFixed(1)}s after sending`);
  const v = await unlock(app, 'alice@example.com');
  aliceToken = v.unlockToken;
  check('correct code gives an unlock token', !!aliceToken);
  const a = await access(app, aliceToken);
  check('developer asks: alice active?  -> YES', a.active === true, `active until ${a.activeUntil?.slice(0, 10)}`);
} else log('  SKIPPED (no test funds)');

log('\n== 2. Verified email that never paid');
const bob = await unlock(app, 'bob@example.com');
check('bob can verify his email', !!bob.unlockToken);
check('developer asks: bob active?  -> NO', (await access(app, bob.unlockToken)).active === false);

log('\n== 3. Someone types a paying email they do not own');
await call('/v1/unlock/start', { appId: app.appId, email: 'carol@example.com' });
const guess = await call('/v1/unlock/verify', { appId: app.appId, email: 'carol@example.com', code: '000000' === lastCode('carol@example.com') ? '111111' : '000000' });
check('wrong code is refused', guess.status === 400 && guess.error === 'wrong_code', guess.message);

log('\n== 4. Five wrong tries lock the code');
for (let i = 0; i < 4; i++) await call('/v1/unlock/verify', { appId: app.appId, email: 'carol@example.com', code: 'x' + i });
const afterLock = await call('/v1/unlock/verify', { appId: app.appId, email: 'carol@example.com', code: lastCode('carol@example.com') });
check('even the right code fails after 5 wrong tries', afterLock.error === 'locked', afterLock.message);

log('\n== 5. Codes expire after 10 minutes');
await call('/v1/unlock/start', { appId: app.appId, email: 'dave@example.com' });
_travel(11 * 60e3);
const late = await call('/v1/unlock/verify', { appId: app.appId, email: 'dave@example.com', code: lastCode('dave@example.com') });
check('code used 11 minutes later is refused', late.error === 'expired', late.message);

log('\n== 6. A code works only once');
const e6 = 'erin@example.com';
await call('/v1/unlock/start', { appId: app.appId, email: e6 });
const c6 = lastCode(e6);
const first = await call('/v1/unlock/verify', { appId: app.appId, email: e6, code: c6 });
const second = await call('/v1/unlock/verify', { appId: app.appId, email: e6, code: c6 });
check('second use of the same code is refused', !!first.unlockToken && second.error === 'no_code');

log('\n== 7. Code request limits');
const f = 'frank@example.com';
await call('/v1/unlock/start', { appId: app.appId, email: f });
const quick = await call('/v1/unlock/start', { appId: app.appId, email: f });
check('second code within 60s is refused', quick.status === 429, quick.message);
for (let i = 0; i < 4; i++) { _travel(61e3); await call('/v1/unlock/start', { appId: app.appId, email: f }); }
_travel(61e3);
const sixth = await call('/v1/unlock/start', { appId: app.appId, email: f });
check('6th code in one hour is refused', sixth.status === 429 && sixth.error === 'too_many', sixth.message);

log('\n== 8. Only the developer\'s server can ask');
const noKey = await call('/v1/access', { unlockToken: bob.unlockToken });
const badKey = await call('/v1/access', { unlockToken: bob.unlockToken }, 'sk_test_madeup');
check('no API key -> refused', noKey.status === 401);
check('wrong API key -> refused', badKey.status === 401);

log('\n== 9. Forged or borrowed tokens');
const token = aliceToken ?? bob.unlockToken;
const [body, sig] = token.slice(3).split('.');
const forged = 'ut_' + Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url')), email: 'mallory@example.com' })).toString('base64url') + '.' + sig;
check('token with a changed email is refused', (await access(app, forged)).error === 'bad_token');
check('token from app 1 used with app 2\'s key is refused', (await access(app2, token)).error === 'wrong_app');

log('\n== 10. Paying one app does not unlock another app');
if (onChain) {
  const a2 = await unlock(app2, 'alice@example.com');
  check('alice at Other App -> NO', (await access(app2, a2.unlockToken)).active === false);
} else log('  SKIPPED (no test funds)');

log('\n== 11. Email typed with different case and spaces');
if (onChain) {
  const v = await unlock(app, '  Alice@Example.COM ');
  const r = await access(app, v.unlockToken);
  check('"  Alice@Example.COM " -> same supporter, YES', r.active === true && r.email === 'alice@example.com');
} else log('  SKIPPED (no test funds)');

log('\n== 12. The 30-day rule');
if (onChain) {
  _resetClock(); _travel(29 * 864e5);
  check('29 days after paying -> YES', (await access(app, aliceToken)).active === true);
  _travel(2 * 864e5);
  check('31 days later the old unlock token has expired', (await access(app, aliceToken)).error === 'bad_token');
  const again = await unlock(app, 'alice@example.com');
  check('31 days after paying, verified again -> NO (needs to support again)', (await access(app, again.unlockToken)).active === false);
} else log('  SKIPPED (no test funds)');

log(`\n== Summary: ${pass} passed, ${fail} failed${onChain ? '' : ' (on-chain tests skipped)'}`);
fs.writeFileSync('test/step2-log.txt', out.join('\n') + '\n');
await srv.close();
process.exit(fail ? 1 : 0);
