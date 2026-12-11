# Contributing to Backd

Thanks for helping. Backd is small on purpose, so the quickest way to a merged change is a small, focused one.

## Before you start

- **Found a bug?** Open an issue with the bug report form.
- **Found a security problem?** Don't open an issue. Report it privately, as [SECURITY.md](SECURITY.md) explains.
- **Have an idea?** Open an issue first and say what problem it solves. Backd stays narrow: USDC only, Solana only, web apps only, and it never holds anyone's money or keys. Ideas outside that will usually be turned down, kindly.

## Set up

Needs Node.js 22. No accounts, keys or database.

```
npm ci
npm start      # http://localhost:8787
npm test       # the offline checks; the self-hosting walk-through needs the internet to reach the public devnet
```

[SELF-HOSTING.md](SELF-HOSTING.md) explains every setting. The same tests run on every push and pull request. The browser checks (the popup's look and motion) need Playwright with Chromium (`npm i --no-save playwright && npx playwright install chromium`); without it they are skipped and say so.

## What a good change looks like

- **It has a test.** Add or update one in `test/` for what you change, and `npm test` passes.
- **The money path stays direct.** Payments always go from the supporter's wallet straight to the developer's. Never add code that holds, moves or signs for anyone's money, or that asks for a private key or seed phrase.
- **It runs without outside services.** A fresh copy must start with `npm start` alone (records in PGlite, no keys). New settings go in `.env.example` with a one-line explanation; anything tied to an address follows `BACKD_PUBLIC_URL` (see `site.config.mjs`).
- **No secrets or personal data.** No keys, tokens, real emails or wallet addresses you don't want public in code, tests, logs or screenshots.
- **The words stay the same.** In anything people see, say "Support", "Supporter access" and "name your price". Never "donation" or "tip".
- **It stays quiet and simple.** Plain words, short sentences, no new dependencies unless they clearly earn their place.

## Licence of your contribution

By opening a pull request you agree that your change is shared under the same licence as the files it touches: [AGPL v3](LICENSE) for the engine, MIT for `src/widget/`, `mcp/` and `examples/`. You also let the Backd maintainer use your change in the hosted Backd service and in other versions of Backd, under other licence terms if needed.

## Code of conduct

Everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md).
