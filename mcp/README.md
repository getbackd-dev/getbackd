# Backd plug-in for AI coding agents (MCP)

> In this copy, `your-backd.example.com` stands for your own Backd address (see SELF-HOSTING.md).

Lets your AI coding tool add **name-your-price Supporter access** to your web app: a floating Support button, payments in USDC on Solana that go straight to your wallet, and a yes/no check for "is this person an active supporter?" (paid in the last 30 days).

You only ever give it your **public** wallet address. Backd never asks for, holds or moves your keys or your money.

**Status:** Solana devnet (test money) only.

## Connect (hosted, nothing to install)

Backd's plug-in runs on Backd's server. Your AI tool connects to one address:

```
https://your-backd.example.com/mcp
```

**Claude Code**
```
claude mcp add --transport http backd https://your-backd.example.com/mcp
```

**Claude.ai / Claude Desktop:** Settings > Connectors > Add custom connector, paste the address, choose "No sign in".

**Cursor** (`.cursor/mcp.json`), **VS Code** (`.vscode/mcp.json`, use `"servers"` and `"type": "http"`), **Windsurf**:
```json
{ "mcpServers": { "backd": { "url": "https://your-backd.example.com/mcp" } } }
```

**Claude API (MCP connector):** `"mcp_servers": [{ "type": "url", "url": "https://your-backd.example.com/mcp", "name": "backd" }]`.

That's enough to set up a new app. Two tools act on an **existing** app (`backd_check_supporter`, `backd_set_minimum`). They need the app's secret key, sent as a **header** in the connection settings, never typed into the chat or put in the address:

```
claude mcp add --transport http backd https://your-backd.example.com/mcp --header "Authorization: Bearer ${BACKD_API_KEY}"
```

In Claude.ai use the connector's "Request headers" with `X-API-Key: sk_...`. In JSON configs add `"headers": { "Authorization": "Bearer ${BACKD_API_KEY}" }`. In the Claude API use `"authorization_token": "sk_..."`.

### How it is kept safe
- **No money, no private keys.** No tool can move funds. Backd only ever takes a public wallet address.
- **Your key picks your app.** A key only reaches its own app's data. A wrong key gets `401`. Keys are accepted only in headers (never in the web address, never as a tool argument), are never logged, and are never sent anywhere else.
- **Origin check.** Requests from web pages on other sites are refused (`403`), and `/mcp` sends no CORS headers.
- **Nothing fetched for you.** The hosted plug-in never opens an address an AI gives it. `backd_verify_setup` returns small checks to run on your own machine instead.
- **Limits.** 240 requests an hour per caller, 64 KB per request, plus the existing sign-up limits.
- **Standards.** MCP Streamable HTTP, stateless, protocol 2026-07-28 with 2025 clients still served, built on the official MCP SDK. Sign-in by browser (OAuth) is planned for when developer accounts exist.

## Run it locally instead (optional)

The same tools can run as a local program (Node 18+) from a copy of this repo:

```
cd backd/mcp && npm install
claude mcp add backd -- node /path/to/backd/mcp/index.mjs
```

Other tools use `{"command": "node", "args": ["/path/to/backd/mcp/index.mjs"], "env": {"BACKD_API_KEY": "sk_..."}}`.
Settings (optional): `BACKD_API_URL` (default `https://your-backd.example.com`), `BACKD_API_KEY`. The local version can also open your local page in `backd_verify_setup`, and takes `api_key` as an argument.

## Use it

Ask your agent something like:

> Add Backd to this app. My Solana wallet is `<your public address>`. Make the PDF export supporter-only.

The agent then uses these tools, in this order:

| Tool | What it does |
|---|---|
| `backd_register_app` | Registers your app with your public wallet address. Returns a public app id and a secret API key (shown once; it goes in your server's `.env` as `BACKD_API_KEY`). Refuses a token account or a program address by mistake. |
| `backd_get_widget_code` | The Support button snippet for plain HTML / Vite (React, Vue, Svelte) or Next.js, with your app id and options (preset amounts, theme, glow colour, position). |
| `backd_get_server_code` | A `POST /api/backd-access` route for Node/Express, Next.js or Python that asks Backd whether the visitor is an active supporter. Use it to protect supporter-only features on the server. |
| `backd_verify_setup` | Checks the app id, the API key, your wallet, and (given your local URL) that the page has the widget, no leaked secret key, and a working access route. Returns a checklist with fixes. |
| `backd_check_supporter` | "Is this email an active supporter?" For your own checks and testing. |
| `backd_set_minimum` | Change the smallest payment that gives Supporter access (default $1). |

## How it fits together

1. The Support button opens a popup: the supporter names a price and pays from their own wallet (Solana Pay). USDC goes straight to your wallet.
2. Their browser gets an **unlock token**. On another device they get it back with a one-time email code.
3. Your page sends that token to your own server (`/api/backd-access`), which asks Backd with your secret key and gets `active: true` or `false`.

## Tested

`npm run test:step7` (44 checks on the hosted plug-in with real MCP clients of both protocol generations: keys, app isolation, Origin check, limits, no fetching).


`npm run test:step4` (30 checks: the tools through a real MCP client against the live devnet API). A real Claude Code agent used this plug-in to add Backd to `examples/sample-app-before`, producing `examples/sample-app-after`, which then took a real devnet payment in a browser and unlocked its supporter-only feature (13/13).
