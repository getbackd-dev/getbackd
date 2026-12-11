import fs from 'fs';
import { USDC_MINT, createRequest, watchOnce, isActive, orphans } from '../src/matching.mjs';
import { sql } from '../src/store.mjs';
import { snapshot as db } from './_records.mjs';
const { loadKey, payLink, sendSol, ata } = await import('../tools/wallet-sim.mjs');
const { chain, usdcAccountOf, parseSolanaPayUrl, solanaPayUrl, newReference } = await import('../src/solana.mjs');

const dev = await loadKey('developer'), A = await loadKey('supporterA'), B = await loadKey('supporterB');
const out = []; const log = (...a) => { const s = a.join(' '); console.log(s); out.push(s); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function watchUntil(cond, maxSec = 60) {
  const t = Date.now();
  while ((Date.now() - t) / 1e3 < maxSec) { await watchOnce(log); if (await cond()) return (Date.now() - t) / 1e3; await sleep(2000); }
  return null;
}
const DBF = process.env.BACKD_DB || 'db.json'; fs.existsSync(DBF) && fs.unlinkSync(DBF);

log('== Setup');
log('developer', dev.address);
const usdcA = { amount: await chain.tokenBalance(await usdcAccountOf(A.address)) };
log('supporter A has', Number(usdcA.amount) / 1e6, 'USDC,', (await Number(await chain.solBalance(A.address))) / 1e9, 'SOL');
// fund B with a little SOL + USDC so two separate wallets can pay at once
if ((await Number(await chain.solBalance(B.address))) < 0.05e9)
  await sendSol(A, B.address, 0.1);
const bFund = await createRequest('setup@internal', B.address); // reuse wallet sim to move USDC A->B
await payLink(bFund.url, A, 3);
// a fake "not USDC" token for the wrong-token test
let fakeMint;
// (made once by an earlier run and kept in keys/fakemint.txt; A holds 1000 of it)
if (fs.existsSync('keys/fakemint.txt')) fakeMint = fs.readFileSync('keys/fakemint.txt', 'utf8').trim();
else throw new Error('keys/fakemint.txt missing: copy it from the shared devnet-wallets folder');
await sql('delete from pay_links'); // forget the setup request

log('\n== Test 1: one supporter, name-your-price 2 USDC');
const r1 = await createRequest('alice@example.com', dev.address);
log('link:', r1.url);
let t0 = Date.now(); const sig1 = await payLink(r1.url, A, 2);
log('paid, confirmed in', ((Date.now() - t0) / 1e3).toFixed(1), 's ->', sig1);
let w = await watchUntil(async () => await isActive('alice@example.com', dev.address));
log('alice active?', await isActive('alice@example.com', dev.address), w != null ? `(matched ${w.toFixed(1)}s after confirmation)` : '');

log('\n== Test 2: three emails paying at the same moment (two from the same wallet)');
const rb = await createRequest('bob@example.com', dev.address);
const rc = await createRequest('carol@example.com', dev.address);
const rd = await createRequest('dave@example.com', dev.address);
t0 = Date.now();
await Promise.all([payLink(rb.url, A, 1.5), payLink(rc.url, B, 2.5), payLink(rd.url, A, 0.75)]);
log('all three confirmed in', ((Date.now() - t0) / 1e3).toFixed(1), 's');
await watchUntil(async () => (await Promise.all(['bob', 'carol', 'dave'].map(n => isActive(`${n}@example.com`, dev.address)))).every(Boolean));
const P = Object.values((await db()).payments);
for (const n of ['bob', 'carol', 'dave']) { const p = P.find(x => x.email === `${n}@example.com`);
  log(`${n}: active=${await isActive(`${n}@example.com`, dev.address)} amount=${p?.amountUsdc} payer=${p?.payer.slice(0, 6)}…`); }

log('\n== Test 3: wrong token (pays with a non-USDC token using a valid reference)');
const re = await createRequest('erin@example.com', dev.address);
await payLink(re.url, A, 5, { mintOverride: fakeMint });
await watchUntil(async () => Object.values((await db()).rejected).some(r => r.email === 'erin@example.com'), 30);
log('erin active?', await isActive('erin@example.com', dev.address));

log('\n== Test 4: right token, wrong recipient (USDC sent to someone else with the reference)');
const rf = await createRequest('frank@example.com', dev.address);
await payLink(rf.url, A, 1, { recipientOverride: B.address });
await watchUntil(async () => Object.values((await db()).rejected).some(r => r.email === 'frank@example.com'), 30);
log('frank active?', await isActive('frank@example.com', dev.address));

log('\n== Test 5: zero amount');
const rz = await createRequest('zed@example.com', dev.address);
await payLink(rz.url, A, 0);
await watchUntil(async () => Object.values((await db()).rejected).some(r => r.email === 'zed@example.com'), 30);
log('zed active?', await isActive('zed@example.com', dev.address));

log('\n== Test 6: unknown reference (USDC paid to developer with a reference Backd never issued)');
const fakeRef = await newReference();
const url6 = solanaPayUrl({ recipient: dev.address, splToken: USDC_MINT, reference: fakeRef });
const sig6 = await payLink(url6, A, 1);
await watchOnce(log);
const orph = await orphans(dev.address);
log('matched to any email?', Object.values((await db()).payments).some(p => p.signature === sig6));
log('flagged as orphan payment?', orph.includes(sig6));

log('\n== Test 7: request created, never paid');
await createRequest('gina@example.com', dev.address);
await watchOnce(log);
log('gina active?', await isActive('gina@example.com', dev.address));

log('\n== Test 8: replay safety (watcher runs again 3x, nothing double-counted)');
const before = Object.keys((await db()).payments).length;
for (let i = 0; i < 3; i++) await watchOnce(log);
log('payments before', before, 'after', Object.keys((await db()).payments).length);

log('\n== Test 9: email typed with different case/spaces');
log("isActive('  Alice@Example.COM ', dev.address) ->", await isActive('  Alice@Example.COM ', dev.address));

log('\n== Summary');
const d = (await db());
log('supporters:', JSON.stringify(Object.values(d.supporters).map(s => [s.email, new Date(s.activeUntil).toISOString().slice(0, 10)])));
log('rejected:', JSON.stringify(Object.values(d.rejected).map(r => [r.email, r.why])));
fs.writeFileSync('test/step1-log.txt', out.join('\n'));
