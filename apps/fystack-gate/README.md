# fystack-gate

A payment gate in front of a [Fystack](https://fystack.io) wallet on Stellar. The gate holds the Fystack credential; the agent does not. The gate asks the wallet to pay only what a valid KYP verdict allows.

[Versión en español](./README.es.md)

Status: built, with 15 unit tests, and run against Fystack's sandbox on Stellar testnet on 2026-12-17 (see [Run on testnet](#run-on-testnet)). Sandbox and testnet only.

## Why

In [`examples/fystack-pay`](../../examples/fystack-pay) the agent holds the Fystack credential and checks the verdict itself. An agent that skips the check can still pay. The stronger fix is the wallet asking KYP before it signs ([`apps/fystack-approver`](../fystack-approver)), but Fystack's cosigner does not sign Stellar payments with its approval callback on yet.

The gate is what works today: the check moves to a process the agent does not run, and the credential moves with it.

```
agent ── payment ──▶ evaluator          holds the policy and the verdict key
agent ◀── verdict ── evaluator
agent ── verdict ──▶ gate ──▶ Fystack   holds the Fystack credential
```

## What it checks

The agent sends only the verdict. Payee and amount are read from the verdict's signed body, so the agent cannot ask for a payment other than the one the evaluator allowed.

| Check | Refused with |
|---|---|
| The body is a well formed verdict | `KYP_MALFORMED` |
| Hash and signature match, by an evaluator the owner listed | `KYP_HASH_MISMATCH`, `KYP_UNTRUSTED_EVALUATOR`, ... |
| Not expired, and about this wallet and this network | the verifier's code |
| The decision is `allow` | `KYP_BLOCKED`, `KYP_HOLD_PENDING`, `KYP_HOLD_ESCROW_UNSUPPORTED` |
| The asset is one the gate is configured to pay | `ASSET_NOT_CONFIGURED` |
| The payee is an account on the wallet's network | `PAYEE_UNSUPPORTED` |
| The verdict id has not paid before | the verifier's code |

One verdict, one payment: the verdict hash is the Fystack idempotency key, and a repeated verdict gets the same withdrawal back.

## API

```
POST /pay                 { "verdict": <the verdict> }  ->  { "verdict": "<hash>", "withdrawal": { "id", "status", "autoApproved", "txHash"? } }
GET  /withdrawals/{id}    ->  the withdrawal as Fystack reports it now
```

Refusals are `{ code, message, hint }`. Status 422 when the verdict does not authorize the payment, 403 when a Fystack policy denies it, 429 with `Retry-After` when Fystack rate limits, 502 for other Fystack failures.

## Run

```sh
export FYSTACK_API_KEY_SANDBOX=...          # the API key identifier
export FYSTACK_PRIVATE_KEY_FILE=/path/to/ed25519-private.pem
export KYP_GATE_WALLET_ID=...               # Fystack's id of the wallet
export KYP_GATE_WALLET_ADDRESS=G...
export KYP_GATE_ASSETS='{"stellar:testnet/slip44:148":{"fystackId":"<Fystack asset id>","decimals":7}}'
export KYP_TRUSTED_EVALUATORS=<base64 public key>[,<another>]
pnpm --filter @kyp/fystack-gate start       # 127.0.0.1:8090
```

Optional: `KYP_GATE_NETWORK` (`stellar:testnet` by default, or `stellar:pubnet`), `KYP_GATE_RAIL`, `KYP_GATE_HOST`, `KYP_GATE_PORT`.

## Run on testnet

`pnpm --filter kyp-fystack-pay-demo demo:gate` starts an evaluator, the gate and an agent that holds no credential. On 2026-12-17, against Fystack's sandbox:

| The agent sent | The gate |
|---|---|
| `allow` verdict, 1 XLM to the store | asked Fystack: withdrawal `341b221d-370b-4d4e-8e18-c13d32e74eb0`; a person approved it and it settled as transaction `d594cff811834a9e50722cc2434c1dd02751f6ecbd4b7ac0c11424e25f812c47` |
| `hold` verdict, 30 XLM | refused, `KYP_HOLD_PENDING` |
| `block` verdict, payee outside the policy | refused, `KYP_BLOCKED` |
| `allow` verdict edited to pay another address | refused, `KYP_HASH_MISMATCH` |
| no verdict | refused, `KYP_MALFORMED` |

## Limits

- **The control is at the credential, not at the signature.** The gate is the only path for an agent that lacks the Fystack credential. Another API key on the same workspace, or a person in Fystack's dashboard, does not go through the gate. The cosigner callback would close that; it does not support Stellar today.
- **Whoever can call the gate with a valid verdict triggers that payment.** The verdict is the authorization. The gate listens on 127.0.0.1 and has no caller authentication of its own.
- **Memory only.** Which verdicts already paid is forgotten on restart. Fystack's idempotency key still stops the same verdict from paying twice.
- **A person still approves** each withdrawal in the sandbox workspace, unless a Fystack policy lifts that.
- **XLM only is tested.** Other assets need an entry in `KYP_GATE_ASSETS`; USDC through Fystack is not tested.
- **No escrow.** A `hold` with an escrow route is refused.
