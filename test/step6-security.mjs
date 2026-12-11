// Step 6: security check. Runs offline: the Solana network is replaced by a fake that "confirms"
// payments the test makes up, so no devnet USDC is spent. Covers the holes found in the review:
//   A. Supporter access is per app, not per wallet (a stranger's app with the same wallet sees nothing)
//   B. A token from paying says emailVerified: false; one from an email code says true
//   C. Payment status needs the claim secret and the right app; odd app ids like __proto__ find nothing
//   D. Email codes: limits across apps, per inbox, per place (IP); wrong-code caps per day and per place
//   E. Payment links: per-place limit
//   F. App names can't carry links (they go into the code emails)
//   G. The public sweep runs at most once every 10 minutes
//   H. Old wallet-keyed supporters move to the apps that existed when they paid, not to newer ones
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backd-sec-'));
process.env.BACKD_DB = path.join(dir, 'db.json');
process.env.BACKD_SECRET = 'test-secret-' + Math.random();
process.env.BACKD_QUIET = '1';
delete process.env.RESEND_API_KEY; delete process.env.BACKD_EMAIL; delete process.env.VERCEL; delete process.env.RAILWAY_ENVIRONMENT;

const { chain, USDC_MINT, migrateSupporters } = await import('../src/matching.mjs');
const { usdcAccountOf } = await import('../src/solana.mjs');
const newWallet = async () => (await (await import('@solana/kit')).generateKeyPairSigner()).address;
const { outbox } = await import('../src/email.mjs');
const { _travel } = await import('../src/store.mjs');
const { snapshot: db, plant, clearLimits: clearKeys } = await import('./_records.mjs');
const { _resetRegisterLimit } = await import('../src/developers.mjs');
const { startServer, PAY_LINKS_PER_HOUR } = await import('../src/server.mjs');
const A = await import('../src/access.mjs');

// ---------- fake chain ----------
const paid = new Map(); // reference -> { sig, recipient, units }
chain.accountOwner = async () => null;
chain.signaturesFor = async ref => { const p = paid.get(String(ref)); return p ? [{ signature: p.sig, err: null }] : []; };
chain.getTransaction = async sig => {
  const [ref, p] = [...paid].find(([, v]) => v.sig === sig) ?? [];
  if (!p) return null;
  const payer = await newWallet();
  const devAta = await usdcAccountOf(p.recipient);
  const bal = amount => [{ accountIndex: 1, mint: USDC_MINT, amount: String(amount) }];
  return { blockTime: Math.floor(Date.now() / 1e3), err: null, preTokenBalances: bal(0), postTokenBalances: bal(p.units),
    accountKeys: [payer, devAta, ref] };
};
const fakePay = (reference, recipient, usdc = 1) => paid.set(reference, { sig: crypto.randomBytes(32).toString('hex'), recipient, units: usdc * 1e6 });

const out = []; const log = (...a) => { const s = a.join(' '); console.log(s); out.push(s); };
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { ok ? pass++ : fail++; log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`); };

const srv = await startServer({ port: 0, watchEveryMs: 0, log: () => {} });
const base = `http://localhost:${srv.port}`;
async function call(p, body, key) {
  const r = await fetch(base + p, { method: 'POST', body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) } });
  return { status: r.status, ...(await r.json()) };
}
const register = (name, wallet) => call('/v1/register', { name, wallet });
const lastCode = email => outbox.filter(m => m.email === email).at(-1)?.code;
const clearLimits = () => clearKeys();

const wallet = await newWallet();
const real = await register('Real App', wallet);
const copy = await register('Copycat', wallet); // a stranger registers the same public wallet

log('== A. Supporter access is per app');
const link = await call('/v1/pay-link', { appId: real.appId, email: 'sam@example.com', amount: '5' });
fakePay(link.reference, wallet, 5);
const st = await call('/v1/pay-status', { appId: real.appId, reference: link.reference, claim: link.claim });
check('payment through the real app is matched', st.status === 'paid' && !!st.unlockToken);
const realSees = await call('/v1/supporter-status', { email: 'sam@example.com' }, real.apiKey);
const copySees = await call('/v1/supporter-status', { email: 'sam@example.com' }, copy.apiKey);
check('the real app sees its supporter', realSees.active === true);
check('an app with the same wallet does NOT see who supports the other app', copySees.active === false);
check('its supporter count stays 0', (await call('/v1/app-info', { appId: copy.appId })).supporters === 0
  && (await call('/v1/app-check', {}, copy.apiKey)).activeSupporters === 0);
