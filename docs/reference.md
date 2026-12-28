# Backd docs

Backd adds name-your-price **Supporter access** to a web app. Supporters pay what they want in USDC on Solana, straight from their wallet to the developer's wallet. The developer's server asks Backd "is this person an active supporter?" and gets yes or no. Active means they paid at least the app's minimum in the last 30 days.

Backd never holds or routes money, never has anyone's keys, and takes no commission. Developers only give Backd a public wallet address.

> Status: test network only (Solana devnet, test USDC). Base URL: `https://your-backd.example.com`. Last updated 27 December 2026.

## Quick start

Three steps: register the app, add the widget to the page, check supporters on the server. Or let an AI coding agent do all of it: see [For AI agents](#for-ai-agents).

### 1. Register the app

Use the developer's **public** Solana wallet address (the address that receives USDC). Never a private key or seed phrase. No wallet yet? Make one in a wallet app such as Phantom or Solflare; it's free.

```bash
curl -X POST https://your-backd.example.com/v1/register \
  -H "Content-Type: application/json" \
  -d '{"name": "My App", "wallet": "YOUR_PUBLIC_SOLANA_ADDRESS"}'
```

The answer has `appId` (public, goes in the page) and `apiKey` (secret, starts with `sk_`, shown once). Put the key in the server's environment as `BACKD_API_KEY`, never in browser code or git. Optional: `"minAmount": 3` sets the smallest payment that gives access (default 1 USDC).

### 2. Add the widget

Paste before `</body>` in the main HTML page (for React, Vue or Svelte with Vite, that's `index.html`):

```html
<script type="module" src="https://your-backd.example.com/widget/backd-widget.mjs"></script>
<backd-support app-id="app_..."></backd-support>
<script type="module">
  // Ask YOUR server whether this visitor is an active supporter.
  async function refreshSupporterAccess(token) {
    if (!token) return false;
    const r = await fetch('/api/backd-access', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ unlockToken: token }) });
    const { active } = await r.json().catch(() => ({}));
    document.documentElement.toggleAttribute('data-backd-supporter', !!active);
    document.querySelectorAll('backd-unlock').forEach(b => b.hidden = !!active);
    return !!active;
  }
  // Fires right after a supporter pays.
  document.addEventListener('backd:unlocked', e => refreshSupporterAccess(e.detail.unlockToken));
  customElements.whenDefined('backd-support')
    .then(() => refreshSupporterAccess(document.querySelector('backd-support').unlockToken));
</script>
```

To lock a feature, put `<backd-unlock>Unlock Pro themes</backd-unlock>` where it lives. It opens the Support popup, where visitors name their price; someone who already paid on another device taps "Already a supporter?" there for an email code. Turn the feature on only when your server says `active`.

### 3. Check supporters on the server

Add a `POST /api/backd-access` route that forwards the unlock token to Backd with the secret key.

**Node (Express)**

```js
// backd-access.mjs
export async function isActiveSupporter(unlockToken) {
  if (!unlockToken) return false;
  const r = await fetch('https://your-backd.example.com/v1/access', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.BACKD_API_KEY}` },
    body: JSON.stringify({ unlockToken }),
  });
  const data = await r.json().catch(() => ({}));
  return r.ok && data.active === true;
}

