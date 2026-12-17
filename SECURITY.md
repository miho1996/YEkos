# Security policy

This policy covers the Quantsium contracts in `contracts/`, the web app in `web/` and the watchtower bot.

## Reporting a vulnerability

Please report vulnerabilities **privately**, not in a public issue:

- GitHub: use *Security → Report a vulnerability* on this repository (private advisory).

Include the affected contract or file, a description, and a proof of concept if you have one.
We aim to acknowledge reports within 72 hours.

Please don't test against vaults you don't own, and don't publish details until a fix is
available or 90 days have passed, whichever comes first.

## Bug bounty

Valid reports of issues that could lead to loss or freezing of funds are eligible for a reward.
The amount depends on severity and impact and is decided case by case.

## Scope

In scope: `contracts/`, `lib/`, `web/js/` (key generation, signing, key file encryption),
`scripts/cli.js`, `watchtower/`.

Out of scope: the Robinhood Chain network itself, wallets, third-party RPC providers and explorers,
and attacks that need the owner's key file *and* password.

## What has been checked

See [docs/SECURITY-REVIEW.md](docs/SECURITY-REVIEW.md): tests, fuzzing, static analysis and the
known limitations. That review is internal. It is not an independent audit.
