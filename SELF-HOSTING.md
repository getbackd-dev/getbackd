# Run your own Backd

Backd is open source, so you don't need anyone's permission to use it, ours included. Run your own copy and your supporters pay **your** wallet, checked by **your** server. That includes AI agents paying over x402.

> **Test network by default.** Backd runs on Solana devnet with test USDC unless you set `BACKD_NETWORK=mainnet`. Real money keeps its own records (its own database and Redis keys), `/health` says plainly which money it is and what is missing, and the agent door stays shut until you choose a facilitator. If you switch to real money, you do so at your own risk.

> **You are the operator.** If other people use your copy, you're responsible for it, including its terms, its privacy policy and whatever rules apply where you are. The hosted Backd's terms cover only the hosted Backd.

You never give Backd a private key. Each app only needs the developer's **public** wallet address.

## What you need

- Node.js 22
- To try it: nothing else. Records live in PGlite, a Postgres that runs inside Node.
- To put it online: a Postgres database ([Neon](https://neon.tech) has a free plan) and, on serverless hosts such as Vercel, Redis through [Upstash](https://upstash.com) (free plan).
- Optional: a free [Helius](https://helius.dev) key for a steadier Solana connection, and a [Resend](https://resend.com) key to email unlock codes.

Every setting is listed with a one-line explanation in [`.env.example`](.env.example). The table at the end of this page says more.

## 1. Try it on your computer

```
git clone https://github.com/getbackd-dev/getbackd backd && cd backd
npm ci
cp .env.example .env
```

In `.env`, set `BACKD_PGLITE_DIR=.data` so records survive a restart (the folder is git-ignored). Then:

```
npm start                                   # http://localhost:8787
curl -s http://localhost:8787/health        # {"ok":true,"network":"solana-devnet",...}
```

Register an app (only a **public** devnet wallet address; it must be a normal wallet, not a program account):

```
curl -s -X POST http://localhost:8787/v1/register -H "Content-Type: application/json" \
  -d '{"name": "My App", "wallet": "<your public wallet address>"}'
```

You get an `appId` (public, goes in the widget) and an `apiKey` (secret, for your app's server, shown once). With the server stopped, `npm run register -- "My App" <wallet>` does the same from the command line.

Now look around:

- `http://localhost:8787/setup`: the guide a coding agent follows to add Backd to an app, with your address filled in.
- `http://localhost:8787/dashboard`: the developer dashboard (sign in with a Solana wallet set to devnet).
- `examples/sample-app-after/`: a small app with the Support button and a supporter-only feature. To run it: `cd examples/sample-app-after && npm install && cp .env.example .env`, put your API key in `.env` and your app id in `public/index.html`, then `npm start` (http://localhost:3000).

`npm run test:self-host` repeats these steps automatically and checks each one.

## 2. Put it online

Pick one. Either way, set `BACKD_PUBLIC_URL` to the HTTPS address people will reach it at, and a long random `BACKD_SECRET` (for example `openssl rand -hex 48`). Keep the secret stable: changing it voids every unlock token and signs everyone out.

### Option A: Vercel (what the hosted Backd uses)

`vercel.json` sends every request to one function (`api/index.mjs`), which runs the same code as the plain server. Files in `public/` are served as they are.

1. Put this repo in your own GitHub account and import it into a new Vercel project.
2. In the project's **Storage** tab, add **Neon** (sets `DATABASE_URL`) and **Upstash for Redis** (sets `KV_REST_API_URL` and `KV_REST_API_TOKEN`). Both have free plans.
3. In **Settings > Environment Variables**, add `BACKD_PUBLIC_URL` (your project's address, or your own domain) and `BACKD_SECRET`.
4. Deploy, then open `<your address>/health`. Tables are created on the first request.

A daily job (`/api/cron`) settles late payments and tidies old records. Vercel's free Hobby plan is for non-commercial use: fine for devnet, not for a business taking real money.

### Option B: any always-on Node server

Railway, Render, Fly.io, a small VPS: anything that runs `npm start` and keeps it running.

```
npm ci
export DATABASE_URL=postgres://...          # or BACKD_PGLITE_DIR=/var/lib/backd for a small single server
export BACKD_SECRET=<long random string>
export BACKD_PUBLIC_URL=https://your-host
npm start                                    # listens on PORT, default 8787
```

- Put HTTPS in front (your host or a proxy such as Caddy or nginx). If a proxy of your own sits in front, set `BACKD_TRUST_PROXY=1` so rate limits see each caller's real address. Not needed on Railway or Vercel.
- Redis is optional here. Without it, rate limits and dashboard sessions are kept in memory (a restart signs developers out) and there are no daily backups.
- The server checks for payments every few seconds and also sweeps on `/api/cron`; call that once a day (a cron job or your host's scheduler) to tidy old records.
- `railway.json` is included if you use Railway. Health check: `GET /health`.

## 3. Point apps and agents at your copy

- **Coding agents:** tell the agent `Add Backd to this app: <your host>/setup`. The guide it reads names your address everywhere.
- **Widget:** load it from your server. It talks to wherever it was loaded from (or set `api="https://your-host"`):
  `<script type="module" src="https://your-host/widget/backd-widget.mjs"></script>`
  `<backd-support app-id="app_..."></backd-support>`
- **App servers** call `https://your-host/v1/access` with their API key.
- **AI tools (MCP):** add `https://your-host/mcp` as an MCP server. Details in [mcp/README.md](mcp/README.md).
- **AI agents paying:** `https://your-host/api/x402/support?app=<appId>`.

## 4. Before other people use it

- **Privacy policy and terms.** The widget links to `/privacy` under each email box, and app registration points to `/terms`. Put your own `privacy.html` and `terms.html` in `public/`; both Vercel and the Node server serve them there. Until then those addresses show "not found".
- **Email codes.** Supporters getting access back on another device need email: set `RESEND_API_KEY` and a `BACKD_EMAIL_FROM` address on a domain you verified in Resend. Without it, codes go nowhere on a hosted server (same-browser unlock still works). Sign-in on the supporter page (`/me`) and renewal reminders use the same email; the daily `/api/cron` job sends the reminders. Set `BACKD_SUPPORT_EMAIL` too: anti-spam laws usually want a way to reach you in an email like that.
- **Security reports.** Turn on private vulnerability reporting in your repository's settings, and keep dependencies up to date (`npm audit`).

## Pay by Card (optional, test money only)

Supporters without a crypto wallet can pay with Apple Pay through Coinbase: Coinbase gives them their own wallet, and sells them the USDC, which lands in that wallet. That is where the card payment ends: nothing is sent on by itself. Paying the developer is a separate step, the supporter's own tap on "Send to <app>", signed by their wallet like any other Backd payment. It is **off by default** and runs on **test money only** (Coinbase's sandbox: no card is charged). It works for US supporters only (Coinbase's rule). How it works, step by step: the top of `src/card.mjs`.

1. **Build the card pages.** `npm ci` (or `npm install`) does it for you: it fetches Coinbase's browser SDK from npm and builds `src/card/frame.js` and `src/card/pay.js`. They aren't in this repository because Coinbase's npm package states no licence. Installed with `--omit=dev` or `--ignore-scripts`? Run `npm install && npm run build:card`.
2. **A Coinbase Developer Platform project** (free, at portal.cdp.coinbase.com): note its project id, make a secret API key, and add your Backd address to the project's allowed domains for embedded wallets and for Onramp.
3. **Settings:** `BACKD_CARD_CHECKOUT=on`, `BACKD_CDP_PROJECT_ID`, `CDP_API_KEY_ID`, `CDP_API_KEY_SECRET`. Optional: `BACKD_CARD_TEST_FUNDER_KEY`, a devnet test wallet's secret key that sends the test USDC Coinbase's sandbox doesn't (refused on real money).
4. **Apple Pay** needs Coinbase's Onramp approval for your project. Coinbase then gives you a domain file: paste its text into `BACKD_CARD_DOMAIN_FILE` (served at `/.well-known/apple-developer-merchantid-domain-association`). List your own addresses in `BACKD_CARD_INPOPUP_HOSTS` to run Apple Pay inside the popup; otherwise it opens in a short tab.

Once it's ready, `cardCheckout` in `/health` starts with `on`. If it still says `off`, this says what's missing:
`node --env-file-if-exists=.env -e "import('./src/card.mjs').then(m => console.log(m.cardStatus()))"`

## Settings

| Setting | What it does |
|---|---|
| `BACKD_PUBLIC_URL` | Your public address. Links, the dashboard sign-in, the plug-in and `/setup` use it. Default `http://localhost:8787`. |
| `BACKD_SECRET` | Signs unlock tokens and codes. If unset, one is made on first use and kept in Redis or the database. |
| `DATABASE_URL` (or `POSTGRES_URL`) | Postgres for all records. The payment log is add-only (the database refuses edits). |
| `BACKD_PGLITE_DIR` | Without `DATABASE_URL`: a folder for the built-in PGlite database. Unset: in memory. |
| `KV_REST_API_URL`, `KV_REST_API_TOKEN` (or `UPSTASH_REDIS_REST_*`) | Redis for rate limits, locks, dashboard sessions and daily backups. Needed on Vercel. |
| `BACKD_REDIS_PREFIX` | Key prefix if several copies share one Redis. Default `backd`. |
| `BACKD_NETWORK` | `devnet` (default, test money) or `mainnet` (real USDC). Sets the USDC address, network names and which records are used, in one place (`src/solana.mjs`). |
| `BACKD_MAINNET_DATABASE_URL` | Real money's own database. Empty: one named `<your database>_mainnet` on the same server, made on first start. |
| `BACKD_COMMITMENT` | `confirmed` (default) or `finalized`: how settled a payment must be before it counts. |
| `HELIUS_API_KEY` | Read the chain through Helius; the public endpoint stays as a fallback. Never shown anywhere. |
| `BACKD_RPC` | Any other Solana RPC address (wins over Helius). |
| `RESEND_API_KEY`, `BACKD_EMAIL_FROM` | Send unlock codes by email. |
| `BACKD_X402_FACILITATOR` | The x402 facilitator that submits agents' payments: `cdp`, `payai` or an https address. Empty: Coinbase's when `CDP_API_KEY_ID` and `CDP_API_KEY_SECRET` are set, else PayAI on devnet; on mainnet the agent door stays off until you choose. It never holds the money. |
| `CDP_API_KEY_ID`, `CDP_API_KEY_SECRET` | A free Coinbase Developer Platform secret API key, for Coinbase's facilitator (1,000 settled payments a month free; screens payments against sanctions lists). |
| `BACKD_CARD_CHECKOUT` | `on` switches on Pay by Card (test money only; see "Pay by Card"). Default off. |
| `BACKD_CDP_PROJECT_ID` | Your Coinbase Developer Platform project id, for Pay by Card. |
| `BACKD_CARD_TEST_FUNDER_KEY` | Pay by Card on test money: a devnet test wallet's secret key that sends the test USDC. |
| `BACKD_CARD_DOMAIN_FILE`, `BACKD_CARD_INPOPUP_HOSTS` | Pay by Card's Apple Pay: Coinbase's domain file, and your addresses where Apple Pay runs inside the popup. |
| `BACKD_CDP_WEBHOOK_SECRET` | Optional: the secret of a Coinbase webhook you made yourself. Empty: Backd makes its own with your key on the daily job. |
| `BACKD_MCP_ALLOWED_ORIGINS` | Extra browser origins allowed to call `/mcp`, comma separated. |
| `BACKD_TRUST_PROXY` | `1` when your own proxy sits in front, so limits use the caller's real address. |
| `BACKD_DEMO_WALLET`, `BACKD_DEMO_NAME`, `BACKD_DEMO_MIN` | A public wallet here switches on the demo app at `/demo`. |
| `PORT` | Port for the Node server. Default `8787`. |

## Looking after it

- `npm run records`: counts, security events, removals, backups, save and restore.
- `npm run privacy -- export someone@example.com` / `forget someone@example.com`: answer privacy requests.
- Old records are pruned automatically (see "Privacy" in the README).
- **AGPL:** if you run a changed copy as a service for others, share your changes under the same licence. The widget, plug-in and sample app are MIT.
