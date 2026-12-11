// Step 16: fixes from the pre-launch security review (2026-12-08). Offline: Solana and the facilitator are fakes,
// so nothing is spent and no keys are needed.
//   A. Fair share of the free fee-free allowance: one paying wallet gets at most BACKD_FEE_COVER_PER_WALLET_DAY
//      fee-free payments a day, one app at most BACKD_FEE_COVER_PER_APP a month. Past that the usual payment is
//      built (the supporter's wallet pays the tiny fee) and a signed fee-free payment is refused before it
//      reaches the facilitator, with cover_unavailable (the widget then asks for the usual payment).
//      Before this, anyone could use up the whole month's 1,000 for every app with a $0.01 app of their own.
//   C. Agent door (x402): the same per-app share, counted together with fee-free Support payments (503
//      agent_payments_paused for that app, before any 402 is offered), and at most BACKD_AGENT_PER_WALLET_DAY
//      agent payments per agent wallet a day (429 agent_wallet_limit). Nothing reaches the facilitator past either.
//   B. Wallets on the US sanctions list (OFAC) can't be handed a payment to sign, fee-free or not
//      (developers' wallets were already checked; now paying wallets are too).
import fs from 'fs';
import os from 'os';
import path from 'path';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backd-sec-'));
process.env.BACKD_DB = path.join(dir, 'db.json');
process.env.BACKD_SECRET = 'test-secret-' + Math.random();
process.env.BACKD_QUIET = '1';
delete process.env.VERCEL; delete process.env.RAILWAY_ENVIRONMENT; delete process.env.CDP_API_KEY_ID; delete process.env.CDP_API_KEY_SECRET;
delete process.env.BACKD_FEE_COVER; delete process.env.BACKD_FEE_COVER_MONTHLY;
process.env.BACKD_FEE_COVER_PER_WALLET_DAY = '2';
process.env.BACKD_FEE_COVER_PER_APP = '3';
process.env.BACKD_AGENT_PER_WALLET_DAY = '2';

const K = await import('@solana/kit');
const { chain, usdcAccountOf, USDC_MINT } = await import('../src/solana.mjs');
const { startServer } = await import('../src/server.mjs');
const { setFacilitator, X402_NETWORK, payerSignatures, settlesThisMonth, agentSupport } = await import('../src/x402.mjs');
const { registerDeveloper } = await import('../src/access.mjs');
const { sql } = await import('../src/store.mjs');
const { _coverUp } = await import('../src/feecover.mjs');

