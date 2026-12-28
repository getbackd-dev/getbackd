# Set up Backd in this app (instructions for a coding agent)

You are adding Backd to the user's web app. Backd lets the app's users support it with a name-your-price amount in USDC on Solana, paid straight to the developer's wallet, and tells the app's server whether a person is an active supporter (paid in the last 30 days). Backd never holds money or keys. Status: Solana devnet with test USDC only, for now.

Do the work yourself. Only ask the user for what you can't know.

## 1. Look at the app, then ask once

Before changing anything, read the app's code and check it fits: a web app with a server or serverless functions that can keep a secret key. Native mobile, desktop-only or CLI apps, and apps that need card payments, are not a fit: say so and stop. A static site with no server (GitHub Pages, for example) can show the Support button but can't lock anything: offer the button alone, or a small serverless function first if they want something locked.

Then send the user one short message (about 5 lines) and wait for their answer:
- **Fit:** good fit / fits with changes, in one sentence.
- **Support button:** where it goes (bottom-left if something already sits bottom-right).
- **Unlock ideas:** 2 or 3 existing extras that could be supporter-only (exports, themes, higher limits), never the app's core or the user's own data.
- **Setup:** files you'll touch (usually 3 to 4) and what's unusual, if anything.
- **To go ahead:** their PUBLIC Solana wallet address (where USDC arrives) and which feature to unlock, or none for just the Support button. Never ask for a private key or seed phrase. No wallet yet? They make one themselves in a wallet app such as Phantom or Solflare and paste its public address; never create a wallet for them, because you would see its secret. An address that starts with `0x` is Ethereum, not Solana: ask for the Solana one.

If they already gave the wallet address and feature, their message is the go-ahead: put the same short look (Terms line included) in your reply and carry on without waiting. If they only asked whether Backd fits, stop after the look.

## 2. Register the app

```bash
curl -s -X POST https://your-backd.example.com/v1/register \
  -H "Content-Type: application/json" \
  -d '{"name": "<app name>", "wallet": "<public address>"}'
```

Save `appId` (public) and `apiKey` (secret, starts with `sk_`, shown only once).

**If that request is blocked.** Cloud coding sandboxes (Claude Code on the web, Codex cloud) only reach allowlisted domains by default, so `your-backd.example.com` may answer with a proxy 403 or "host not allowed". Don't retry in a loop. If Backd's plug-in tools are available to you (for example the Backd connector in Claude), use `backd_register_app` and later `backd_verify_setup` instead of curl. Otherwise tell the user in one line to allow `your-backd.example.com` in their cloud environment's network settings (Claude Code on the web: the environment's Network access, Limited, Allowed domains; Codex cloud: the environment's agent internet access, with POST allowed), then try again. The user's deployed app reaches Backd normally; this only affects the sandbox. A 403 with the header `x-vercel-mitigated: challenge` is the hosting provider's automatic check instead: wait a minute, retry once, and tell the user if it persists.

## 3. Store the key safely

Add `BACKD_API_KEY=<apiKey>` to the server's environment file (usually `.env`). Make sure that file is git-ignored (create `.gitignore` if there is none). Check the app actually loads it: if nothing reads `.env` yet (no `dotenv`, framework or host doing it), use `node --env-file-if-exists=.env` in the start script on Node 22.9+ (`--env-file=.env` on Node 20.6+ fails when the file is missing), or `dotenv`. A hosting service (Vercel, Netlify, Railway, Render...) never sees `.env`: if the app is deployed, the user must also add `BACKD_API_KEY` in that host's environment settings (say so in step 8). Never put the key in browser code, and don't print it back to the user in full.

## 4. Add the Support button

