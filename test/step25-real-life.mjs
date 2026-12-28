// Step 25: what real people do (found with pretend supporters, 2026-12-27). Runs offline, with a pretend chain. Checks:
//   A. Amounts as people type them: "5,50" is 5.50, never 550
//   B. Paying after the link's 30 minutes: the person still gets their access (email code, or the daily sweep)
//   C. In a browser: an email that doesn't support the app isn't told "unlocked"; a payment to the code from before
//      "Change amount" still opens the thank-you; a stray comma after the email doesn't stick
//   D. "Did you mean gmail.com?" for a likely slip in the email: suggested, one tap fixes it, never forced
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import http from 'http';
import { createRequire } from 'module';
import { execSync } from 'child_process';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backd-life-'));
process.env.BACKD_DB = path.join(dir, 'db.json');
process.env.BACKD_SECRET = 'test-secret-' + Math.random();
for (const k of ['RESEND_API_KEY', 'BACKD_EMAIL', 'VERCEL', 'RAILWAY_ENVIRONMENT', 'CDP_API_KEY_ID', 'CDP_API_KEY_SECRET', 'BACKD_X402_FACILITATOR']) delete process.env[k];
process.env.BACKD_QUIET = '1';

const { chain, USDC_MINT, usdcAccountOf, parseSolanaPayUrl } = await import('../src/solana.mjs');
const { now, sql, _travel } = await import('../src/store.mjs');
const { plant } = await import('./_records.mjs');
const { outbox } = await import('../src/email.mjs');
const S = await import('../src/server.mjs');
// the pretend chain: what payLink() below put on it, and nothing else
const txs = new Map(), seen = new Map();
let looks = 0;
chain.accountOwner = async () => null;
chain.signaturesFor = async a => (looks++, (seen.get(String(a)) ?? []).map(signature => ({ signature, err: null })));
chain.getTransaction = async s => txs.get(s) ?? null;
async function payLink(url, amount) {
  const p = parseSolanaPayUrl(url), ref = String([p.reference].flat()[0]), signature = 'sig' + crypto.randomBytes(8).toString('hex');
  const usdc = v => [{ accountIndex: 1, mint: String(USDC_MINT), amount: String(v) }];
  txs.set(signature, { err: null, blockTime: Math.floor(now() / 1000), accountKeys: ['payer', String(await usdcAccountOf(String(p.recipient))), ref], signatures: [signature], preTokenBalances: usdc(0), postTokenBalances: usdc(Math.round((amount ?? Number(p.amount)) * 1e6)) });
  for (const k of [ref, String(await usdcAccountOf(String(p.recipient)))]) seen.set(k, [signature, ...(seen.get(k) ?? [])]); // as on the real chain: under the payment code and the developer's USDC account
}

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { ok ? pass++ : fail++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`); };
const srv = await S.startServer({ port: 0, watchEveryMs: 0, log: () => {} });
const base = `http://localhost:${srv.port}`;
process.env.BACKD_PUBLIC_URL = base;
const WALLET = 'A8LJtsii87rzV9rUWRA1hgYYz26qRJfbk1Poxh8WcEpE', APP = 'app_00000000000000aa', KEY = 'sk_test_' + 'a'.repeat(48), MIN = 60e3;
await plant({ developers: { [APP]: { appId: APP, name: 'Acme Notes', wallet: WALLET, apiKeyHash: crypto.createHash('sha256').update(KEY).digest('hex') } } });
const post = async (p, body) => { const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, ...(await r.json()) }; };
const link = (email, amount = '5') => post('/v1/pay-link', { appId: APP, email, amount });
const status = l => post('/v1/pay-status', { appId: APP, reference: l.reference, claim: l.claim });
const code = email => outbox.filter(m => m.email === email && m.code).at(-1)?.code;
const unlock = async email => { await post('/v1/unlock/start', { appId: APP, email }); return post('/v1/unlock/verify', { appId: APP, email, code: code(email) }); };
const linkRow = async l => (await sql('select * from pay_links where reference = $1', [l.reference]))[0];