const out = []; const log = (...a) => { const s = a.join(' '); console.log(s); out.push(s); };
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { ok ? pass++ : fail++; log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`); };

// ---------- fakes ----------
const feePayer = (await K.generateKeyPairSigner()).address;
let settled = 0, verified = 0;
const txs = {};
setFacilitator({
  getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: 'exact', network: X402_NETWORK, extra: { feePayer } }], extensions: [], signers: {} }),
  verify: async () => { verified++; return { isValid: true, payer: 'x' }; },
  settle: async (p, r) => {
    settled++;
    const sig = 'sig' + Math.random().toString(36).slice(2).padEnd(60, 'x');
    const ata = String(await usdcAccountOf(r.payTo));
    txs[sig] = { err: null, blockTime: Math.floor(Date.now() / 1000), accountKeys: [feePayer, ata], signatures: [sig, ...payerSignatures(p)],
      preTokenBalances: [{ accountIndex: 1, mint: String(USDC_MINT), amount: '0' }], postTokenBalances: [{ accountIndex: 1, mint: String(USDC_MINT), amount: r.amount }] };
    return { success: true, transaction: sig, network: r.network, payer: 'x' };
  },
});
_coverUp();
const blockhash = (await K.generateKeyPairSigner()).address; // any 32-byte base58 value will do offline
chain.tokenBalance = async () => 1_000_000_000n;
chain.solBalance = async () => 1_000_000_000n;
chain.accountOwner = async () => 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
chain.recentPriorityFees = async () => [];
chain.latestBlockhash = async () => ({ blockhash, lastValidBlockHeight: 1000n });
chain.getTransaction = async sig => txs[sig] ?? null;
chain.signaturesFor = async () => [];

const devWallet = (await K.generateKeyPairSigner()).address, dev2Wallet = (await K.generateKeyPairSigner()).address;
const app = await registerDeveloper({ name: 'Acme', wallet: devWallet, minUsdc: 0.01 });
const app2 = await registerDeveloper({ name: 'Other', wallet: dev2Wallet, minUsdc: 0.01 });
// a paying wallet that is "on the sanctions list" for this test (the list is read from the database)
const listed = await K.generateKeyPairSigner();
await sql(`insert into meta (k, v) values ('ofac_solana', $1) on conflict (k) do update set v = excluded.v`,
  [JSON.stringify({ addresses: [String(listed.address)], at: Date.now(), source: 'test' })]);

const srv = await startServer({ port: 0, watchEveryMs: 0, log: () => {} });
const base = `http://localhost:${srv.port}`;
async function call(p, body, appId = app.appId) {
  const r = await fetch(base + p, { method: 'POST', body: JSON.stringify({ appId, ...body }), headers: { 'Content-Type': 'application/json', Origin: base } });
  return { status: r.status, ...(await r.json()) };
}
const newLink = async (appId = app.appId, email = 'fan@example.com') => { const l = await call('/v1/pay-link', { email, amount: '0.01' }, appId); return { appId, reference: l.reference, claim: l.claim }; };
const sign = async (t, signer) => {
  const tx = K.getTransactionDecoder().decode(K.getBase64Encoder().encode(t));
  return Buffer.from(K.getTransactionEncoder().encode(await K.partiallySignTransaction([signer.keyPair], tx))).toString('base64');
};
// one fee-free payment, start to finish, from `who` to the link's app: what the server said at each step
async function payCovered(who, appId = app.appId) {
  const L = await newLink(appId);
  const built = await call('/v1/pay-tx', { reference: L.reference, claim: L.claim, account: who.address, covered: true }, appId);
  if (!built.covered) return { built };
  const sent = await call('/v1/pay-covered', { reference: L.reference, claim: L.claim, transaction: await sign(built.transaction, who) }, appId);
  return { built, sent, status: await call('/v1/pay-status', { reference: L.reference, claim: L.claim }, appId) };
}

log('== A. Fair share of the free fee-free allowance (offline: 2 per wallet a day, 3 per app a month for this test)');
const w1 = await K.generateKeyPairSigner(), w2 = await K.generateKeyPairSigner(), w3 = await K.generateKeyPairSigner();
const p1 = await payCovered(w1), p2 = await payCovered(w1);
check('a wallet\'s first fee-free payments go through as before (paid, unlock token)', p1.sent?.sent === true && p1.status?.status === 'paid' && p2.status?.status === 'paid' && !!p2.status?.unlockToken);
const p3 = await payCovered(w1);
check('past its daily share, the same wallet gets the usual payment (its own wallet as fee payer)', p3.built && !p3.built.covered && !!p3.built.transaction
  && K.getCompiledTransactionMessageDecoder().decode(K.getTransactionDecoder().decode(K.getBase64Encoder().encode(p3.built.transaction)).messageBytes).staticAccounts.map(String)[0] === String(w1.address));
// a fee-free transfer built while under the share, signed after the share ran out: refused before the facilitator
const L = await newLink();
const early = await call('/v1/pay-tx', { reference: L.reference, claim: L.claim, account: w2.address, covered: true });
const pA = await payCovered(w2);
const before = settled, verifiedBefore = verified;
const late = await call('/v1/pay-covered', { reference: L.reference, claim: L.claim, transaction: await sign(early.transaction, w2) });
check('a signed fee-free payment past the share: cover_unavailable (the widget falls back), nothing reaches the facilitator',
  early.covered && pA.status?.status === 'paid' && late.status === 503 && late.error === 'cover_unavailable' && settled === before && verified === verifiedBefore, JSON.stringify(late).slice(0, 90));
check('the app has used 3 of its 3 this month: a fresh wallet now also gets the usual payment', !(await payCovered(w3)).built.covered);
const other = await payCovered(w3, app2.appId);
check('another app is not affected: the same fresh wallet pays it fee-free', other.status?.status === 'paid');
check('the monthly total still counts every try handed to the facilitator', (await settlesThisMonth()) === settled && settled === 4, `${settled}`);
check('payments recorded as fee-free, one per link', (await sql("select count(*)::int as n from payments where via = 'feecover'"))[0].n === 4);

log('\n== B. Paying wallets on the sanctions list');
const Ls = await newLink(app2.appId);
const s1 = await call('/v1/pay-tx', { reference: Ls.reference, claim: Ls.claim, account: listed.address, covered: true }, app2.appId);
const s2 = await call('/v1/pay-tx', { reference: Ls.reference, claim: Ls.claim, account: listed.address }, app2.appId);
check('fee-free and usual payment: both refused with sanctioned_wallet (403)', s1.status === 403 && s1.error === 'sanctioned_wallet' && s2.status === 403 && s2.error === 'sanctioned_wallet');
check('a wallet not on the list still gets its payment', (await call('/v1/pay-tx', { reference: Ls.reference, claim: Ls.claim, account: w3.address }, app2.appId)).transaction?.length > 100);

log('\n== C. Agent door (x402): same per-app share, per-wallet day');
const dev3Wallet = (await K.generateKeyPairSigner()).address;
const app3 = await registerDeveloper({ name: 'Agents', wallet: dev3Wallet, minUsdc: 0.01 });
const ask = (appId = app3.appId) => ({ app: appId, email: 'person@example.com', amount: '0.01' });
const door = (a, payment = null) => agentSupport(a, payment, { resourceUrl: 'https://example.test/x', ip: '203.0.113.9' }).catch(e => ({ status: e.status, body: { error: e.code } }));
// an agent's signed payment: the same transfer shape x402 uses (facilitator pays the fee), signed by the agent
async function agentPays(agent, appId = app3.appId) {
  const first = await door(ask(appId));
  if (first.status !== 402) return first;
  const Lx = await newLink(appId);
  const t = await call('/v1/pay-tx', { reference: Lx.reference, claim: Lx.claim, account: agent.address, covered: true }, appId);
  if (!t.covered) return { status: 0, body: { error: 'no fee-free transfer to sign in the test' } };
  return door(ask(appId), { x402Version: 2, accepted: first.body.accepts[0], payload: { transaction: await sign(t.transaction, agent) } });
}
const a1 = await K.generateKeyPairSigner(), a2 = await K.generateKeyPairSigner();
const r1 = await agentPays(a1), r2 = await agentPays(a1);
check('an agent wallet\'s first payments go through (Supporter access)', r1.status === 200 && r1.body.supporter === true && r2.status === 200, `${r1.status} ${r2.status}`);
let s0 = settled;
const r3 = await agentPays(a1);
check('the same agent wallet past its day: 429 agent_wallet_limit, nothing sent', r3.status === 429 && r3.body.error === 'agent_wallet_limit' && settled === s0, `${r3.status} ${r3.body.error}`);
const r4 = await agentPays(a2);
check('another agent wallet still pays this app (its 3rd of 3 this month)', r4.status === 200, `${r4.status} ${r4.body?.error ?? ''}`);
s0 = settled;
const r5 = await door(ask());
check('this app\'s share used: 503 agent_payments_paused before any 402, nothing sent', r5.status === 503 && r5.body.error === 'agent_payments_paused' && settled === s0, `${r5.status} ${r5.body.error}`);
check('...and its Support button now builds the usual payment (one share for both)', !(await payCovered(await K.generateKeyPairSigner(), app3.appId)).built.covered);
const r6 = await door(ask(app.appId));
check('an app whose share went on fee-free Support payments: agent door paused too', r6.status === 503 && r6.body.error === 'agent_payments_paused');
check('every try handed to the facilitator is in the one monthly total', (await settlesThisMonth()) === settled, `${settled}`);

await srv.close();
log(`\n${pass} passed, ${fail} failed`);
fs.writeFileSync(new URL('./step16-security-review-log.txt', import.meta.url), out.join('\n') + '\n');
process.exit(fail ? 1 : 0);
