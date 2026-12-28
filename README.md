<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/media/logo-white.svg">
    <img src=".github/media/logo-black.svg" alt="Backd" height="44">
  </picture>
</p>

<p align="center">
  <b>Name-your-price Supporter access for web apps, paid in USDC on Solana.</b><br>
  Open source. Run your own copy. The money goes straight to the developer.
</p>

<p align="center">
  <a href="#run-your-own-in-three-steps">Run your own</a> ·
  <a href="SELF-HOSTING.md">Self-hosting guide</a> ·
  <a href="docs/reference.md">API reference</a> ·
  <a href="SECURITY.md">Security</a>
</p>

<p align="center">
  <a href="https://github.com/getbackd-dev/getbackd/actions/workflows/test.yml"><img src="https://github.com/getbackd-dev/getbackd/actions/workflows/test.yml/badge.svg" alt="Tests"></a>
</p>

<p align="center">
  <img src=".github/media/support-popup.png" alt="A made-up app called Acme with the Backd Support popup open: preset amounts of 5, 10 and 20 USDC, an email field and a Support with $10 button" width="100%">
</p>

Backd lets the people who use your web app support it with an amount they choose, and unlocks extras for them for 30 days. It is built to be set up by AI coding agents: you tell your agent "Add Backd to this app" and it does the work. AI agents can also pay apps directly, over [x402](https://www.x402.org/).

- **Backd never holds the money.** Each payment goes in one Solana transaction from the supporter's wallet straight to the developer's wallet. Backd never holds or receives anyone's money, never has anyone's keys, and its servers can't sign a payment; it reads the public chain to see a payment arrive.
- **No commission.** Backd takes nothing from payments.
- **One question for your server.** Backd matches each payment to an email and answers *"is this person an active supporter?"* (paid in the last 30 days).

> [!NOTE]
> **Test network only.** Backd runs on Solana **devnet** with test USDC (fake money) by default. The switch to real money exists in the code but has not had a real-money review. Don't point it at mainnet yet.

## Run your own in three steps

Needs Node.js 22. No accounts, keys or database to try it.

```
git clone https://github.com/getbackd-dev/getbackd backd && cd backd
npm ci
npm start                       # http://localhost:8787
```

1. **Register an app.** In another terminal (any devnet wallet you own; only its public address):

   ```
   curl -s -X POST http://localhost:8787/v1/register -H "Content-Type: application/json" \
     -d '{"name": "My App", "wallet": "<your public wallet address>"}'
   ```

   You get an app id (public, goes in the widget) and an API key (secret, for your app's server, shown once).
2. **Add it to an app.** Tell your coding agent `Add Backd to this app: localhost:8787/setup`, or paste the widget yourself (below).
3. **Put it online** when you're ready: [SELF-HOSTING.md](SELF-HOSTING.md) covers Vercel (free plan) or any Node server, with Postgres to keep records.

Until then records live in memory and vanish when you stop the server.

## Hosted or your own

| | Hosted Backd | Your own copy (this repo) |
|---|---|---|
| Where | [getbackd.dev](https://getbackd.dev), run by the Backd project | Your own server or Vercel account |
| Set up | Tell your coding agent: `Add Backd to this app: getbackd.dev/setup` | Follow [SELF-HOSTING.md](SELF-HOSTING.md), then tell your agent `Add Backd to this app: <your address>/setup` |
| You depend on | The Backd project keeping it running | Nobody, including us |

Either way the money goes straight to the developer's wallet. This repository is the code only: it holds no settings, keys or data from the hosted service.

## How unlocking works

1. The supporter names their price and pays from their wallet. No account is needed to pay.
2. The browser that paid gets Supporter access straight away: only it holds the payment link's private claim secret.
3. On another device, the supporter types their email, gets a 6-digit code, and types it in. Their browser gets an **unlock token** (signed, tied to that app, valid 30 days).
4. The app's server sends that token and its **secret API key** to `POST /v1/access` and gets `{ active: true | false }`, checked live on every call.

## Add the widget to a web app

```html
<script type="module" src="https://<your backd address>/widget/backd-widget.mjs"></script>
<backd-support app-id="app_..."></backd-support>

<!-- optional: on a supporter-only feature -->
<backd-unlock>Unlock Pro themes</backd-unlock>
```

- Options on `<backd-support>`: `theme` (light, dark, auto), `presets` ("5,10,20"), `glow-color` (one colour or up to 5), `card-glow` (static, rotate, pulse, breathe, colorShift, flowHorizontal, none), `app-name`, `position` (bottom-right, bottom-left), `api`.
- After paying, or after an email code, the page gets a `backd:unlocked` event with `{email, unlockToken}` (also on `el.unlockToken`). Send the token to your own server, which asks `POST /v1/access` with your secret key. Supporter access is per app: two apps never share supporters.

## What's in here

| Part | Where | What it does |
|---|---|---|
| Engine | `src/`, `api/` | Payment links, matching each payment to an email (Solana Pay reference), the "active supporter?" check, email codes, x402 payments from AI agents |
| Support widget | `src/widget/` | Drop-in web component: a floating **Support** button, a popup to name your price and pay from any Solana wallet, and an unlock button for supporter-only features |
| Developer dashboard | `src/dashboard/`, served at `/dashboard` | Developers sign in with their wallet and see their apps and supporters |
| Supporter pages | `src/portal/`, served at `/me` and `/support/<app id>` | Supporters sign in with an emailed code to see the apps they back and remove their data. The support page is a link anyone (or any AI assistant) can share, and the person approves the payment in their own wallet |
| Renewal reminders | `src/renewal.mjs` | Only if a supporter ticks the box: one email the day before their 30 days end. Nothing is ever charged by itself |
| Agent plug-in (MCP) | served at `/mcp`, local version in `mcp/` | Lets AI coding tools (Claude Code, Cursor, VS Code, Windsurf) add Backd to an app. See [mcp/README.md](mcp/README.md) |
| Agent guides | `docs/` | The setup guide served at `/setup` and the full reference at `/llms-full.txt`, with your server's address filled in |
| Sample app | `examples/` | A tiny app before and after adding Backd |
| Settings | `site.config.mjs`, [`.env.example`](.env.example) | Everything follows `BACKD_PUBLIC_URL`; every setting is listed and explained in `.env.example` |

<details>
<summary><b>API</b></summary>

| Call | Who calls it | Body | Returns |
|---|---|---|---|
| `POST /v1/pay-link` | supporter's browser | `{appId, email, amount?}` | Solana Pay link (amount filled in), QR code, private claim secret |
| `POST /v1/pay-status` | supporter's browser | `{appId, reference, claim}` | `{status}`, plus `{unlockToken, email}` once paid |
| `POST /v1/app-info` | supporter's browser | `{appId}` | `{name, supporters, minAmount}` for the badge and the minimum |
| `POST /v1/unlock/start` | supporter's browser | `{appId, email}` | `{sent: true}` and emails a code |
| `POST /v1/unlock/verify` | supporter's browser | `{appId, email, code}` | `{unlockToken}` |
| `POST /v1/access` | app's server, header `Authorization: Bearer sk_...` | `{unlockToken}` | `{email, active, activeUntil, emailVerified}`. `emailVerified` is false when the token came straight from paying in that browser: it shows who paid, not that this person owns the inbox, so don't use it as a login |
| `POST /v1/register` | developer or their agent (10 per hour per caller) | `{name, wallet, minAmount?}` (public address; minimum in USDC, default 1) | `{appId, apiKey, minAmount}` (key shown once) |
| `POST /v1/app-check` | developer, `Bearer sk_...` | `{appId?}` | app name, wallet, minimum, supporter count, whether the wallet can receive USDC |
| `POST /v1/app-settings` | developer, `Bearer sk_...` | `{minAmount}` | sets the smallest payment that gives Supporter access (0.01 to 10000 USDC, default 1) |
| `POST /v1/rotate-key` | developer, `Bearer sk_...` | `{}` | `{apiKey}`: replaces a leaked key at once; app id, wallet and supporters stay |
| `POST /v1/supporter-status` | developer, `Bearer sk_...` | `{email}` | `{email, active, activeUntil}` |
| `GET /api/x402/support?app=<appId>` | an AI agent | | x402: answers `402` with payment terms, then settles the agent's signed payment straight to the developer's wallet |

API keys are stored only as hashes. Full reference, with server code for Node, Next.js and Python: [docs/reference.md](docs/reference.md).

</details>

<details>
<summary><b>Limits</b></summary>

- Per caller: 20 payment links, 15 email codes, 30 wrong codes and 10 app sign-ups an hour.
- Per inbox, across all apps: 8 codes an hour and 20 a day. Codes expire after 10 minutes, work once, and die after 5 wrong tries.
- App names can't contain links, email addresses or `< > { }` (they appear in code emails).

</details>

<details>
<summary><b>Privacy</b></summary>

- A daily sweep deletes payment links after 2 days, notes on rejected payments after 30 days, and payment and supporter records 12 months after the access they gave has ended.
- `npm run privacy -- export someone@example.com` prints everything held about one email; `npm run privacy -- forget someone@example.com` deletes it.
- The widget links to `/privacy` on your Backd address under each email box. If you run a copy for other people, publish your own privacy policy there (see [SELF-HOSTING.md](SELF-HOSTING.md)).

</details>

<details>
<summary><b>Tests</b></summary>

`npm test` runs the offline checks, including a walk-through of the self-hosting guide (`test/self-host.mjs`, which needs the internet to reach the public devnet). They run on every push. The browser checks (the popup's look and motion) need Playwright with Chromium (`npm i --no-save playwright && npx playwright install chromium`); without it they are skipped and say so. The `test:step1` to `test:step5` and `*-devnet` checks make real devnet payments from test wallets: `node tools/setup-wallets.mjs` creates them in `keys/` (git-ignored); fund them from a devnet faucet. The first `npm test` also installs the plug-in's own packages in `mcp/`.

</details>

## Questions and changes

This repository is for reading and running Backd. It doesn't take issues or pull requests from outside the project. You're free to fork it and change your own copy under the licence below. Questions and bug reports go to **support@getbackd.dev**. More in [CONTRIBUTING.md](CONTRIBUTING.md).

## Security

Found a security problem? Please report it privately. See [SECURITY.md](SECURITY.md).

## Licence

- **Engine and everything not listed below:** [GNU AGPL v3](LICENSE). You can run, change and share it. If you run a changed copy as a service for others, you must share your changes too.
- **Widget (`src/widget/`), agent plug-in (`mcp/`) and sample app (`examples/`):** [MIT](mcp/LICENSE), so you can drop them into any app, open or closed. Pieces from others (wallet-standard code, the Swirl loader, Apple's Apple Pay mark, the OFAC address list) and what applies to each are listed in [`src/widget/THIRD-PARTY-NOTICES.md`](src/widget/THIRD-PARTY-NOTICES.md). Coinbase's browser SDK for Pay by Card isn't included: npm fetches it when you install.
- The Backd name and logo identify this project; please don't use them as the name of your own service.
