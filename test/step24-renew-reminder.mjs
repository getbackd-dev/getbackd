// Step 24: "Email me when it's time to renew" (src/renewal.mjs). Runs offline. Checks:
//   A. The box: only the browser whose payment landed can tick it; it never shows a stranger whether someone backs an app
//   B. The email: once, the day before, only if asked for; not after they renewed; daily cap; stop links; no email in links
//   C. The links: opening changes nothing; the full email never comes out, not even after paying; Pay by Card is refused there
//   D. Stopping: one tap, one click in mail apps, back on; odd links get a plain 404
//   E. /me: the switch, only for your own apps; removal, privacy requests, app deletion and time all delete it
//   F. In a browser: the box (phone, desktop, light, dark), the renewal page start to finish, the Stop page, the switch
//      BACKD_SHOTS=<folder> also saves pictures
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import http from 'http';
import { createRequire } from 'module';
import { execSync } from 'child_process';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backd-renew-'));
process.env.BACKD_DB = path.join(dir, 'db.json');
process.env.BACKD_SECRET = 'test-secret-' + Math.random();
for (const k of ['RESEND_API_KEY', 'BACKD_EMAIL', 'VERCEL', 'RAILWAY_ENVIRONMENT', 'CDP_API_KEY_ID', 'CDP_API_KEY_SECRET', 'BACKD_X402_FACILITATOR']) delete process.env[k];
process.env.BACKD_QUIET = '1';

