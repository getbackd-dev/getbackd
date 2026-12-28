// The Backd fit check: a fixed playbook, written by Backd, that a developer's own AI agent follows to
// judge how Backd would fit the app open in front of it. The agent reads the code locally and writes
// the report itself: the developer's code never reaches Backd, and Backd runs no model.
// Security: this text is a constant. Nothing a caller sends is ever echoed into it (prompt-injection
// rule from the 2026-12-02 audit), so the tool and the prompt take no arguments.
import { SITE_URL } from '../site.config.mjs';

export function fitCheckPlaybook(base = SITE_URL) {
  const b = String(base).replace(/\/$/, '');
  return `# Backd fit check: playbook for the developer's agent

Your job: look at the app in this workspace and tell the developer, in a short report, how Backd would fit it. Read only for this step. Do not change files, register the app, or send any of its code or data anywhere (Backd never sees it). If you can't read the code (for example in a plain chat), ask the developer to share the main page, the server entry file and the package or dependency list, then work from those.

## What Backd is (only promise these facts)
- A floating Support button and popup. Supporters name their price in USDC on Solana; it goes straight from their wallet to the developer's public wallet. Backd never holds money or keys and takes no commission.
- Supporter access: anyone who paid at least the app's minimum (default 1 USDC) in the last 30 days. The app's server asks Backd yes or no with a secret key.
- Who the supporter is: the popup asks for an email and gives that browser an unlock token for 30 days. The app does NOT need its own sign-in. On another device, the supporter gets access back with a 6-digit email code.
- Supporters' AI agents can pay too (x402), with no extra setup.
- Web apps only. USDC on Solana only. Test network (devnet, test USDC) for now. No cards, invoices, refunds, subscriptions or payouts in other currencies.

## Look for
1. Fit: is this a web app that runs in a browser? Is there a server or serverless functions (Express, Next.js routes, Flask, Vercel/Netlify functions...) that can keep a secret key? A static site can show the Support button but can't lock features: don't lock anything there unless a serverless function is added first. Native mobile, desktop-only, CLI or browser-extension-only apps are not a fit. If the app must take card payments or sells per-seat plans, Backd isn't the right tool: say so.
2. Users: does it already have sign-in? If yes, note where the logged-in user is known, so Supporter access can also be saved on their account (the answer's email and activeUntil) after the server says yes; otherwise it stays with the browser. If no, the per-browser unlock is enough to start.
3. Support button: the main HTML page or root layout where the button would sit (one place, every page). Point out anything already in the bottom-right corner (chat bubble, cookie banner) and suggest bottom-left if it clashes.
4. Features to unlock: 2 or 3 existing features that are nice extras but not core (exports, themes, extra limits, early access, bigger uploads). Never suggest locking what the app is for, data the user already owns, or anything safety-related. Give file paths.
5. Size of the job: files to touch (usually 3 to 4: the page with the button, a new /api/backd-access route, the .env file, each locked feature), the server language, and anything that would make it harder.

## Report (about 5 lines, under 120 words, plain English)
- Fit: Good fit / Fits with changes / Not a fit, in one sentence (sign-in included if it matters).
- Support button: where.
- Unlock ideas: 2 or 3, each with its file.
- Setup: files touched and anything unusual.
- To go ahead: ask for their PUBLIC Solana wallet address and which feature to unlock (or none, just the Support button). Never ask for a private key or seed phrase, and never create a wallet for them.

If the developer asked you to add Backd, this look is step one of setup: once they answer, carry on (backd_register_app, or ${b}/setup). If they only asked about fit, stop after the report.

Wording: say "Support", "Supporter access" and "name your price", not gift or charity words. Don't promise anything about money beyond the facts above. Safety questions: ${b}/safety`;
}