Before `</body>` of the main HTML page (for Vite React/Vue/Svelte that's `index.html`):

```html
<script type="module" src="https://your-backd.example.com/widget/backd-widget.mjs"></script>
<backd-support app-id="<appId>"></backd-support>
```

To put the button bottom-left, add `position="bottom-left"`. Other options (name, theme, amounts): https://your-backd.example.com/llms-full.txt, section "Widget options".

If the app sends a Content-Security-Policy (Helmet does by default), add `https://your-backd.example.com` to `script-src`, `connect-src`, `img-src` and `frame-src`, and allow `'unsafe-inline'` in `style-src` (styles only). Otherwise the button never appears.

## 5. Add the server check

If nothing is locked (the user wants just the Support button), skip steps 5 and 6: the page needs no server route yet, and the key simply waits in `.env` for later.

Add a route `POST /api/backd-access` in the app's own server language. It reads `{unlockToken}` from the body, calls Backd, and returns `{"active": true|false}`:

```
POST https://your-backd.example.com/v1/access
Authorization: Bearer <BACKD_API_KEY from the environment>
Content-Type: application/json
{"unlockToken": "<token>"}
```

Return `active: true` only when the response is OK and its `active` is exactly `true`. Ready-made Node, Next.js and Python versions: https://your-backd.example.com/llms-full.txt (section "Check supporters on the server").

## 6. Turn features on for supporters

Only lock a feature whose server check from step 5 exists and answers. Without it the feature stays locked for everyone, people who paid included.

In the page, send the token to `/api/backd-access` when the widget loads (`document.querySelector('backd-support').unlockToken`, after `customElements.whenDefined('backd-support')`) and when the `backd:unlocked` event fires (`event.detail.unlockToken`). Enable the supporter-only feature only when the server says active. While it's locked, disable or hide it and show `<backd-unlock>Unlock <feature></backd-unlock>` next to it (that element is itself a button that opens the Support popup, so don't put another button inside it); hide the `<backd-unlock>` (`hidden`) once active.

The page is only the look. Also guard the feature's own server route (the export, the theme save, the limit): it must check the token with Backd itself and refuse (for example 402) when not active, or anyone can call it directly. Have the page send the token with the request, for example in an `X-Backd-Unlock-Token` header. If the feature is a plain link or `location.href` download, switch it to `fetch()` with that header and save the response as a file.

**If the app has its own sign-in,** the unlock belongs to the browser, not the account: the next person on that browser would have it, and the supporter wouldn't on their phone. So when Backd says active for a signed-in user, save the answer's `email` and `activeUntil` on their account, and count the account as a supporter until then. Link each supporter email to one account only. Put the account's email in the button's `email` attribute so the box is filled in.

## 7. Check it works

- With the key loaded into the shell from `.env` (not typed in), `curl -s -X POST https://your-backd.example.com/v1/app-check -H "Authorization: Bearer $BACKD_API_KEY" -H "Content-Type: application/json" -d '{}'` returns the app. This is the check that proves the key is right: a wrong or missing key gets `401 bad_api_key` here, while your own route below would only answer `{"active": false}`.
- If you can start the app, posting `{"unlockToken": "not-a-real-token"}` to its `/api/backd-access` returns `{"active": false}`, and the guarded feature route refuses a request without a real token.

## 8. Tell the user

Say in plain words what you added and where, that the key is in `.env` (git-ignored), that a deployed app also needs `BACKD_API_KEY` in its host's environment settings (name the host if you know it), and that it runs on Solana's test network with test USDC for now (so if the app is live, suggest trying the lock on a local or preview copy first: visitors can't buy their way past it with real money yet). In the app's UI, say "Support", "Supporter access" and "name your price".

Tell them how to try a payment, because you can't: use a second wallet or account (the one that receives can't support its own app), switch it to devnet (Phantom: Settings, Developer Settings, Testnet Mode, Solana Devnet), get free test USDC at https://faucet.circle.com (choose Solana Devnet), then press Support and pay. The locked feature should turn on within seconds.


Also tell them: supporters' AI agents can pay too, with no extra setup, through the app's x402 door `https://your-backd.example.com/api/x402/support?app=<appId>` (it can go in the app's docs or llms.txt).

Optional: the hosted MCP plug-in at https://your-backd.example.com/mcp gives agents Backd tools for later changes (Claude Code: `claude mcp add --transport http backd https://your-backd.example.com/mcp`). It is not needed for this setup.