const { chain } = await import('../src/matching.mjs');
chain.accountOwner = async () => null;
chain.signaturesFor = async () => [];
const { sql, now, _resetCounts, _travel } = await import('../src/store.mjs');
const { plant } = await import('./_records.mjs');
const { outbox } = await import('../src/email.mjs');
const { giveAccess } = await import('../src/records.mjs');
const { exportEmail, forgetEmail } = await import('../src/privacy.mjs');
const R = await import('../src/renewal.mjs');
const S = await import('../src/server.mjs');
const SITE = await import('../site.config.mjs');

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { ok ? pass++ : fail++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`); };
const srv = await S.startServer({ port: 0, watchEveryMs: 0, log: () => {} });
const base = `http://localhost:${srv.port}`;
process.env.BACKD_PUBLIC_URL = base;
const WALLET = 'A8LJtsii87rzV9rUWRA1hgYYz26qRJfbk1Poxh8WcEpE', APP = 'app_00000000000000aa', OTHER = 'app_00000000000000bb', DAY = 864e5;
await plant({ developers: {
  [APP]: { appId: APP, name: 'Acme Notes', wallet: WALLET, apiKeyHash: 'h1', minUsdc: 2 },
  [OTHER]: { appId: OTHER, name: 'Zed Maps', wallet: WALLET, apiKeyHash: 'h2' },
} });
const post = async (p, body, headers = {}) => { const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) }); return { status: r.status, headers: r.headers, ...(await r.json()) }; };
const page = async (p, opt) => { const r = await fetch(base + p, opt); return { status: r.status, headers: r.headers, text: await r.text() }; };
const formPost = (p, body) => page(p, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
const key = () => crypto.randomBytes(16).toString('hex');
const row = async (email, app = APP) => (await sql('select * from renew_reminders where app = $1 and email = $2', [app, email]))[0];
const mails = email => outbox.filter(m => m.renew && m.email === email);
// as if the wallet had paid this link: what the watcher writes when it sees the transfer
let n = 0;
async function land(reference, usdc) {
  const [l] = await sql("update pay_links set status = 'paid' where reference = $1 returning *", [reference]), sig = `sig${++n}`;
  await sql('insert into payments (signature, reference, email, app, amount_micro, paid_at, recorded_at) values ($1, $2, $3, $4, $5, $6, $6)', [sig, reference, l.email, l.app, Math.round((usdc ?? Number(l.amount_asked_micro) / 1e6) * 1e6), now()]);
  await giveAccess(sql, { scope: l.app, email: l.email, app: l.app, developer: WALLET, until: now() + 30 * DAY, lastPayment: sig });
}
async function pay(email, amount = '10', app = APP) {
  const l = await post('/v1/pay-link', { appId: app, email, amount });
  await land(l.reference);
  return { appId: app, reference: l.reference, claim: l.claim };
}
const toDay = async (days, hour = 14) => { const t = new Date(now() + days * DAY); t.setUTCHours(hour, 0, 0, 0); _travel(t.getTime() - now()); };
const sweep = () => post('/api/cron', {}).then(() => {});

// ---------- A. the box ----------
const samKey = key(), sam = await pay('sam@example.com', '10');
{
  const st = await post('/v1/pay-status', sam);
  check('after paying, the box is offered, empty, with the day the email would go out', st.status === 'paid' && st.remind.on === false && /^\d{4}-\d\d-\d\d$/.test(st.remind.mailOn) && Date.parse(st.remind.endsOn) - Date.parse(st.remind.mailOn) === DAY, JSON.stringify(st.remind));
  check('nothing is kept until it is ticked', !(await row('sam@example.com')));
  check('a wrong claim can\'t tick it', (await post('/v1/remind', { ...sam, claim: 'x', on: true })).error === 'unknown_request');
  const open = await post('/v1/pay-link', { appId: APP, email: 'victim@example.com', amount: '5' });
  check('a payment that hasn\'t landed can\'t tick it', (await post('/v1/remind', { appId: APP, reference: open.reference, claim: open.claim, on: true })).error === 'not_paid' && !(await row('victim@example.com')));
  check('odd keys are ignored, not an error', (await post('/v1/pay-status', { ...sam, remindKey: ['0'.repeat(32)] })).status === 'paid');
  check('on must be true or false', (await post('/v1/remind', { ...sam, on: 'yes' })).error === 'bad_choice');
  check('ticking it saves it, for that payment\'s email', (await post('/v1/remind', { ...sam, on: true, key: samKey })).on === true && (await row('sam@example.com')).is_on);
  check('unticking it straight away leaves nothing behind', (await post('/v1/remind', { ...sam, on: false, key: samKey })).on === false && !(await row('sam@example.com')));
  await post('/v1/remind', { ...sam, on: true, key: samKey });
  const stranger = await pay('sam@example.com', '2');
  check('a stranger who pays with sam\'s email isn\'t shown that sam has it on', (await post('/v1/pay-status', { ...stranger, remindKey: key() })).remind.on === false && (await post('/v1/pay-status', stranger)).remind.on === false);
  check('sam\'s own browser sees it ticked', (await post('/v1/pay-status', { ...stranger, remindKey: samKey })).remind.on === true);
  check('only a hash of that browser\'s key is kept', (await row('sam@example.com')).browser_hash !== samKey);
}

// ---------- B. the email ----------
await pay('quiet@example.com');                                    // never asked
const kim = await pay('kim@example.com', '7.5'); await post('/v1/remind', { ...kim, on: true });
await sql('update supporters set active_until = $1', [new Date(now() + 30 * DAY).setUTCHours(20, 0, 0, 0)]); // everyone's ends at 20:00 UTC, whatever the time of this run
{
  await toDay(28); _resetCounts(); await sweep();
  check('two days before: nothing yet', !outbox.some(m => m.renew));
  await toDay(1, 6); await sweep();
  check('the day before, but before noon UTC: not in the middle of the night', !outbox.some(m => m.renew));
  await toDay(0, 14); await sweep();
  check('the day before: one email each to those who asked, none to those who didn\'t', mails('sam@example.com').length === 1 && mails('kim@example.com').length === 1 && !mails('quiet@example.com').length && outbox.filter(m => m.renew).length === 2);
  const m = mails('kim@example.com')[0], r = await row('kim@example.com');
  check('it says which app, when and how much', m.subject === 'Your Supporter access in Acme Notes ends tomorrow' && m.text.includes(`ends on ${R.sayDay(R.endDay((await sql("select active_until from supporters where email = 'kim@example.com'"))[0].active_until))}.`) && m.text.includes('set to the $7.5'));
  check('its links hold a random id and no email', m.text.includes(`${base}/renew/${r.link_id}\n`) && m.text.includes(`${base}/renew/${r.link_id}/stop`) && !/kim|example\.com/.test(m.text) && /^[0-9a-f]{32}$/.test(r.link_id));
  check('one-click unsubscribe for mail apps, and who sent it', m.headers['List-Unsubscribe'] === `<${base}/renew/${r.link_id}/stop>` && m.headers['List-Unsubscribe-Post'] === 'List-Unsubscribe=One-Click' && m.text.includes(`Backd, ${SITE.SITE_HOST}.${SITE.SUPPORT_EMAIL ? ` Questions: ${SITE.SUPPORT_EMAIL}.` : ''} Privacy: `));
  await toDay(0, 16); await sweep(); await toDay(1, 14); await sweep(); await toDay(1, 14); await sweep();
  check('never a second one, not that day and not after it ended', outbox.filter(x => x.renew).length === 2);
}
{ // renewed in time: no email; and the next month's still comes
  const p1 = await pay('lee@example.com'); await post('/v1/remind', { ...p1, on: true });
  await toDay(20); await pay('lee@example.com'); await toDay(9); await sweep();
  check('paid again before the end: no reminder about the old date', !mails('lee@example.com').length);
  await toDay(20); await sweep();
  check('the next 30 days get their own', mails('lee@example.com').length === 1);
}
{ // the daily cap leaves room for unlock codes; what is held goes out next time
  const end = new Date(now() + DAY).setUTCHours(20, 0, 0, 0) + DAY; // ends the day after tomorrow
  for (let i = 0; i < R.REMINDERS_PER_DAY + 3; i++) { const e = `crowd${i}@example.com`; await giveAccess(sql, { scope: OTHER, email: e, app: OTHER, developer: WALLET, until: end - (i < R.REMINDERS_PER_DAY ? 1000 : 0), lastPayment: null }); await R.setReminder(OTHER, e, true); }
  await toDay(1); await sql("delete from limit_hits where key = 'renew-mail'"); const lines = [], got = await R.sendReminders(base, (...a) => lines.push(a.join(' ')));
  check(`at most ${R.REMINDERS_PER_DAY} a day, and the log says how many wait, with no emails in it`, got.sent === R.REMINDERS_PER_DAY && got.held === 3 && lines.length === 1 && !/@/.test(lines[0]), JSON.stringify(got));
  await toDay(1, 15); const last = await R.sendReminders(base);
  check('the rest go out the next day, saying "today"', last.sent === 3 && /ends today$/.test(outbox.at(-1).subject));
}
{ // the email service refuses one: tried again later; no answer: never repeated
  const real = globalThis.fetch, p = await pay('retry@example.com'); await post('/v1/remind', { ...p, on: true });
  await sql("update supporters set active_until = $1 where email = 'retry@example.com'", [new Date(now() + 30 * DAY).setUTCHours(20, 0, 0, 0)]);
  await toDay(29); const lines = []; let sent = null;
  process.env.RESEND_API_KEY = 're_test'; process.env.BACKD_EMAIL_FROM = 'Backd <x@example.com>';
  globalThis.fetch = async (u, o) => String(u).includes('resend.com') ? (sent = JSON.parse(o.body), new Response('{"message":"bad retry@example.com"}', { status: 500 })) : real(u, o);
  const a = await R.sendReminders(base, (...x) => lines.push(x.join(' ')));
  check('refused by the email service: not counted as sent, and the log holds no email', a.sent === 0 && (await row('retry@example.com')).sent_for === null && lines.length && !/@/.test(lines.join()), lines.join());
  check('the unsubscribe headers reach the email service', sent?.headers?.['List-Unsubscribe-Post'] === 'List-Unsubscribe=One-Click');
  globalThis.fetch = async (u, o) => { if (String(u).includes('resend.com')) throw new Error('timeout'); return real(u, o); };
  await R.sendReminders(base, () => {}); delete process.env.RESEND_API_KEY; delete process.env.BACKD_EMAIL_FROM; globalThis.fetch = real;
  await R.sendReminders(base, () => {});
  check('no answer from the email service: marked, never sent twice', (await row('retry@example.com')).sent_for !== null && !mails('retry@example.com').length);
}

// ---------- C. the links ----------
_resetCounts();
const ann = await pay('annabel@example.com', '10'); await post('/v1/remind', { ...ann, on: true });
await toDay(29); const annLink = (await row('annabel@example.com')).link_id;
await sql("update renew_reminders set sent_at = $1 where email = 'annabel@example.com'", [now()]);
{
  const before = (await sql('select count(*)::int as n from pay_links'))[0].n;
  const r = await page(`/renew/${annLink}`);
  check('the page opens on the last amount, with the email masked', r.status === 200 && / amount="10"/.test(r.text) && r.text.includes('for-email="a••@example.com"') && !/annabel/.test(r.text));
  check('no framing, not cached, not indexed', r.headers.get('x-frame-options') === 'DENY' && r.headers.get('cache-control') === 'no-store' && /content="noindex"/.test(r.text));
  check('opening either link changes nothing', (await page(`/renew/${annLink}/stop`)).status === 200 && (await row('annabel@example.com')).is_on && (await sql('select count(*)::int as n from pay_links'))[0].n === before);
  const l = await post('/v1/renew-link', { appId: APP, link: annLink, amount: '10' });
  const [p] = await sql('select * from pay_links where reference = $1', [l.reference]);
  check('paying from it is for the right email, app and wallet; the answer doesn\'t hold the email', p.email === 'annabel@example.com' && p.app === APP && p.recipient === WALLET && !/annabel/.test(JSON.stringify({ ...l, headers: 0 })));
  check('the app\'s minimum still holds', (await post('/v1/renew-link', { appId: APP, link: annLink, amount: '1' })).error === 'below_minimum');
  check('a link works only for its own app; made-up links don\'t work', (await post('/v1/renew-link', { appId: OTHER, link: annLink, amount: '5' })).status === 404 && (await post('/v1/renew-link', { appId: APP, link: '0'.repeat(32), amount: '5' })).status === 404
    && (await post('/v1/renew-link', { appId: APP, link: { a: 1 }, amount: '5' })).status === 404);
  await land(l.reference);
  const st = await post('/v1/pay-status', { appId: APP, reference: l.reference, claim: l.claim });
  check('even after paying: masked email and no unlock token', st.status === 'paid' && st.email === 'a••@example.com' && !('unlockToken' in st) && st.remind.on === true, JSON.stringify({ ...st, headers: undefined }));
  const done = await page(`/renew/${annLink}`);
  check('already renewed: says so instead of asking for money again', /You're all set/.test(done.text) && !/<backd-support/.test(done.text));
  const src = fs.readFileSync(new URL('../src/server.mjs', import.meta.url), 'utf8');
  check('Pay by Card (which needs the full email) refuses a renewal\'s payment', /cardRoutes\(\{ callerIp, ownRequest: async b => \{ const r = await ownRequest\(b\); if \(r\.req\.renew\) throw/.test(src));
}

// ---------- D. stopping ----------
{
  const ask = await page(`/renew/${annLink}/stop`);
  check('the Stop page asks, and says access stays on', /Stop reminders for Acme Notes\?/.test(ask.text) && /stays on until/.test(ask.text) && !/annabel/.test(ask.text));
  check('one tap stops them', /Reminders are off/.test((await formPost(`/renew/${annLink}/stop`, 'on=0')).text) && !(await row('annabel@example.com')).is_on);
  check('and back on', /Reminders are on/.test((await formPost(`/renew/${annLink}/stop`, 'on=1')).text) && (await row('annabel@example.com')).is_on);
  await formPost(`/renew/${annLink}/stop`, 'List-Unsubscribe=One-Click');
  check('one-click unsubscribe from a mail app works', !(await row('annabel@example.com')).is_on);
  await toDay(29); await sweep();
  check('stopped means stopped', !mails('annabel@example.com').length);
  const odd = await Promise.all(['/renew/', '/renew/abc', `/renew/${'0'.repeat(32)}`, `/renew/${annLink}/x`, `/renew/${annLink}%27`, '/renew/../server.mjs'].map(p => page(p)));
  check('odd links: a plain 404', odd.every(x => x.status === 404 && !/import /.test(x.text)), odd.map(x => x.status).join());
  check('the renewal page itself takes no form posts', (await formPost(`/renew/${annLink}`, 'on=0')).status === 405);
}

// ---------- E. /me, deletion ----------
_resetCounts();
async function signIn(email) {
  await post('/v1/me/start', { email }, { Origin: base });
  const code = [...outbox].reverse().find(m => m.email === email && m.code)?.code;
  const r = await post('/v1/me/verify', { email, code }, { Origin: base });
  return { Origin: base, Cookie: (/(__Host-backd_supporter=[^;]+)/.exec(r.headers.get('set-cookie')) ?? [])[1] };
}
{
  await pay('max@example.com'); const me = await signIn('max@example.com');
  check('/me lists it as off, then on', (await post('/v1/me/list', {}, me)).apps[0].remind === false && (await post('/v1/me/remind', { appId: APP, on: true }, me)).on === true && (await post('/v1/me/list', {}, me)).apps[0].remind === true);
  check('/me: only apps you back, only signed in, only from Backd\'s page', (await post('/v1/me/remind', { appId: OTHER, on: true }, me)).status === 404 && (await post('/v1/me/remind', { appId: APP, on: true }, { Origin: base })).status === 401
    && (await post('/v1/me/remind', { appId: APP, on: true }, { ...me, Origin: 'https://evil.example' })).status === 403 && !(await row('max@example.com', OTHER)));
  const ex = await exportEmail('max@example.com');
  check('it is in "a copy of my data", without the link', ex.reminders.length === 1 && ex.reminders[0].on === true && !JSON.stringify(ex).includes((await row('max@example.com')).link_id));
  await post('/v1/me/remove', { appId: APP }, me);
  check('removing yourself from an app deletes it', !(await row('max@example.com')));
  await pay('zoe@example.com'); await R.setReminder(APP, 'zoe@example.com', true);
  check('a privacy request deletes it', (await forgetEmail('zoe@example.com')).reminders === 1 && !(await row('zoe@example.com')));
  const { BACKUP_TABLES } = await import('../src/backup.mjs');
  check('it is in the daily backups (so a restore keeps who said stop)', BACKUP_TABLES.includes('renew_reminders'));
  check('deleting an app deletes its reminders', /delete from renew_reminders where app = \$1/.test(fs.readFileSync(new URL('../src/dash.mjs', import.meta.url), 'utf8')));
  await pay('old@example.com'); await R.setReminder(APP, 'old@example.com', true); await toDay(30 + 59); await R.pruneReminders();
  const kept = !!(await row('old@example.com')); await toDay(2); await R.pruneReminders();
  check('60 days after access ended it is deleted', kept && !(await row('old@example.com')) && !(await row('annabel@example.com')));
  check('the end date said is never later than the real one', R.endDay(Date.UTC(2027, 0, 25, 7)) === '2027-01-24' && R.endDay(Date.UTC(2027, 0, 25, 9)) === '2027-01-25' && R.mailDay(Date.UTC(2027, 0, 1, 9)) === '2026-12-31' && R.sayDay('2027-01-24') === 'January 24');
  check('masking: first letter and the domain only', R.maskEmail('yourname@example.com') === 'y••@example.com' && R.maskEmail('a@b.co') === 'a••@b.co');
}

// ---------- F. in a browser ----------
let pw = null;
try { pw = createRequire(import.meta.url)('playwright'); } catch { try { pw = createRequire(execSync('npm root -g').toString().trim() + '/')('playwright'); } catch {} }
if (!pw) check('Playwright is installed (browser checks)', false, 'not found');
else {
  const SHOTS = process.env.BACKD_SHOTS; if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
  const host = http.createServer((q, s) => { const dark = q.url.includes('dark'); s.writeHead(200, { 'Content-Type': 'text/html' }); s.end(`<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><body style="margin:0;background:${dark ? '#0D0D0F' : '#F1F1F3'}"><script type="module" src="${base}/widget/backd-widget.mjs"></script><backd-support app-id="${APP}" theme="${dark ? 'dark' : 'light'}"></backd-support>`); });
  await new Promise(r => host.listen(0, r)); const site = `http://127.0.0.1:${host.address().port}`; // another origin, as in a developer's app
  const b = await pw.chromium.launch();
  const kinds = [['phone', { ...pw.devices['iPhone 13'] }], ['desktop', { viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 }], ['narrow', { ...pw.devices['iPhone 13'], viewport: { width: 320, height: 640 } }]];
  for (const [kind, { defaultBrowserType, ...o }] of kinds) for (const theme of kind === 'narrow' ? ['light'] : ['light', 'dark']) {
    _resetCounts();
    const ctx = await b.newContext(o), p = await ctx.newPage(), errors = [], at = `${kind}, ${theme}`, email = `${kind}-${theme}@example.com`;
    p.on('pageerror', e => errors.push(e.message));
    const shot = async name => SHOTS && p.screenshot({ path: path.join(SHOTS, `${name}-${kind}-${theme}.png`) });
    await p.goto(`${site}/${theme}`);
    await p.locator('.launch').click(); await p.locator('#bk-email').fill(email); await p.locator('[data-form="amount"] .bk-btn').click();
    await p.locator('.wait').waitFor();
    await land((await sql('select reference from pay_links where email = $1', [email]))[0].reference);
    const box = p.locator('.remind'); await box.waitFor({ timeout: 10_000 }); await p.waitForTimeout(700);
    const input = p.locator('.remind input'), size = async () => (await p.locator('.card').boundingBox());
    check(`${at}: the box is there and starts empty`, !(await input.isChecked()) && !(await row(email)));
    const s0 = await size(); await shot('box');
    const wraps = await p.evaluate(() => { const r = document.querySelector('backd-support').shadowRoot; return [r.querySelector('#bk-rt'), ...r.querySelectorAll('.rs span')].map(e => { const g = document.createRange(); g.selectNodeContents(e); return g.getClientRects().length; }); });
    if (kind !== 'narrow') check(`${at}: every line of it fits on one line`, wraps.every(x => x === 1), wraps.join());
    await box.click(); await p.waitForTimeout(450);
    const s1 = await size(); await shot('ticked');
    check(`${at}: ticking it saves it and moves nothing`, await input.isChecked() && (await row(email))?.is_on && s0.height === s1.height && s0.y === s1.y && await p.locator('.rs .on').evaluate(e => getComputedStyle(e).opacity) === '1');
    check(`${at}: nothing sticks out sideways`, await p.evaluate(() => { const r = document.querySelector('backd-support').shadowRoot, c = r.querySelector('.card'); return document.documentElement.scrollWidth <= innerWidth && c.scrollWidth <= c.clientWidth + 1; }));
    await box.click(); await box.click(); await box.click(); await p.waitForTimeout(500);
    check(`${at}: quick taps end on what the box shows`, !(await input.isChecked()) && !(await row(email))?.is_on);
    if (kind === 'phone' && theme === 'light') {
      await p.route('**/v1/remind', r => r.abort()); await box.click(); await p.waitForTimeout(400);
      check(`${at}: if saving fails it goes back and says so, at the same size`, !(await input.isChecked()) && /didn't save/.test(await p.locator('.rs .off').innerText()) && (await size()).height === s0.height);
      await p.unroute('**/v1/remind');
    }
    if (kind === 'desktop' && theme === 'light') {
      await input.focus(); await p.keyboard.press('Space'); await p.waitForTimeout(300);
      check(`${at}: works from the keyboard`, await input.isChecked() && (await row(email))?.is_on);
      await p.reload(); await p.locator('.launch').click(); await p.locator('#bk-email').waitFor(); await p.locator('[data-form="amount"] .bk-btn').click(); await p.locator('.wait').waitFor();
      await land((await sql("select reference from pay_links where email = $1 and status = 'pending'", [email]))[0].reference);
      await box.waitFor({ timeout: 10_000 });
      check(`${at}: supporting again in the same browser shows it already ticked`, await input.isChecked());
    }
    check(`${at}: no script errors`, errors.length === 0, errors.join('; '));
    await ctx.close();
  }
  // the renewal page, start to finish
  for (const [kind, { defaultBrowserType, ...o }] of kinds) {
    _resetCounts();
    const email = `renew-${kind}@example.com`, ctx = await b.newContext(o), p = await ctx.newPage(), errors = [];
    p.on('pageerror', e => errors.push(e.message));
    const shot = async name => SHOTS && p.screenshot({ path: path.join(SHOTS, `${name}-${kind}.png`) });
    await R.setReminder(APP, email, true);
    await sql("insert into payments (signature, reference, email, app, amount_micro, paid_at, recorded_at) values ($1, $1, $2, $3, 10000000, $4, $4)", [`old-${kind}`, email, APP, now() - 29 * DAY]);
    await giveAccess(sql, { scope: APP, email, app: APP, developer: WALLET, until: now() + DAY, lastPayment: `old-${kind}` });
    const link = (await row(email)).link_id, heights = [];
    await p.addInitScript(() => { window.H = []; const t = () => { const c = document.querySelector('backd-support')?.shadowRoot?.querySelector('.card'); if (c) H.push(c.offsetHeight); requestAnimationFrame(t); }; requestAnimationFrame(t); });
    await p.goto(`${base}/renew/${link}`);
    await p.locator('.wait').waitFor(); await p.waitForTimeout(150); await shot('renew-loading');
    check(`${kind}: the renewal page starts straight on the pay step`, /\$10/.test(await p.locator('.big').innerText()) && await p.locator('.forw').innerText() === `for r••@example.com`);
    await p.locator('.wait [data-act="to-amount"]').waitFor(); await p.waitForTimeout(200); await shot('renew');
    const seen = [...new Set(await p.evaluate(() => H))];
    if (kind !== 'narrow') check(`${kind}: nothing changes size while the payment link is made`, seen.length === 1, seen.join());
    check(`${kind}: no sideways scroll, and the full email is nowhere on the page`, await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth) && !/renew-(phone|desktop|narrow)@/.test(await p.evaluate(() => document.documentElement.outerHTML + document.querySelector('backd-support').shadowRoot.innerHTML + JSON.stringify(localStorage))));
    await p.locator('[data-act="to-amount"]').click(); await p.locator('.seg').waitFor(); await p.waitForTimeout(400);
    check(`${kind}: Change amount shows the amounts, whose access it is, and no email box`, await p.locator('.forw').isVisible() && await p.locator('#bk-email').count() === 0); await shot('renew-amount');
    await p.locator('.seg button').nth(2).click(); await p.locator('[data-form="amount"] .bk-btn').click(); await p.locator('.wait').waitFor();
    const made = await sql("select * from pay_links where email = $1 order by created_at desc", [email]);
    check(`${kind}: the payment is for the right email and the new amount`, made[0].renew && Number(made[0].amount_asked_micro) === 20e6);
    await p.reload(); await p.locator('.wait').waitFor(); await p.waitForTimeout(300);
    check(`${kind}: a reload carries on with the same payment`, (await sql('select count(*)::int as n from pay_links where email = $1', [email]))[0].n === made.length && /\$20/.test(await p.locator('.big').innerText()));
    await land(made[0].reference);
    await p.locator('.remind').waitFor({ timeout: 10_000 }); await p.waitForTimeout(700); await shot('renewed');
    check(`${kind}: once paid: until when, the box still ticked, and what the app may ask`, await p.getByText('You\'re set for another 30 days').isVisible() && !(await p.getByText('Keep supporting').isVisible()) && /Your access is on until \w+ \d+\./.test(await p.locator('.views .head p').innerText())
      && await p.locator('.remind input').isChecked() && await p.getByText('may ask you to confirm your email once').isVisible());
    check(`${kind}: this browser isn't told the email or given an unlock token`, !/unlockToken|renew-/.test(await p.evaluate(() => localStorage.getItem('backd:app_00000000000000aa') ?? '')));
    await p.goto(`${base}/renew/${link}/stop`); await shot('stop');
    await p.getByRole('button', { name: 'Stop reminders' }).click(); await p.getByText('Reminders are off').waitFor(); await shot('stopped');
    check(`${kind}: the Stop page works with a tap`, !(await row(email)) || !(await row(email)).is_on);
    check(`${kind}: no script errors on the renewal pages`, errors.length === 0, errors.join('; '));
    await ctx.close();
  }
  // the switch on /me
  for (const [kind, { defaultBrowserType, ...o }] of kinds.slice(0, 2)) {
    _resetCounts();
    const email = `me-${kind}@example.com`; await pay(email); const { Cookie } = await signIn(email);
    const ctx = await b.newContext(o), p = await ctx.newPage(); // the session cookie is Secure: over plain http the test hands it on itself
    await p.route('**/v1/me/*', async r => { const res = await fetch(r.request().url(), { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base, Cookie }, body: r.request().postData() }); await r.fulfill({ status: res.status, contentType: 'application/json', body: await res.text() }); });
    await p.goto(`${base}/me`); const sw = p.locator('.sw'); await sw.waitFor(); await p.waitForTimeout(900);
    const h = (await p.locator('.rows').boundingBox()).height;
    await sw.click(); await p.waitForTimeout(400); if (SHOTS) await p.screenshot({ path: path.join(SHOTS, `me-${kind}.png`), fullPage: true });
    check(`${kind}: the switch on the supporter page turns it on, and says what it does`, await sw.getAttribute('aria-checked') === 'true' && (await row(email))?.is_on && (await p.locator('.rows').boundingBox()).height === h && await p.getByRole('switch', { name: 'Email me when it\'s time to renew' }).count() === 1);
    await sw.click(); await p.waitForTimeout(400);
    check(`${kind}: and off again`, await sw.getAttribute('aria-checked') === 'false' && !(await row(email)));
    await ctx.close();
  }
  await b.close(); host.close();
}

await srv.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
