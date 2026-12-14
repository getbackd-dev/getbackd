# Contributing to Backd

Backd is open source so anyone can read the code, check that it never holds anyone's money, and run their own copy. This repository is maintained by the Backd project alone: it doesn't take issues or pull requests from outside the project.

## Questions and bug reports

Email **support@getbackd.dev**. Say what you did, what you expected and what happened. Never send API keys (`sk_...`), private keys, seed phrases or anyone else's email address.

**Found a security problem?** Report it privately, as [SECURITY.md](SECURITY.md) explains.

## Changing your own copy

Fork it and change it freely under the [licence](README.md#licence). If you run a changed copy as a service for others, the AGPL asks you to share your changes too.

Needs Node.js 22. No accounts, keys or database.

```
npm ci
npm start      # http://localhost:8787
npm test       # the offline checks; the self-hosting walk-through needs the internet to reach the public devnet
```

[SELF-HOSTING.md](SELF-HOSTING.md) explains every setting. The browser checks (the popup's look and motion) need Playwright with Chromium (`npm i --no-save playwright && npx playwright install chromium`); without it they are skipped and say so.

What keeps a copy safe and true to Backd:

- **The money path stays direct.** Payments always go from the supporter's wallet straight to the developer's. Never add code that holds, moves or signs for anyone's money, or that asks for a private key or seed phrase.
- **It runs without outside services.** A fresh copy must start with `npm start` alone (records in PGlite, no keys). New settings go in `.env.example` with a one-line explanation; anything tied to an address follows `BACKD_PUBLIC_URL` (see `site.config.mjs`).
- **No secrets or personal data.** No keys, tokens, real emails or wallet addresses in code, tests, logs or screenshots.
- **Tests cover changes.** Add or update one in `test/` for what you change, and keep `npm test` passing.
- **The words stay the same.** In anything people see, say "Support", "Supporter access" and "name your price". Never "donation" or "tip".

## Code of conduct

Everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md).
