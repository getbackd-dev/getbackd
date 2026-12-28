// "Email me when it's time to renew": one reminder the day before Supporter access ends, with a link to renew.
//
// Backd never charges anyone again by itself (nobody's money or keys are ever held), so monthly support is a
// reminder plus one tap: the supporter ticks a box on the thank-you screen, gets one email the day before the
// 30 days are up, and its link opens the usual payment with the amount they gave last time. Nothing is paid until
// they approve it in their own wallet.
//
// By the book (CASL, privacy policy, OWASP):
//  - Opt-in only: the box starts empty. It can be ticked only by the browser that made a payment that landed (the
//    payment's claim secret), or by a supporter signed in on /me with an emailed code.
//  - One email per 30 days of access, marked as sent before it goes out, so never two. If they don't renew,
//    nothing more is sent. At most REMINDERS_PER_DAY a day, so unlock codes always have room (Resend's free plan).
//  - Every email has a link that stops them. It works without signing in, for as long as Backd keeps the row, and also
//    as one-click unsubscribe in mail apps (RFC 8058).
//  - The links hold a random id, never the email. Whoever opens one sees the app's name, a masked email
//    (y••@example.com), the last amount and the end date: never the full email, not even after paying
//    (server.mjs answers a renewal's payment with the masked email and no unlock token), and Pay by Card, which needs
//    the full email, sends them to the app's support page to type it.
//  - Opening a link changes nothing (mail scanners open links): paying needs a wallet, stopping needs a tap (POST).
//  - The thank-you screen only shows the box already ticked to the browser that ticked it before (a random key kept
//    there, its hash here), so paying with someone else's email never shows whether that person backs the app.
//  - Kept: app, email, on or off and when, when the last reminder went out. Deleted 60 days after access ends or
//    after it was turned off, with the supporter's own removal, a privacy request, or the app.
import crypto from 'crypto';
import { sql, now, hits, lockOnce, unlock, noteChange } from './store.mjs';
import { toUsdc } from './records.mjs';
import { AccessError, developerByAppId, minOf } from './access.mjs';
import { linkAmount, portalPage, esc } from './supportpage.mjs';
import { sendRenewReminder } from './email.mjs';
import { NETWORK } from './solana.mjs';

export const REMINDERS_PER_DAY = 30;       // Resend's free plan: 100 emails a day, shared with unlock codes and newsletter sign-ups
export const KEEP_AFTER_DAYS = 60;         // after access ends, or after reminders are turned off (the emailed Stop link keeps working)
export const RENEW_WINDOW_MS = 3 * 864e5;  // the renew page takes a payment this long before access ends (days don't add up, so not sooner)
const DAY = 864e5;
const sha = x => crypto.createHash('sha256').update(x).digest('hex');
const norm = e => String(e ?? '').trim().toLowerCase();
const LINK_RE = /^[0-9a-f]{32}$/;
const KEY_RE = /^[0-9a-f]{32}$/;

// The date access ends, as said to people, "YYYY-MM-DD". Backd doesn't know anyone's time zone, so it takes the date
// it is on the US west coast: elsewhere access can last some hours longer than said, never shorter.
export const endDay = until => new Date(until - 8 * 3600e3).toISOString().slice(0, 10);
export const mailDay = until => new Date(until - 8 * 3600e3 - DAY).toISOString().slice(0, 10);
export const sayDay = day => new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', day: 'numeric', timeZone: 'UTC' });

// "yourname@example.com" -> "y••@example.com"
export const maskEmail = e => { const [, first = '', host = ''] = /^(.).*@(.+)$/.exec(String(e ?? '')) ?? []; return `${first}••@${host}`; };

const until = async (app, email) => (await sql('select active_until from supporters where scope = $1 and email = $2', [app, norm(email)]))[0]?.active_until ?? null;

