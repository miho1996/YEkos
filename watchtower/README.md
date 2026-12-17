# Quantsium watchtower

A small bot that acts as your vault's **guardian**. Every few seconds it reads the vault's
pending actions and cancels (vetoes) the ones that break your rules, before their time-lock ends.

The guardian can only cancel actions and start a recovery. It can't move funds, so the worst
a leaked watchtower key can do is cancel your withdrawals until you replace the guardian
(the guardian can't veto its own replacement).

## Rules

| Variable | Effect |
|---|---|
| `ALLOWED_RECIPIENTS` | Comma-separated addresses. A transfer to anyone else is vetoed. |
| `MAX_NATIVE` | Largest ETH amount per transfer, e.g. `0.5`. |
| `ALLOWED_TOKENS` | Comma-separated ERC-20 addresses. Transfers of other tokens are vetoed. |
| `VETO_DELAY_DECREASE` | `1` (default): veto any change that shortens the time-lock. |
| `VETO_ROTATIONS` | `1`: veto key rotations. Default `0`. |

Changes of guardian are never vetoed (the contract doesn't allow it).

## Setup

```bash
cd watchtower
npm install
export GUARDIAN_KEY=…            # the guardian wallet's private key; keep it only here
export VAULTS=0xYourVault
export ALLOWED_RECIPIENTS=0xYourExchangeDeposit,0xYourColdWallet
export MAX_NATIVE=0.5
npm start
```

Start with `DRY_RUN=1` to see what it would veto without sending anything. Set `PORT` to get
a JSON status page (useful for health checks when hosted).

1. Create a fresh wallet for the watchtower and fund it with a little ETH for gas.
2. In the vault app, set that wallet as the vault's guardian (Guardian tab).
3. Run the watchtower on an always-on machine or host (for example a Railway service with root
   directory `/watchtower`, start command `npm start`, and the variables above set as secrets).

Keep it running: an action can only be vetoed while it is still time-locked.
