// Step 8: privacy fixes, so the code keeps what the privacy policy promises. Runs offline.
//   A. Retention: payment + supporter records go 12 months after access ends; rejected notes after
//      30 days; payment links after 2 days whatever their status
//   B. A privacy request: export everything about one email, then delete it, leaving others alone
//   C. On a hosted server the code email fallback never writes the email or code to the log
//   D. The widget shows a Privacy link under each email box
import fs from 'fs';
import os from 'os';
import path from 'path';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backd-priv-'));
process.env.BACKD_DB = path.join(dir, 'db.json');
process.env.BACKD_SECRET = 'test-secret-' + Math.random();
delete process.env.RESEND_API_KEY; delete process.env.BACKD_EMAIL; delete process.env.VERCEL; delete process.env.RAILWAY_ENVIRONMENT; delete process.env.BACKD_QUIET;

const { prune } = await import('../src/matching.mjs');
const { snapshot: db, plant } = await import('./_records.mjs');
const { exportEmail, forgetEmail } = await import('../src/privacy.mjs');
const { sendCode } = await import('../src/email.mjs');

let pass = 0, fail = 0;
const check = (name, ok) => { ok ? pass++ : fail++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`); };
const DAY = 864e5, t = Date.now(), ago = n => t - n * DAY;

// ---------- A. retention ----------
await plant((d => {
  d.supporters['app_x:old@example.com'] = { email: 'old@example.com', app: 'app_x', activeUntil: ago(366) };
  d.supporters['app_x:recent@example.com'] = { email: 'recent@example.com', app: 'app_x', activeUntil: ago(300) };
  d.supporters['app_x:active@example.com'] = { email: 'active@example.com', app: 'app_x', activeUntil: ago(-10) };
  d.payments.sigOld = { signature: 'sigOld', reference: 'r1', amountUsdc: 1, email: 'old@example.com', paidAt: ago(396) };    // access ended 366 days ago
  d.payments.sigKeep = { signature: 'sigKeep', reference: 'r2', amountUsdc: 1, email: 'recent@example.com', paidAt: ago(394) }; // ended 364 days ago
  d.rejected.rOld = { email: 'x@example.com', why: 'not USDC', at: ago(31) };
  d.rejected.rNew = { email: 'y@example.com', why: 'not USDC', at: ago(5) };
  d.rejected.rLegacy = { email: 'z@example.com', why: 'not USDC' };
  d.requests.reqStuck = { reference: 'reqStuck', email: 'stuck@example.com', status: 'pending', createdAt: ago(3), expiresAt: ago(3) };
  d.requests.reqFresh = { reference: 'reqFresh', email: 'fresh@example.com', status: 'pending', createdAt: t, expiresAt: t + 30 * 60e3 };
  for (const r of Object.values(d.requests)) Object.assign(r, { recipient: 'Wallet111', mint: 'Mint111' });
  return d;
})({ supporters: {}, payments: {}, rejected: {}, requests: {} }));
await prune();
let d = await db();
check('supporter whose access ended over 12 months ago is deleted', !d.supporters['app_x:old@example.com']);
check('supporter whose access ended under 12 months ago is kept', !!d.supporters['app_x:recent@example.com']);
check('active supporter is kept', !!d.supporters['app_x:active@example.com']);
check('payment whose access ended over 12 months ago is deleted', !d.payments.sigOld);
check('payment whose access ended under 12 months ago is kept', !!d.payments.sigKeep);
check('rejected note older than 30 days is deleted', !d.rejected.rOld);
check('recent rejected note is kept', !!d.rejected.rNew);
check('undated rejected note gets a date (deleted 30 days later)', typeof d.rejected.rLegacy?.at === 'number');
check('payment link stuck as pending for 3 days is deleted', !d.requests.reqStuck);
check('fresh payment link is kept', !!d.requests.reqFresh);

// ---------- B. privacy request ----------
await plant((d => {
  d.developers.app_a = { appId: 'app_a', name: 'Acme', wallet: 'Wallet222', apiKeyHash: 'h0' };
  for (const e of ['alice@example.com', 'bob@example.com']) {
    d.requests['ref-' + e] = { reference: 'ref-' + e, email: e, status: 'paid', createdAt: t, recipient: 'Wallet222', mint: 'Mint111' };
    d.payments['sig-' + e] = { signature: 'sig-' + e, reference: 'ref-' + e, email: e, payer: 'Wallet111', amountUsdc: 3, paidAt: t };
    d.supporters['app_a:' + e] = { email: e, app: 'app_a', activeUntil: t + 30 * DAY };
    d.rejected['rej-' + e] = { email: e, why: 'below the minimum', at: t };
    d.codes['app_a:' + e] = { sends: [t], codeHash: 'h', expiresAt: t };
    d.limits['code-email-h:' + e] = [t];
    d.limits['code-email-d:' + e] = [t];
  }
  d.limits['code-ip:1.2.3.4'] = [t];
  d.x402pending.sigAgentAlice = { app: 'app_a', email: 'alice@example.com', micro: '5000000', at: t, bind: [] };
  d.x402lost.keyAgentAlice = { app: 'app_a', email: 'alice@example.com', micro: '5000000', at: t };
  d.x402pending.sigAgentBob = { app: 'app_a', email: 'bob@example.com', micro: '5000000', at: t, bind: [] };
  return d;
})({ developers: {}, requests: {}, payments: {}, supporters: {}, rejected: {}, codes: {}, limits: {}, x402pending: {}, x402lost: {} }));
const ex = await exportEmail(' Alice@Example.com ');
check('export finds the payment link, payment, supporter record, rejected note and code for that email',
  ex.requests.length === 1 && ex.payments.length === 1 && ex.supporters.length === 1 && ex.rejected.length === 1 && ex.codes.length === 1);
check('export names the app and includes the wallet link', ex.supporters[0].appName === 'Acme' && ex.payments[0].payer === 'Wallet111');
check('export includes agent (x402) payments still being confirmed', ex.agentPending.length === 1 && ex.agentLost.length === 1);
check('export never includes the code itself', !JSON.stringify(ex).includes('codeHash'));
const n = await forgetEmail('alice@example.com');
d = await db();
const left = JSON.stringify(d);
check('forget removes every record of that email', !left.includes('alice@example.com'));
check('forget reports what it removed', n.agentPending === 1 && n.agentLost === 1 && n.requests === 1 && n.payments === 1 && n.supporters === 1 && n.rejected === 1 && n.codes === 1 && n.limits === 2);
check('other people are untouched', !!d.x402pending.sigAgentBob && left.includes('bob@example.com') && !!d.supporters['app_a:bob@example.com'] && !!d.limits['code-ip:1.2.3.4']);

// ---------- C. no email or code in a hosted server's log ----------
const logged = [], orig = console.log;
console.log = (...a) => logged.push(a.join(' '));
process.env.VERCEL = '1';
await sendCode('carol@example.com', '123456', 'Acme');
delete process.env.VERCEL;
await sendCode('dave@example.com', '654321', 'Acme');
console.log = orig;
check('on Vercel the log has neither the email nor the code', logged[0] && !logged[0].includes('carol') && !logged[0].includes('123456'));
check('locally the code is still printed for testing', (logged[1] ?? '').includes('654321'));

// ---------- D. widget privacy link ----------
const w = fs.readFileSync(new URL('../src/widget/backd-widget.mjs', import.meta.url), 'utf8');
check('both email boxes are followed by the privacy note', (w.match(/\$\{this\.privacyNote\(\)\}/g) ?? []).length === 2 && w.includes('/privacy" target="_blank"'));

console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