// app.use(express.json());
// app.post('/api/backd-access', async (req, res) =>
//   res.json({ active: await isActiveSupporter(req.body?.unlockToken) }));
```

**Next.js (app router)**

```ts
// app/api/backd-access/route.ts
export async function POST(req: Request) {
  const { unlockToken } = await req.json().catch(() => ({}));
  if (!unlockToken) return Response.json({ active: false });
  const r = await fetch('https://your-backd.example.com/v1/access', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.BACKD_API_KEY}` },
    body: JSON.stringify({ unlockToken }),
  });
  const data = await r.json().catch(() => ({}));
  return Response.json({ active: r.ok && data.active === true });
}
```

In Next.js, load the widget from a client component with `next/script` (`strategy="afterInteractive"`) and render `<backd-support app-id="app_...">` after `{children}` in `app/layout.tsx`.

**Python (Flask)**

```python
import os, requests

def is_active_supporter(unlock_token: str) -> bool:
    if not unlock_token:
        return False
    r = requests.post("https://your-backd.example.com/v1/access",
                      headers={"Authorization": f"Bearer {os.environ['BACKD_API_KEY']}"},
                      json={"unlockToken": unlock_token}, timeout=10)
    return r.ok and r.json().get("active") is True

# @app.post("/api/backd-access")
# def backd_access():
#     return {"active": is_active_supporter((request.get_json(silent=True) or {}).get("unlockToken"))}
```

Always re-check on the server before serving anything that matters. The browser can be edited.

### 4. Check the setup

```bash
curl -X POST https://your-backd.example.com/v1/app-check \
  -H "Authorization: Bearer $BACKD_API_KEY" -H "Content-Type: application/json" -d '{}'
```

Returns the app's name, wallet, minimum, supporter count and whether the wallet already has a USDC account. Then post a fake token to your own route: `{"unlockToken": "not-a-real-token"}` should answer `{"active": false}`.

### 5. Try a payment with test money

1. Use a second wallet or account. The wallet that receives the money can't support its own app.
2. Switch it to devnet. In Phantom: Settings, Developer Settings, Testnet Mode, Solana Devnet.
3. Get free test USDC at [faucet.circle.com](https://faucet.circle.com): choose Solana Devnet and paste that wallet's address.
4. Open your app in a browser with that wallet, press Support and pay. The locked feature should turn on within seconds.

## Dashboard

Open [/dashboard](/dashboard) and sign in with the wallet your supporters pay into. Your wallet signs a short message; it is not a payment and can't move money. Apps set up with that wallet appear on their own. You see your active supporters, the USDC sent to you in the last 30 days and the supporter list, and you can change the minimum, swap the secret key, move payouts to another wallet or delete the app. Swapping the key, changing the wallet and deleting ask your wallet to sign again.

## How it works

1. The visitor taps **Support**, picks or types an amount, and gives an email.
2. Backd creates a Solana Pay request with a unique reference for that email and amount. The supporter's wallet sends USDC straight to the developer's wallet. On a phone browser, the Phantom and Solflare buttons ask the wallet app to approve and send the supporter back to the same page; the wallet app signs and Backd passes the signed transfer to the network unchanged. No SOL needed: when the wallet can sign without sending (Phantom, Solflare and most current wallets), the network fee is paid by the same x402 facilitator agents use (Coinbase's). The wallet signs only the USDC transfer; the facilitator adds its signature as fee payer and sends it. It can't change the amount or the receiver. If that service isn't answering, the usual payment is used and the wallet pays the fee (less than a cent). The QR code / payment link still needs a little SOL.
3. Backd watches the public chain for that reference and records the payment against the email. Payments below the app's minimum give no access.
4. The paying browser receives an **unlock token** (signed, tied to the app, valid 30 days) and fires a `backd:unlocked` event.
5. The page sends the token to the developer's server, which asks `POST /v1/access` with the secret key. Backd re-checks live and answers `active: true` or `false`.
6. Access lasts 30 days and nothing renews by itself. On the thank-you screen the supporter can tick **Email me when it's time to renew**: Backd sends one email the day before access ends, with a link to pay again from their own wallet and a link to stop. Nothing to set up. After renewing from that link, the app may ask them to confirm their email once with a 6-digit code.

Supporter access is per app. Two apps never share supporters, even with the same wallet.

## Widget options

Attributes on `<backd-support>`:

| Attribute | What it does |
|---|---|
| `app-id` | Required. The public app id from registering. |
| `app-name` | Name shown in the popup. Default: the registered name. |
| `theme` | `light`, `dark` or `auto` (default, follows the visitor's system). |
| `presets` | Preset amounts in USDC, comma separated. Default `5,10,20`. Presets under the app's minimum are hidden. |
| `glow-color` | One colour or up to five, comma separated. Default: rainbow. |
| `card-glow` | `static` (default), `rotate`, `pulse`, `breathe`, `colorShift`, `flowHorizontal` or `none`. |
| `position` | `bottom-right` (default) or `bottom-left`. |
| `email` | Fills in the email box, for example with the signed-in user's email. The visitor can change it. |
| `amount` | Starts on this amount in USDC. The visitor can change it. |
| `api` | Backd API address. Default: where the script was loaded from. |

CSS variables `--backd-accent` and `--backd-accent-text` set the colour of the buttons inside the popup.

JavaScript: `el.open()` opens the Support popup, `el.openUnlock()` opens Supporter access, `el.unlockToken` is the visitor's token or `null`. The `backd:unlocked` event carries `{email, unlockToken}`.

**Content-Security-Policy.** If your app sends one, add `https://your-backd.example.com` to `script-src`, `connect-src`, `img-src` and `frame-src`, and allow `'unsafe-inline'` in `style-src` (styles only).

## API reference

All calls are `POST` with a JSON body. Base URL `https://your-backd.example.com`. Developer calls send `Authorization: Bearer sk_...`.

| Call | Who calls it | Body | Returns |
|---|---|---|---|
| `/v1/register` | developer or their agent | `{name, wallet, minAmount?}` | `{appId, apiKey, minAmount}`. Key shown once. 10 per hour per caller. |
| `/v1/access` | developer's server, with key | `{unlockToken}` | `{email, active, activeUntil, emailVerified}` |
| `/v1/app-check` | developer, with key | `{appId?}` | name, wallet, minimum, supporter count, USDC account ready |
| `/v1/app-settings` | developer, with key | `{minAmount}` | sets the minimum payment for access (0.01 to 10000 USDC) |
| `/v1/rotate-key` | developer, with key | `{}` | `{apiKey}`: a new secret key if the old one leaked. The old key stops working at once. |
| `/v1/supporter-status` | developer, with key | `{email}` | `{email, active, activeUntil}` for the developer's own checks |
| `/v1/app-info` | widget | `{appId}` | `{name, supporters, minAmount}` |
| `/v1/pay-link` | widget | `{appId, email, amount?}` | Solana Pay link, QR code, private claim secret |
| `/v1/pay-status` | widget | `{appId, reference, claim}` | `{status}`, plus `{unlockToken, email}` once paid |
| `/support/<appId>` | a supporter's browser (`GET`) | `?amount=5` (optional) | The app's support page. See [When the assistant has no wallet](#when-the-assistant-has-no-wallet). |
| `/api/x402/support` | a supporter's AI agent (`GET` or `POST`) | `{app, email, amount}` | `402` with the price, then `{supporter: true}` once paid. See [Agents can pay](#agents-can-pay-x402). |

Errors come back as `{error, message}`. `401 bad_api_key`: the key is missing or wrong. `401 bad_token` (from `/v1/access`): the unlock token is fake or expired, so treat the visitor as not a supporter. `429`: too many requests, try again later.

`emailVerified` is false when the token came straight from paying in that browser. It shows who paid, not that this person owns the inbox, so don't use it as a login.

API keys are stored only as hashes. A lost key can't be shown again.

## Common questions

### How do I take USDC payments in my web app?

Register the app with your public Solana wallet address, paste Backd's Support button into your page, and add one server route that asks Backd whether a visitor is a supporter. Supporters then pay any amount they choose in USDC, straight from their wallet to yours. The [Quick start](#quick-start) has the code, or paste one prompt into an AI coding tool: see [For AI agents](#for-ai-agents).

### How do I unlock features for people who paid?

Your server sends the visitor's unlock token to `POST /v1/access` with your secret key and gets `active: true` or `false`. Turn the feature on only when it says `active`. Wrap a locked button in `<backd-unlock>` so visitors who aren't supporters yet can open Supporter access from it.

### My app has sign-in. How do I tie Supporter access to an account?

The unlock token belongs to the browser that paid, not to your user's account. When `/v1/access` says `active` for a signed-in user, save its `email` and `activeUntil` on their account and count the account as a supporter until then. It then follows them to every device. Link each supporter email to one account only, so one payment can't unlock many.

### What happens if Backd is down?

The check doesn't answer, so treat the visitor as not a supporter and keep the rest of your app working. If you save `activeUntil` on your users' accounts, their access isn't affected. Money is never affected: it goes from wallet to wallet.

### What does Backd cost?

Nothing, forever. Backd has no fees, no plans and takes no cut of payments. Solana's own network fee is usually covered for supporters; when it isn't (the QR code, or paying a wallet that has never held USDC), it is under a cent and goes to the network, not to Backd.

### Does Backd take a commission or hold my money?

No. Payments go from the supporter's wallet straight to the developer's wallet in one Solana transaction. Backd never holds funds, never asks for a private key and takes no cut. It only reads the public chain to see the payment arrive.

### How long does Supporter access last?

30 days from the latest payment that met the app's minimum (1 USDC unless the developer changes it). Paying again starts a fresh 30 days. There is no automatic renewal: nothing is charged unless the supporter pays again.

### What do supporters need?

A Solana wallet holding USDC, such as Phantom or Solflare, and an email so the payment can be matched to them. No SOL for the network fee when paying with the wallet buttons. No account or password. Pay by Card (Apple Pay through Coinbase, for US supporters with no wallet) is in testing on Coinbase's sandbox and not yet available with real money.

### Can AI agents pay my app?

Yes. Every registered app has an x402 door, so a person's AI agent can support the app in USDC on its own, and their email gets the same 30 days of Supporter access. Developers add nothing. See [Agents can pay](#agents-can-pay-x402).

### Which languages and frameworks does it work with?

Any web app with a server that can keep a secret key and make an HTTPS request. The docs show Node (Express), Next.js and Python (Flask). The Support button is a plain web component, so it works in plain HTML, React, Vue, Svelte or anything else that renders a page.

### Does the widget need a cookie banner in my app?

Not for Backd's part. The widget sets no cookies and loads nothing from ad, analytics or font services; it talks only to Backd (and to Coinbase, only if a supporter chooses Pay by Card). Once someone pays or unlocks, it keeps their email and unlock pass in your site's local storage so their Supporter access works for 30 days, which is storage the supporter asked for, not tracking. Mention Backd in your own privacy policy. If your app adds analytics or ads of its own, those are what a banner is for. This is general guidance, not legal advice.

### When is Backd not the right fit?

When supporters must pay by card, when the app needs a network other than Solana or a currency other than USDC, when it is not a web app, or when there is no server to keep the secret key. Backd is also on the test network only for now, so it can't take real money yet.

## Limits and status

- **Test network only.** Solana devnet with test USDC. Real money isn't switched on yet.
- **Supporters need a Solana wallet holding USDC** (for example Phantom or Solflare). Pay by Card (Apple Pay through Coinbase, US only) is in testing, not yet with real money.
- **Unlock in the same browser straight after paying,** or on another device with a 6-digit email code.
- USDC on Solana only. Web apps only.

## Agents can pay (x402)

A person can tell their AI agent "support this app with 5 USDC", and the agent can do it on its own. Every Backd app has an agent door that speaks **x402**, the open "402 Payment Required" standard that agents' payment software already knows. The money goes straight from the agent's wallet to the developer's wallet, in USDC on Solana. The person's email then has Supporter access for 30 days, exactly as if they had used the Support button. Developers don't add anything: the door is on as soon as the app is registered. The same thing in plain words, with an example chat: [AI agents can support your app](/agents).

The door for an app (open it to see the app's name, minimum and how to pay):

```
https://your-backd.example.com/api/x402/support?app=<appId>
```

To support, add the person's email and the amount they named (at least the app's minimum, $1 unless the developer changed it):

```
GET https://your-backd.example.com/api/x402/support?app=<appId>&email=<email>&amount=5
```

1. Backd answers `402` with a `PAYMENT-REQUIRED` header: the amount in USDC, Solana, paid to the developer's own wallet.
2. The agent's x402 client (for example `@x402/fetch` with `@x402/svm`) signs that transfer and asks again with a `PAYMENT-SIGNATURE` header.
3. An outside facilitator (Coinbase's when its key is set, else PayAI on the test network) pays the network fee and submits the transfer to Solana. Backd checks the finished transaction on chain itself.
4. Backd answers `200` with `{supporter: true, activeUntil, transaction}`. If Solana or the payment service is slow it answers `202` ("pending"): **do not pay again**. Ask again a minute later with `&transaction=<it>` when the answer gives a transaction, otherwise with the same payment. A `503` means the payment service is down, or agent payments are paused until the 1st of next month because Backd's free monthly allowance with its payment service (or this app's share of it) is used up; either way nothing was charged. A `429` means too many payments from this wallet today (or from here this hour): try again later, nothing was charged.

Through the MCP plug-in, the paid tool `backd_support_app` does the same in chat.

### When the assistant has no wallet

Most assistants can't pay by themselves. Then the assistant gives the person a link to the app's support page, and the person approves in their own wallet:

```
https://your-backd.example.com/support/<appId>?amount=5
```

The page shows the app, the amount and the wallet that gets paid. Opening it pays nothing. The person types their email there, so never put an email in the link. Both the door above (`noWallet.approveUrl`) and `backd_support_app` hand out this link. Developers can share it too, for example in a README.

**Agents: ask your person before paying.** Confirm the app and the amount with them first. Payments are final support: there are no refunds. Backd never holds the money or any keys, and it never sees the agent's wallet key.

## For AI agents

**Fastest:** paste this prompt into your AI coding tool (Claude Code, Codex, VS Code with GitHub Copilot, Grok Build, Devin, Google Antigravity, Kiro, Cline, Zed, JetBrains, goose, or any agent that can read the web and edit your code):

```
Add Backd to this app: your-backd.example.com/setup
```

The agent first looks at your app on your own machine and tells you in a few lines how Backd fits: where the Support button goes and which features could be unlocked for supporters. Then it asks for your public wallet address, registers the app, and adds the Support button and the server check. Nothing to install, and your code never reaches Backd.

**MCP plug-in:** Backd's plug-in (an MCP server) lets AI coding tools add Backd to an app for you. It's hosted, so there's nothing to install. Connect your tool to one address:

```
https://your-backd.example.com/mcp
```

**Claude Code**

```bash
claude mcp add --transport http backd https://your-backd.example.com/mcp
```

**Claude.ai and Claude Desktop:** [Add Backd to Claude in one click](https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=Backd&connectorUrl=https%3A%2F%2Fyour-backd.example.com%2Fmcp): it opens Claude's "Add custom connector" box with Backd's address filled in; check it, choose "No sign-in" and click Add. Or by hand: Customize, Connectors, Add custom connector, paste the address and choose "No sign-in".

**Codex** (`~/.codex/config.toml`, shared by the Codex CLI, IDE extension and ChatGPT desktop app):

```toml
[mcp_servers.backd]
url = "https://your-backd.example.com/mcp"
```

**Grok Build (formerly Cursor), Devin (formerly Windsurf)** (`.cursor/mcp.json`, `~/.codeium/mcp_config.json`):

```json
{ "mcpServers": { "backd": { "url": "https://your-backd.example.com/mcp" } } }
```

**VS Code** (`.mcp.json` in the project, or `~/.copilot/mcp-config.json`):

```json
{ "mcpServers": { "backd": { "type": "http", "url": "https://your-backd.example.com/mcp" } } }
```

**Google Antigravity** (its MCP settings; remote servers use `serverUrl`):

```json
{ "mcpServers": { "backd": { "serverUrl": "https://your-backd.example.com/mcp" } } }
```

**Kiro, Cline, Zed, JetBrains, goose and other tools:** add a remote MCP server (Streamable HTTP) with the address above. No sign-in or key is needed.

**Claude API (MCP connector):** `"mcp_servers": [{ "type": "url", "url": "https://your-backd.example.com/mcp", "name": "backd" }]`

Then ask your agent something like: "Add Backd to this app. My public Solana wallet is ... Make the PDF export supporter-only."

| Tool | What it does |
|---|---|
| `backd_fit_check` | The look at your app that comes first: fit, where the button goes, what to unlock. Read only, no key. |
| `backd_register_app` | Registers the app with a public wallet address. Returns the app id and secret key (shown once). |
| `backd_get_widget_code` | The Support button snippet for HTML, Vite or Next.js. |
| `backd_get_server_code` | The `/api/backd-access` route for Node, Next.js or Python. |
| `backd_verify_setup` | Checks the app id, key and wallet, and gives checks to run on your own machine. |
| `backd_check_supporter` | "Is this email an active supporter?" Needs the key. |
| `backd_set_minimum` | Changes the smallest payment that gives access. Needs the key. |
| `backd_support_app` | For an agent acting for a supporter: pays an app through x402 (see [Agents can pay](#agents-can-pay-x402)). Ask the person first. |

No key is needed to set up a new app. The two tools that act on an existing app need its secret key as a **header** in the connection settings, never typed into the chat or put in the address: `--header "Authorization: Bearer ${BACKD_API_KEY}"` in Claude Code, `"headers": { "Authorization": "Bearer ${BACKD_API_KEY}" }` in JSON configs, `X-API-Key` in Claude.ai, `authorization_token` in the Claude API.

The plug-in never takes a private key. Only `backd_support_app` involves money, and the agent's own x402 client pays: Backd never holds funds. Requests from other websites are refused, and it allows 240 requests an hour per caller.

Agents that don't use MCP can follow [/llms.txt](/llms.txt), or read these docs as plain Markdown at [/llms-full.txt](/llms-full.txt).

- Ask the user for their **public** Solana wallet address. Never ask for a private key or seed phrase.
- Store `apiKey` in the server environment as `BACKD_API_KEY`. Never put it in browser code or commit it.
- Wording: say "Support", "Supporter access" and "name your price".