console.log('== B. Paying after the 30 minutes');
const never = await unlock('never@example.com');
check('someone who never paid: the code is right, and the answer says they have no access', !!never.unlockToken && never.active === false);
const l1 = await link('late@example.com'), l2 = await link('sweep@example.com'), l3 = await link('left@example.com');
_travel(31 * MIN);
check('after 31 minutes the page is told the link expired', (await status(l1)).status === 'expired' && (await status(l2)).status === 'expired');
await payLink(l1.url); await payLink(l2.url);
const lateUnlock = await unlock('late@example.com');
check('paid after that: typing an email code finds the payment', lateUnlock.active === true, JSON.stringify(lateUnlock.active));
check('and it is saved like any other payment', (await linkRow(l1)).status === 'paid' && (await sql('select * from payments where email = $1', ['late@example.com'])).length === 1);
check('another person\'s code doesn\'t look at this one', (await linkRow(l2)).status === 'expired');
await fetch(base + '/api/cron');
check('the daily sweep finds a late payment by itself', (await linkRow(l2)).status === 'paid' && (await unlock('sweep@example.com')).active === true);
check('a link nobody paid stays expired', (await linkRow(l3)).status === 'expired');
_travel(2 * MIN); // a new code can be asked for once a minute
const again = await unlock('late@example.com');
check('looking again doesn\'t count the payment twice', again.active === true && (await sql('select * from payments where email = $1', ['late@example.com'])).length === 1);
_travel(3 * 864e5); await payLink(l3.url); looks = 0;
check('links older than two days aren\'t looked at any more', (await unlock('left@example.com')).active === false && looks === 0, `${looks} looks`);