// ---------- on and off ----------
// The box on the thank-you screen: when access ends, when the email would go out, and whether it is already on
// (only said to the browser that turned it on, or to the holder of the emailed link).
export async function reminderBox(app, email, { key = null, renewing = false } = {}) {
  const end = await until(app, email);
  if (!end || end <= now()) return null;
  const [row] = await sql('select is_on, browser_hash from renew_reminders where app = $1 and email = $2', [app, norm(email)]);
  const known = renewing || (KEY_RE.test(String(key ?? '')) && !!row?.browser_hash && row.browser_hash === sha(String(key)));
  return { on: !!(known && row?.is_on), mailOn: mailDay(end), endsOn: endDay(end) };
}
export async function setReminder(app, email, on, key = null) {
  const e = norm(email), t = now();
  if (on) {
    const hash = KEY_RE.test(String(key ?? '')) ? sha(String(key)) : null;
    await sql(`insert into renew_reminders (app, email, link_id, is_on, changed_at, browser_hash) values ($1, $2, $3, true, $4, $5)
      on conflict (app, email) do update set is_on = true, changed_at = excluded.changed_at, browser_hash = coalesce(excluded.browser_hash, renew_reminders.browser_hash)`,
    [app, e, crypto.randomBytes(16).toString('hex'), t, hash]);
    return;
  }
  // never emailed: nothing points at the row, so it goes. Otherwise it stays (off), so the emailed links keep working.
  await sql('delete from renew_reminders where app = $1 and email = $2 and sent_at is null', [app, e]);
  await sql('update renew_reminders set is_on = false, changed_at = $3 where app = $1 and email = $2 and is_on', [app, e, t]);
}
export async function remindersOn(email) {
  return new Set((await sql('select app from renew_reminders where email = $1 and is_on', [norm(email)])).map(r => r.app));
}
export async function pruneReminders() {
  const [{ n }] = await sql(`with gone as (delete from renew_reminders r where (not r.is_on and r.changed_at < $1)
      or not exists (select 1 from supporters s where s.scope = r.app and s.email = r.email and s.active_until > $1) returning 1)
    select count(*)::int as n from gone`, [now() - KEEP_AFTER_DAYS * DAY]);
  await noteChange(sql, 'delete', 'renew_reminders', n, 'retention');
}

// ---------- the emails (daily sweep) ----------
export const renewLink = (base, id) => `${base}/renew/${id}`;
// Sent on the day before access ends, from noon UTC (morning in the Americas, afternoon in Europe); if that day was
// missed, any time in the last 20 hours. Returns how many went out and how many wait because the day's limit is used up.
export async function sendReminders(base, log = console.log) {
  const t = now(), out = { sent: 0, held: 0 }, tomorrow = new Date(t + DAY).toISOString().slice(0, 10);
  const rows = await sql(`select r.app, r.email, r.link_id, r.sent_for, r.sent_at, s.active_until, s.last_payment, a.name
    from renew_reminders r join supporters s on s.scope = r.app and s.email = r.email join apps a on a.app_id = r.app
    where r.is_on and s.active_until > $1 and s.active_until < $2 and r.sent_for is distinct from s.active_until
    order by s.active_until limit 500`, [t, t + 2 * DAY]);
  const due = rows.filter(r => endDay(r.active_until) <= tomorrow && (new Date(t).getUTCHours() >= 12 || r.active_until - t < 20 * 3600e3));
  if (!due.length || !(await lockOnce('renew:send', 120))) return out;
  try {
    let left = REMINDERS_PER_DAY - await hits(sql, 'renew-mail', DAY);
    for (const r of due) {
      if (left <= 0) { out.held++; continue; }
      // marked first: never two emails for the same 30 days, even if the email service answers late
      const mark = await sql(`update renew_reminders set sent_for = $3, sent_at = $4 where app = $1 and email = $2 and is_on
        and sent_for is distinct from $3 returning 1`, [r.app, r.email, r.active_until, t]);
      if (!mark.length) continue;
      left--;
      await sql("insert into limit_hits (key, at) values ('renew-mail', $1)", [t]);
      const day = endDay(r.active_until), link = renewLink(base, r.link_id);
      try {
        await sendRenewReminder(r.email, { appName: r.name, endsOn: sayDay(day), tomorrow: day === tomorrow, amount: await lastAmount(r), link, stopLink: `${link}/stop`, testMoney: NETWORK.testMoney });
        out.sent++;
      } catch (e) {
        log('renewal reminder not sent:', String(e.message).split(':')[0]); // not the whole answer: it can repeat the address
        // refused outright = it didn't go out, so the next run may try again; no answer = it may have, so it isn't repeated
        if (e.refused) await sql('update renew_reminders set sent_for = $3, sent_at = $4 where app = $1 and email = $2', [r.app, r.email, r.sent_for, r.sent_at]);
      }
    }
    if (out.held) log(`renewal reminders: ${out.held} over today's limit of ${REMINDERS_PER_DAY}`);
  } finally { await unlock('renew:send').catch(() => {}); }
  return out;
}
// What they gave last time, for this app ("10", "7.5"), or null.
async function lastAmount({ app, email, last_payment }) {
  const [p] = await sql(`select amount_micro from payments where email = $1 and (app = $2 or (app is null and signature = $3)) order by paid_at desc limit 1`, [email, app, last_payment ?? '']);
  return p ? linkAmount(Number(toUsdc(p.amount_micro)).toFixed(2)) : null;
}

