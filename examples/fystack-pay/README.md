# fystack-pay

An agent that pays from a [Fystack](https://fystack.io) wallet on Stellar, and asks KYP before every payment.

[Versión en español](./README.es.md)

## What it shows

Three payments from one Fystack MPC wallet on Stellar testnet:

| Payment | KYP verdict | Reaches Fystack |
|---|---|---|
| 1 XLM to the store | `allow` | Yes, a withdrawal is created |
| 30 XLM to the store (above the 20 XLM review line) | `hold` | No |
| 1 XLM to an address outside the policy | `block` | No |

Two processes, two sets of keys:

- `evaluator.ts` holds the policy and the key that signs verdicts. It has no Fystack credential.
- `agent.ts` holds the Fystack credential. It cannot sign a verdict, and it only calls Fystack after `verifyVerdict` returns `allow` for the exact payment it is about to make.

The verdict hash is sent as the Fystack idempotency key, so one verdict can produce one withdrawal at most.

## The same, with the credential out of the agent

`gate-demo.ts` runs three processes: the evaluator, [`apps/fystack-gate`](../../apps/fystack-gate) holding the Fystack credential, and an agent that holds nothing. The agent can only hand a verdict to the gate. It also tries an edited verdict and no verdict; both are refused.

```sh
pnpm --filter kyp-fystack-pay-demo demo:gate
```

## Run it

You need a Fystack sandbox workspace with Stellar Testnet enabled, an API key of the "client key pair" kind (Ed25519), and a funded wallet.

```sh
export FYSTACK_API_KEY_SANDBOX=...        # the API key identifier
export FYSTACK_PRIVATE_KEY_FILE=/path/to/ed25519-private.pem
pnpm install
pnpm --filter kyp-fystack-pay-demo demo
```

Wallet id, wallet address and store address are constants at the top of `demo.ts`; `policy.json` must name the same payer and payee.

## Verified on testnet (2026-12-16)

Two payments of 1 XLM went from the Fystack wallet to the store and settled on Stellar testnet:

- `6783630616b3a3fabee1396d709d8eb2545d44e8158dff87bb7e461271343b7a` (the one created by this demo)
- `0fb82b7be030eb638c4e637a3904525b7362b8a246ecb36bed58bdea2ca9b8dd`

## Limits

- **The wallet does not know KYP.** The check lives in the agent. Anyone holding the Fystack credential can call Fystack directly and skip it. `gate-demo.ts` closes it for the agent by moving the credential to `apps/fystack-gate`. Closing it at the wallet needs a co-signed wallet whose cosigner asks KYP; see `apps/fystack-approver`.
- **A person approved each payment.** The sandbox workspace requires one human approval per withdrawal. A Fystack policy can lift that for a given API key; this example does not set one up.
- **XLM only.** USDC through Fystack is not tested here.
- **`hold` with an escrow route is not supported**: the agent returns `KYP_HOLD_ESCROW_UNSUPPORTED`.
- Sandbox and testnet only. No tests in this folder.