let chromium;
try { chromium = createRequire(import.meta.url)('playwright').chromium; }
catch { try { chromium = createRequire(execSync('npm root -g', { stdio: 'pipe' }).toString().trim() + '/')('playwright').chromium; } catch {} }
if (!chromium) console.log('SKIP  browser checks (Playwright not installed)');
else {
  const host = http.createServer((q, r) => { r.setHeader('Content-Type', 'text/html'); r.end(`<!doctype html><html lang="en"><title>App</title><body><script type="module" src="${base}/widget/backd-widget.mjs"></script><backd-support app-id="${APP}"></backd-support></body></html>`); });
  await new Promise(r => host.listen(0, r));
  const b = await chromium.launch(), site = `http://localhost:${host.address().port}/`, errors = [];
  const visit = async () => { const p = await (await b.newContext()).newPage(); p.setDefaultTimeout(8000); p.on('pageerror', e => errors.push(e.message)); await p.goto(site); await p.locator('.launch').click(); await p.locator('#bk-email').waitFor(); return p; };
  const send = p => p.locator('[data-form="amount"] .bk-btn').click();
  const p = await visit();

  console.log('\n== A. Amounts as people type them');
  const typed = await p.evaluate(async u => { const { typedAmount } = await import(u); return ['5', '5.5', '5,50', '5,5', ',5', '1,000', '1,000.25', '1.000,25', '12,345,678', '3.999', '$12', '5.', '5,', '', '.', ',', '1.2.3', '1,2,3', '1,00,0', null].map(v => typedAmount(v)); }, `${base}/widget/backd-widget.mjs`);
  const want = ['5', '5.5', '5.50', '5.5', '0.5', '1000', '1000.25', '1000.25', '12345678', '3.99', '12', '5', '5', '', '', '', '', '', '', ''];
  want.forEach((w, i) => typed[i] === w || check(`typed amount ${i}`, false, `${typed[i]} instead of ${w}`));
  check('commas, dots, thousands and half-typed amounts are read the way they were meant', typed.join('|') === want.join('|'));
  await p.locator('#bk-custom').pressSequentially('5,50'); await p.locator('#bk-email').fill('comma@example.com,'); await send(p); await p.locator('.wait').waitFor();
  const made = (await sql('select email, amount_asked_micro from pay_links order by created_at desc limit 1'))[0];
  check('"5,50" in the popup asks for $5.50', Number(made.amount_asked_micro) === 5.5e6, String(made.amount_asked_micro));
  check('and the comma after the email is gone', made.email === 'comma@example.com', made.email);

  console.log('\n== C. In a browser');
  const first = (await sql('select * from pay_links where email = $1', ['comma@example.com']))[0];
  await p.locator('[data-act="to-amount"]').click(); await p.locator('.seg button').nth(1).click(); await send(p); await p.locator('.wait').waitFor();
  const { solanaPayUrl } = await import('../src/solana.mjs');
  await payLink(solanaPayUrl({ recipient: first.recipient, splToken: USDC_MINT, reference: first.reference, amount: 5.5 }));
  check('paying the first code after "Change amount" still opens the thank-you', await p.getByText('Thank you for your support').waitFor({ timeout: 15_000 }).then(() => true, () => false));

  const q = await visit(); let said = 0;
  await q.exposeFunction('unlockedEvent', () => said++); await q.evaluate(() => document.addEventListener('backd:unlocked', () => unlockedEvent()));
  await q.locator('[data-act="to-unlock"]').click(); await q.locator('#bk-uemail').fill('stranger@example.com'); await q.getByText('Send code').click(); await q.locator('#bk-code').waitFor();
  await q.locator('#bk-code').fill(code('stranger@example.com')); await q.locator('[data-form="unlock-code"] .bk-btn').click();
  await q.getByText('No Supporter access for stranger@example.com right now').waitFor({ timeout: 6000 }).catch(() => {});
  check('an email that doesn\'t support the app is told so, not "unlocked"', await q.getByText('No Supporter access for stranger@example.com right now').isVisible() && await q.locator('#bk-uemail').isVisible() && said === 0 && !(await q.evaluate(() => Object.values(localStorage).join())).includes('unlockToken'));
  console.log('\n== D. Did you mean gmail.com?');
  const { likelyDomain } = await import('../src/widget/email-typo.mjs');
  const slips = { 'gmial.com': 'gmail.com', 'gmail.con': 'gmail.com', 'gmail.co': 'gmail.com', 'gmal.com': 'gmail.com', 'gmaill.com': 'gmail.com', gmailcom: 'gmail.com', 'hotmial.com': 'hotmail.com', 'yaho.com': 'yahoo.com', 'outlok.com': 'outlook.com', 'icloud.con': 'icloud.com', 'example.con': 'example.com' };
  const real = ['gmail.com', 'mail.com', 'email.com', 'ymail.com', 'gmx.com', 'yahoo.ca', 'yahoo.co.uk', 'hotmail.fr', 'outlook.de', 'live.ca', 'proton.me', 'me.com', 'company.co', 'your-backd.example.com'];
  const wrong = [...Object.entries(slips).filter(([d, w]) => likelyDomain(`a@${d}`) !== w).map(([d]) => d), ...real.filter(d => likelyDomain(`a@${d}`))];
  check('likely slips are spotted, real addresses are left alone', wrong.length === 0 && likelyDomain('') === '' && likelyDomain('@gmial.com') === '', wrong.join());
  const GMAIL = 'gmail.com'; // kept apart from the made-up names, so the public copy's check for personal addresses stays strict
  const t = await visit(), high = () => t.locator('.card').evaluate(e => e.getBoundingClientRect().height); await t.waitForTimeout(600); const h0 = await high(); // once the popup has risen
  await t.locator('#bk-email').pressSequentially('mia@gmial.com');
  check('nothing is said while someone types', await t.locator('.hint').count() === 0);
  await t.locator('#bk-email').blur(); await t.locator('.note.typo .hint').waitFor(); await t.waitForTimeout(300);
  check('once the field is left the hint shows, and nothing moves', await t.locator('.hint').innerText() === 'Did you mean gmail.com?' && Math.abs(await high() - h0) < .1, `${h0} ${await high()}`);
  const links = async () => (await sql("select email from pay_links where email like 'mia@%'")).map(x => x.email).join();
  await send(t); await t.waitForTimeout(300);
  check('the first press waits: no payment link for the mistyped address', await links() === '' && await t.locator('.hint').isVisible());
  await t.locator('.hint').click();
  check('one tap fixes the address and the small line comes back', await t.locator('#bk-email').inputValue() === `mia@${GMAIL}` && await t.locator('.note.typo').count() === 0);
  await send(t); await t.locator('.wait').waitFor(); check('and the payment is for the right address', await links() === `mia@${GMAIL}`, await links());
  const k = await visit(); await k.locator('#bk-email').fill('zoe@gmial.com'); await send(k); await k.waitForTimeout(300); await send(k); await k.locator('.wait').waitFor();
  check('pressing again keeps the address as typed', (await sql("select 1 from pay_links where email = 'zoe@gmial.com'")).length === 1);
  check('no script errors', errors.length === 0, errors.join('; '));
  await b.close(); host.close();
}

await srv.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
