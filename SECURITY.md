# Security

Backd sits next to payments, so we take reports seriously.

## Reporting a problem

Please report a security problem privately, never in public. Either way works:

- **Email support@getbackd.dev** with "Security" in the subject.
- **Or use GitHub:** this repository's **Security** tab, then **Report a vulnerability**.

Say what you found, how to reproduce it, and what an attacker could do with it. Never send real private keys, seed phrases or anyone else's personal data.

Only the maintainer sees the report. You'll get a reply as soon as possible, usually within a few days. Please give us a reasonable time to fix the problem before you talk about it publicly. We're happy to credit you when the fix ships, if you want.

## What's in scope

- The engine (`src/`, `api/`), the widget (`src/widget/`), the agent plug-in (`mcp/`) and the hosted service at https://getbackd.dev.
- Anything that could let someone get Supporter access without paying, read or change another app's supporters, learn a supporter's email, take over a developer's app or API key, or send a payment anywhere other than the developer's own wallet.

When testing the hosted service, please stay gentle: use devnet only, your own test apps, and a handful of requests. No load testing, spam or social engineering.

## What Backd never has

Backd never holds funds, private keys or seed phrases. Payments go straight from the supporter's wallet to the developer's wallet. API keys are stored only as hashes. If anything ever asks you for a seed phrase in Backd's name, it is not Backd.

## Status

Backd currently runs on the Solana **test network (devnet)** with fake money.