check('the real app counts 1 supporter', (await call('/v1/app-info', { appId: real.appId })).supporters === 1);
const link2 = await call('/v1/pay-link', { appId: copy.appId, email: 'kim@example.com', amount: '1' });
fakePay(link2.reference, wallet, 1);
await call('/v1/pay-status', { appId: copy.appId, reference: link2.reference, claim: link2.claim });
check('a payment through the other app counts only there',
  (await call('/v1/supporter-status', { email: 'kim@example.com' }, copy.apiKey)).active === true
  && (await call('/v1/supporter-status', { email: 'kim@example.com' }, real.apiKey)).active === false);

log('\n== B. Where the unlock token came from');
const viaPay = await call('/v1/access', { unlockToken: st.unlockToken }, real.apiKey);
check('token from paying: active, emailVerified false', viaPay.active === true && viaPay.emailVerified === false);
await call('/v1/unlock/start', { appId: real.appId, email: 'sam@example.com' });
const v = await call('/v1/unlock/verify', { appId: real.appId, email: 'sam@example.com', code: lastCode('sam@example.com') });
const viaCode = await call('/v1/access', { unlockToken: v.unlockToken }, real.apiKey);
check('token from an email code: active, emailVerified true', viaCode.active === true && viaCode.emailVerified === true);
check('the real app\'s token is refused by the other app', (await call('/v1/access', { unlockToken: v.unlockToken }, copy.apiKey)).status === 403);

log('\n== C. Payment status and odd ids');
check('wrong claim secret: unknown', (await call('/v1/pay-status', { appId: real.appId, reference: link.reference, claim: 'x' })).status === 404);
check('right claim, other app with the same wallet: unknown',
  (await call('/v1/pay-status', { appId: copy.appId, reference: link.reference, claim: link.claim })).status === 404);
for (const id of ['__proto__', 'constructor', 'toString'])
  check(`app id "${id}" finds nothing`, (await call('/v1/app-info', { appId: id })).status === 404
    && (await call('/v1/unlock/start', { appId: id, email: 'x@example.com' })).status === 404
    && (await call('/v1/pay-link', { appId: id, email: 'x@example.com' })).status === 404);
check('reference "__proto__" finds nothing', (await call('/v1/pay-status', { appId: real.appId, reference: '__proto__', claim: '' })).status === 404);

log('\n== D. Email codes');
await clearLimits(); await _resetRegisterLimit();
const apps = [real, copy];
for (let i = 0; i < 8; i++) apps.push(await register(`Spam App ${i}`, await newWallet()));
let codes = 0, last;
for (const a of apps) { last = await call('/v1/unlock/start', { appId: a.appId, email: 'victim@example.com' }); if (last.sent) codes++; }
check(`one inbox gets at most ${A.CODES_PER_EMAIL_HOUR} codes an hour, across all apps`, codes === A.CODES_PER_EMAIL_HOUR && last.status === 429, `${codes} sent from ${apps.length} apps`);
await clearLimits();
let ipSent = 0;
for (let i = 0; i < A.CODES_PER_IP_HOUR + 2; i++) { last = await call('/v1/unlock/start', { appId: real.appId, email: `p${i}@example.com` }); if (last.sent) ipSent++; }
check(`one place gets at most ${A.CODES_PER_IP_HOUR} codes an hour`, ipSent === A.CODES_PER_IP_HOUR && last.status === 429);
await clearLimits();
let dayCodes = 0;
for (let h = 0; h < 4; h++) { for (const a of apps.slice(0, 6)) { await clearIpOnly(); if ((await call('/v1/unlock/start', { appId: a.appId, email: 'flood@example.com' })).sent) dayCodes++; } _travel(3601e3); }
check(`one inbox gets at most ${A.CODES_PER_EMAIL_DAY} codes a day`, dayCodes === A.CODES_PER_EMAIL_DAY, `${dayCodes} in 4 hours of trying`);
async function clearIpOnly() { await clearKeys('code-ip:'); }

