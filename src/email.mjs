// Sends the one-time unlock code. Two modes:
//  - "log" (default): prints the code to the console, for local testing only. On a hosted server
//    (Vercel, Railway) it prints neither the email nor the code.
//  - "resend": sends a real email through Resend (https://resend.com) when
//    BACKD_EMAIL=resend. The key comes from RESEND_API_KEY, or is added by the
//    cloud proxy as a network secret. Without a verified domain, Resend only
//    delivers from onboarding@resend.dev to the Resend account owner's own address.
import { SITE_HOST, SUPPORT_EMAIL } from '../site.config.mjs';
export const outbox = []; // last codes "sent" in log mode, so tests can read them

// purpose 'portal': the code signs in to the supporter page (your-backd.example.com/me), where every app you back is listed.
export async function sendCode(email, code, appName = 'this app', purpose = 'unlock') {
  const subject = `Your Backd code: ${code}`;
  const text = (purpose === 'portal' ? `Your code to see the apps you back on Backd is ${code}.\n` : `Your code to unlock Supporter access in ${appName} is ${code}.\n`) +
    `It expires in 10 minutes. If you did not ask for it, ignore this email.\n` +
    `Backd will never ask for your wallet's secret phrase or private key.`;
  if (await deliver(email, subject, text)) return;
  outbox.push({ email, code, purpose, at: Date.now() });
  if (process.env.BACKD_QUIET) return;
  // On a hosted server the log is kept by the host: never write a supporter's email or code there.
  if (process.env.VERCEL || process.env.RAILWAY_ENVIRONMENT) console.log('[email:log] a code was asked for, but email sending is off here (set RESEND_API_KEY)');
  else console.log(`[email:log] to ${email}: code ${code}`); // local testing only
}

// Pay by Card's one reminder (src/cardunsent.mjs): a card payment went through but its USDC wasn't sent on
// to the app. Sent once per card payment. No key, no code and no wallet address in it: only the link to
// your-backd.example.com/wallet, where Coinbase's own email code is asked before anything is shown.
export function cardReminderText({ amount, appName, link }) {
  const usd = `$${amount}`;
  return {
    subject: `Your ${usd} USDC is waiting`,
    text: `You added ${usd} USDC to your own wallet by card, to support ${appName}. It hasn't been sent to ${appName}.\n` +
      `It's in your wallet, and it's yours. Backd doesn't hold it.\n\n` +
      `Send it or Take It With You: ${link}\n\n` +
      `Sent once, because the USDC is still in your wallet. Backd never asks for your key or your codes by email.`,
  };
}
export async function sendCardReminder(email, info) {
  const { subject, text } = cardReminderText(info);
  if (await deliver(email, subject, text)) return;
  outbox.push({ email, reminder: true, subject, text, at: Date.now() });
  if (!process.env.BACKD_QUIET && !process.env.VERCEL && !process.env.RAILWAY_ENVIRONMENT) console.log(`[email:log] to ${email}: ${subject}`);
}

// "Email me when it's time to renew" (src/renewal.mjs): one email, the day before Supporter access ends. The links hold a
// random id, never the email. Says who sent it, why, and how to stop it (CASL).
export function renewReminderText({ appName, endsOn, tomorrow, amount, link, stopLink, testMoney }) {
  return {
    subject: `Your Supporter access in ${appName} ends ${tomorrow ? 'tomorrow' : 'today'}`,
    text: `Your Supporter access in ${appName} ends on ${endsOn}.\n\n` +
      `To keep it for another 30 days, open this link. ${amount ? `It's set to the $${amount} you gave last time, and you can change it.` : 'You name your price there.'}\n` +
      `${link}\n\n` +
      `Nothing is paid until you approve it in your wallet. If you do nothing, your access just ends.\n\n` +
      (testMoney ? `Backd still runs on test money, so nothing here has real value.\n\n` : '') +
      `You asked for this reminder when you supported ${appName}.\nStop these reminders: ${stopLink}\n\n` +
      `Backd, ${SITE_HOST}.${SUPPORT_EMAIL ? ` Questions: ${SUPPORT_EMAIL}.` : ''} Privacy: ${SITE_HOST}/privacy`,
    // one-click unsubscribe in the mail app itself (RFC 8058)
    headers: { 'List-Unsubscribe': `<${stopLink}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
  };
}
export async function sendRenewReminder(email, info) {
  const { subject, text, headers } = renewReminderText(info);
  if (await deliver(email, subject, text, headers)) return;
  outbox.push({ email, renew: true, subject, text, headers, at: Date.now() });
  if (!process.env.BACKD_QUIET && !process.env.VERCEL && !process.env.RAILWAY_ENVIRONMENT) console.log(`[email:log] to ${email}: ${subject} ${info.link}`);
}

// Through Resend when it is set up (true), else nothing is sent (false: log mode).
export async function deliver(email, subject, text, extraHeaders = null) {
  if (!(process.env.BACKD_EMAIL === 'resend' || process.env.RESEND_API_KEY)) return false;
  const headers = { 'Content-Type': 'application/json' };
  if (process.env.RESEND_API_KEY) headers.Authorization = `Bearer ${process.env.RESEND_API_KEY}`;
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST', headers,
    signal: AbortSignal.timeout(10_000),
    body: JSON.stringify({ from: process.env.BACKD_EMAIL_FROM || 'Backd <onboarding@resend.dev>', to: email, subject, text, ...(extraHeaders ? { headers: extraHeaders } : {}) }),
  });
  if (!r.ok) throw Object.assign(new Error(`email provider error ${r.status}: ${(await r.text()).slice(0, 200)}`), { refused: true });
  return true;
}