// ---------- the emailed links ----------
async function byLink(id) {
  if (!LINK_RE.test(String(id ?? ''))) return null;
  const [r] = await sql(`select r.app, r.email, r.link_id, r.is_on, s.active_until, s.last_payment from renew_reminders r
    left join supporters s on s.scope = r.app and s.email = r.email where r.link_id = $1`, [String(id)]);
  const dev = r && await developerByAppId(r.app);
  return dev ? { ...r, dev } : null;
}
// Who a renewal pays for: the app and email behind the link. The email goes into the payment link on Backd's side only.
export async function renewalOf(appId, id) {
  const r = await byLink(id);
  if (!r || r.app !== appId) throw new AccessError('unknown_link', 'This renewal link doesn\'t work any more', 404);
  return { dev: r.dev, email: r.email };
}

const form = (id, on, label, main) => `<form method="post" action="/renew/${id}/stop"><input type="hidden" name="on" value="${on}"><button class="btn${main ? ' main' : ''}" type="submit">${label}</button></form>`;
// GET /renew/<id> (the usual popup, straight on paying) and GET|POST /renew/<id>/stop. Returns { status, body }.
export async function renewPage(urlPath, method, body = {}) {
  const [, id, stop] = /^\/renew\/([0-9a-f]{32})(\/stop)?\/?$/.exec(urlPath) ?? [];
  const r = await byLink(id), t = now();
  if (!r) return { status: 404, body: portalPage('Link not found · Backd', `<div class="note"><h1>This link doesn't work any more</h1>
    <p>Nothing was paid, and Backd won't send you reminders from it. To support an app again, open the app and use its Support button.</p></div>`) };
  const app = esc(r.dev.name), active = r.active_until > t, end = active ? esc(sayDay(endDay(r.active_until))).replace(' ', '&nbsp;') : '';
  if (stop) {
    let on = r.is_on;
    if (method === 'POST') { on = body.on === '1'; if (on !== r.is_on) await setReminder(r.app, r.email, on); }
    const still = active ? ` Your Supporter access stays on until ${end}.` : '';
    return { status: 200, body: on ? portalPage(`Stop reminders for ${r.dev.name}? · Backd`, method === 'POST'
      ? `<div class="note"><h1>Reminders are on</h1><p>We'll email you once, the day before your Supporter access in ${app} ends.</p>${form(id, 0, 'Turn off')}</div>`
      : `<div class="note"><h1>Stop reminders for ${app}?</h1><p>${active ? `Your Supporter access stays on until ${end}. You just won't get the email.` : `We won't email you about ${app} again.`}</p>${form(id, 0, 'Stop reminders', true)}</div>`)
      : portalPage('Reminders are off · Backd', `<div class="note"><h1>Reminders are off</h1><p>We won't email you about ${app} again.${still}</p>${form(id, 1, 'Turn back on')}</div>`) };
  }
  // Paid already (days don't add up, so paying now would only waste some): say so instead of asking again.
  if (active && r.active_until - t > RENEW_WINDOW_MS) return { status: 200, body: portalPage(`Keep supporting ${r.dev.name} · Backd`,
    `<div class="note"><h1>You're all set</h1><p>Your Supporter access in ${app} is on until ${end}. There's nothing to pay now.</p></div>`) };
  const last = await lastAmount(r), min = minOf(r.dev), amount = last && Number(last) < min ? linkAmount(min) : last;
  return { status: 200, body: portalPage(`Keep supporting ${r.dev.name} · Backd`, `<h1 class="ask" data-before>Keep supporting ${app}</h1>
    <h1 class="ask" data-after hidden>You're set for another 30 days</h1>
    ${NETWORK.testMoney ? '<p class="test" data-before>Test money only. Nothing here has real value.</p>' : ''}
    <backd-support page theme="dark" app-id="${esc(r.app)}" app-name="${app}" renew="${r.link_id}" for-email="${esc(maskEmail(r.email))}"${amount ? ` amount="${esc(amount)}"` : ''}></backd-support>
    <p class="test" data-before>Your USDC goes straight to ${app}${/s$/i.test(r.dev.name) ? "'" : "'s"} wallet. Payments are final.</p>
    <p class="test" data-after hidden>${app} may ask you to confirm your email once.</p>`) };
}