// guessing: 5 wrong per code, and no more than 15 wrong a day for one email in one app
await clearLimits();
const guess = code => call('/v1/unlock/verify', { appId: real.appId, email: 'target@example.com', code });
let wrong = 0, lockedWithRightCode = false;
for (let round = 0; round < 4; round++) {
  _travel(61e3);
  await call('/v1/unlock/start', { appId: real.appId, email: 'target@example.com' });
  const right = lastCode('target@example.com');
  for (let i = 0; i < 5; i++) { const r = await guess(right === '000000' ? '000001' : '000000'); if (r.error === 'wrong_code') wrong++; }
  if (round === 3) lockedWithRightCode = (await guess(right)).error === 'locked';
}
check(`at most ${A.WRONG_PER_KEY_DAY} wrong guesses a day for one email`, wrong === A.WRONG_PER_KEY_DAY, `${wrong} counted`);
check('after that even the right code waits until tomorrow', lockedWithRightCode);
_travel(864e5 + 1e3); await clearLimits();
await call('/v1/unlock/start', { appId: real.appId, email: 'target@example.com' });
check('next day the right code works again', !!(await guess(lastCode('target@example.com'))).unlockToken);
// many emails from one place
await clearLimits();
let ipWrong = 0;
for (let i = 0; i < 8; i++) {
  const e = `g${i}@example.com`; await call('/v1/unlock/start', { appId: real.appId, email: e });
  for (let k = 0; k < 5; k++) { const r = await call('/v1/unlock/verify', { appId: real.appId, email: e, code: lastCode(e) === '000000' ? '000001' : '000000' }); if (r.error === 'wrong_code') ipWrong++; else if (r.status === 429) break; }
}
check(`one place gets at most ${A.WRONG_PER_IP_HOUR} wrong guesses an hour, whatever the email`, ipWrong === A.WRONG_PER_IP_HOUR, `${ipWrong} counted`);

log('\n== E. Payment links');
await clearLimits();
let links = 0;
for (let i = 0; i < PAY_LINKS_PER_HOUR + 3; i++) { last = await call('/v1/pay-link', { appId: real.appId, email: `l${i}@example.com`, amount: '1' }); if (last.url) links++; }
check(`one place makes at most ${PAY_LINKS_PER_HOUR} payment links an hour`, links === PAY_LINKS_PER_HOUR && last.status === 429);
check('very long email refused', (await call('/v1/pay-link', { appId: real.appId, email: 'a'.repeat(250) + '@x.io' })).status === 400);

log('\n== F. App names');
await _resetRegisterLimit();
for (const bad of ['Claim at https://evil.example', 'Go to www.evil.example', '<b>Acme</b>', 'mail support@evil.example', 'Acme\u0007bell'])
  check(`name refused: ${JSON.stringify(bad)}`, (await register(bad, wallet)).error === 'bad_name');
check('plain name accepted: "Acme Notes 2.0 (beta)"', !!(await register('Acme Notes 2.0 (beta)', wallet)).appId);

log('\n== G. Sweep');
const s1 = await (await fetch(base + '/cron')).json(), s2 = await (await fetch(base + '/cron')).json();
check('first sweep runs, the next one within 10 minutes is skipped', s1.ok && !s1.skipped && s2.skipped === true);
_travel(10 * 60e3 + 1e3);
check('it runs again after 10 minutes', !(await (await fetch(base + '/cron')).json()).skipped);

log('\n== H. Moving old wallet-keyed supporters');
const w2 = await newWallet();
const before = await register('Old App', w2);
await plant({
  payments: { oldsig: { signature: 'oldsig', reference: 'oldref', amountUsdc: 1, paidAt: Date.now() + 864e5 * 2 } }, // after "Old App" existed (clock has moved on in this test)
  supporters: { [`${w2}:old@example.com`]: { email: 'old@example.com', developer: w2, activeUntil: Date.now() + 864e5 * 20, lastPayment: 'oldsig' } },
});
_travel(864e5 * 3); // later, a stranger registers the same wallet
const after = await register('Later App', w2);
await migrateSupporters();
const d = await db();
check('the app that existed when they paid keeps its supporter', !!d.supporters[`${before.appId}:old@example.com`]);
check('an app registered afterwards does not get it', !d.supporters[`${after.appId}:old@example.com`]);
check('the old wallet key is gone', !d.supporters[`${w2}:old@example.com`]);

