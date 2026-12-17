# Internal security review

This is the project's own review. **It is not an independent audit.**

## Tests

`npx hardhat test` runs the suites below.

| Suite | What it checks |
|---|---|
| `WOTS.test.js` | JS ↔ Solidity digit encoding; valid signatures; rejection of tampered signatures, wrong leaf, wrong seed/root; chains can't be advanced to forge (checksum) |
| `YEkosVault.test.js` | time-lock; native and ERC-20 payouts; one-time key reuse; replay across vaults; guardian and signed cancel; reserved rotation key; rotation; settings changes; input validation; failed payout retry |
| `Recovery.test.js` | guardian recovery after 30 days; only the guardian can start it; the owner can cancel it; the guardian can't veto its own replacement; stale signatures fail after a recovery |
| `Fuzz.test.js` | random messages and leaves verify on- and off-chain; random single-bit mutations of signature, path or message are always rejected; a key is never accepted twice (`FUZZ_RUNS` raises the run count) |
| `Watchtower.test.js` | the guardian bot vetoes rule-breaking actions, leaves the rest, is idempotent, and only logs in dry-run mode |

The web app has an end-to-end browser test against a local chain: key generation, password
encryption, vault deployment, deposit, transfers (ETH and a 6-decimal token), execute, signed
cancel, guardian veto, time-lock change, rotation, recovery, wrong password, old key files.

The browser signing code (`web/js/wots.js`) and the key file encryption (`web/js/keyfile.js`)
are checked byte-for-byte against the Node libraries (`lib/wots.js`, `lib/keyfile.js`).

## Static analysis

Slither 0.11 on `YEkosVault.sol` (solc 0.8.24, cancun). Findings and assessment:

| Finding | Assessment |
|---|---|
| `uninitialized-local` (`ends`, `csum` in WOTS) | Intended: Solidity zero-initialises them. |
| `missing-zero-check` (guardian in constructor) | Intended: `address(0)` means "no guardian". |
| `reentrancy-events` in `execute` | `done` is set before the external call (checks-effects-interactions). A re-entrant call can't execute the same action twice; only the event order differs. |
| `timestamp` | Intended: the time-lock is measured in hours or days, so validator timestamp drift is irrelevant. |
| `assembly` in `chainToEnd` | Reviewed: it writes 70 bytes of scratch at the free-memory pointer without allocating, and nothing allocates inside the loop. |
| `low-level-calls` in `_send` | Intended: handles tokens that return no value; checks success, the return value and that the token has code. |
| `unindexed-event-address` | Cosmetic. |

## Design limits (by design, documented for users)

- A one-time key that signs two different messages is weakened. The app and CLI mark a key as
  used before signing; the contract refuses a key that was already used on-chain.
- A thief with the key file **and** its password can queue actions. The time-lock, the
  guardian veto and the watchtower exist to stop that. Anyone with the key file can also cancel
  a recovery.
- A hostile guardian can cancel withdrawals until it is replaced. It can't block its own
  replacement, and it can't move funds.
- Actions queued before a rotation or recovery stay valid. Cancel unwanted ones.
- The key file password is protected by scrypt (N = 2^17, r = 8, p = 1) and AES-256-GCM. A
  weak password can still be guessed offline by someone who has the file.
- Robinhood Chain itself (sequencer, bridge, wallets) uses classical cryptography.

## Before handling real value

1. An independent audit of `contracts/`.
2. A public bug bounty with a stated maximum.
3. A first deployment with small amounts on Robinhood Chain, as in [LAUNCH-CHECKLIST.md](LAUNCH-CHECKLIST.md) (`node scripts/preflight.js` simulates it read-only first).
