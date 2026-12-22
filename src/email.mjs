// Sends the one-time unlock code. Two modes:
//  - "log" (default): prints the code to the console, for local testing only. On a hosted server
//    (Vercel, Railway) it prints neither the email nor the code.
//  - "resend": sends a real email through Resend (https://resend.com) when
//    BACKD_EMAIL=resend. The key comes from RESEND_API_KEY, or is added by the
//    cloud proxy as a network secret. Without a verified domain, Resend only
//    delivers from onboarding@resend.dev to the Resend account owner's own address.
export const outbox = []; // last codes "sent" in log mode, so tests can read them

export async function sendCode(email, code, appName = 'this app') {
  const subject = `Your Backd code: ${code}`;
  const text = `Your code to unlock Supporter access in ${appName} is ${code}.\n` +
    `It expires in 10 minutes. If you did not ask for it, ignore this email.\n` +
    `Backd will never ask for your wallet's secret phrase or private key.`;
  if (await deliver(email, subject, text)) return;
  outbox.push({ email, code, at: Date.now() });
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

// Through Resend when it is set up (true), else nothing is sent (false: log mode).
async function deliver(email, subject, text) {
  if (!(process.env.BACKD_EMAIL === 'resend' || process.env.RESEND_API_KEY)) return false;
  const headers = { 'Content-Type': 'application/json' };
  if (process.env.RESEND_API_KEY) headers.Authorization = `Bearer ${process.env.RESEND_API_KEY}`;
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST', headers,
    body: JSON.stringify({ from: process.env.BACKD_EMAIL_FROM || 'Backd <onboarding@resend.dev>', to: email, subject, text }),
  });
  if (!r.ok) throw new Error(`email provider error ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return true;
}