log('\n== I. Minimum amount ($1 unless the developer sets another)');
await clearLimits(); await _resetRegisterLimit();
const mw = await newWallet();
const plain = await register('Min Default', mw);
check('a new app\'s minimum is $1', plain.minAmount === 1 && (await call('/v1/app-info', { appId: plain.appId })).minAmount === 1);
check('a link for $0.50 is refused', (await call('/v1/pay-link', { appId: plain.appId, email: 'm@example.com', amount: '0.5' })).error === 'below_minimum');
check('a link for $1 is fine', !!(await call('/v1/pay-link', { appId: plain.appId, email: 'm@example.com', amount: '1' })).url);
const custom = await call('/v1/register', { name: 'Min Custom', wallet: mw, minAmount: 2.5 });
check('a developer can pick a minimum when signing up', custom.minAmount === 2.5 && (await call('/v1/app-check', {}, custom.apiKey)).minAmount === 2.5);
check('a minimum of 0 is refused', (await call('/v1/register', { name: 'Min Zero', wallet: mw, minAmount: 0 })).error === 'bad_minimum');
// The Support button's app info is kept a few minutes so page views don't wake the database; a change forgets it at once.
const { sql: rawSql } = await import('../src/store.mjs');
check('app info read once (now kept a few minutes)', (await call('/v1/app-info', { appId: custom.appId })).minAmount === 2.5);
await rawSql('update apps set name = $2 where app_id = $1', [custom.appId, 'Renamed Behind The Cache']);
check('a page view is answered from the short cache, not the database', (await call('/v1/app-info', { appId: custom.appId })).name === 'Min Custom');
const set = await call('/v1/app-settings', { minAmount: '3' }, custom.apiKey);
check('a developer can change it later', set.minAmount === 3 && (await call('/v1/app-info', { appId: custom.appId })).minAmount === 3);
check('changing it needs the secret key', (await call('/v1/app-settings', { minAmount: '0.01' })).status === 401);
check('a bad minimum is refused', (await call('/v1/app-settings', { minAmount: 'abc' }, custom.apiKey)).error === 'bad_minimum');
// someone pays less than the minimum by editing the amount in their wallet (link without an amount)
const low = await call('/v1/pay-link', { appId: plain.appId, email: 'cheap@example.com' });
fakePay(low.reference, mw, 0.5);
const lowSt = await call('/v1/pay-status', { appId: plain.appId, reference: low.reference, claim: low.claim });
check('paying $0.50 by hand gives no access', lowSt.status !== 'paid' && !lowSt.unlockToken
  && (await call('/v1/supporter-status', { email: 'cheap@example.com' }, plain.apiKey)).active === false);
const ok1 = await call('/v1/pay-link', { appId: plain.appId, email: 'cheap@example.com' });
fakePay(ok1.reference, mw, 1);
check('paying $1 does', (await call('/v1/pay-status', { appId: plain.appId, reference: ok1.reference, claim: ok1.claim })).status === 'paid');
// the widget follows the minimum: presets below it are hidden and a lower custom amount is refused
let chromium = null;
try { const { createRequire } = await import('module'); const { execSync } = await import('child_process');
  try { chromium = createRequire(import.meta.url)('playwright').chromium; }
  catch { chromium = createRequire(execSync('npm root -g').toString().trim() + '/')('playwright').chromium; } } catch {}
if (chromium) {
  await call('/v1/app-settings', { minAmount: '7' }, custom.apiKey);
  const browser = await chromium.launch(); const page = await browser.newPage();
  await page.goto(`${base}/demo?app=${custom.appId}`);
  const w = page.locator('backd-support');
  await page.waitForFunction(() => document.querySelector('backd-support')?.s?.minAmount === 7, null, { timeout: 10000 }).catch(() => {});
  await w.locator('button[data-act="open"]').first().click();
  const presets = await w.locator('.seg button').allTextContents();
  check('widget hides presets under the minimum ($7: shows $10 and $20)', presets.join(',') === '$10,$20', presets.join(','));
  check('"Other" amount says the minimum', /7 or more/.test(await w.locator('#bk-custom').getAttribute('aria-label')));
  await w.locator('#bk-custom').focus();
  check('"Other" shows the minimum while you type ($7+)', (await w.locator('#bk-custom').getAttribute('placeholder')) === '7+');
  await w.locator('#bk-custom').fill('2'); await w.locator('#bk-email').fill('w@example.com');
  await w.locator('[data-form="amount"] .bk-btn').click();
  check('widget refuses $2 with a clear message', (await w.locator('.err').first().textContent()) === 'The minimum is $7');
  await browser.close();
} else log('(Playwright not found: widget minimum check skipped)');

await srv.close();
log(`\n${pass} passed, ${fail} failed`);
fs.writeFileSync(new URL('./step6-security-log.txt', import.meta.url), out.join('\n') + '\n');
process.exit(fail ? 1 : 0);
