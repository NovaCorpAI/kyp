# Connecting a wallet or a store to KYP

KYP has two connection points. A payer asks an evaluator for a verdict before paying. A payee, or
whatever signs or settles the payment, refuses to proceed without a valid verdict. Anything that
can do one of those two things can be connected, without changes to KYP.

Spanish: [CONNECT.es.md](CONNECT.es.md).

## The two connection points

| Side | What you call | Where it is |
| ---- | ------------- | ----------- |
| Ask for a verdict | The MCP tool `kyp_check_payment` | [`apps/evaluator-mcp`](../apps/evaluator-mcp/README.md), spec 7.1 |
| Require a verdict | `verifyVerdict` from `kyp-protocol`, or the KYP x402 facilitator | [`packages/kyp`](../packages/kyp), [`apps/facilitator`](../apps/facilitator/README.md), spec 6 and 7.2 |

### Asking

Send `payer`, `payee`, `amount` (`{ value, asset, decimals }`, an integer string in the asset's
smallest unit), `rail` (`{ protocol, network }`) and, when there is one, the payee's `offer`
exactly as received. You get `{ decision, verdict }`.

### What to do with each decision

| Decision | The payer | Whatever signs or settles |
| -------- | --------- | ------------------------- |
| `allow` | Pays before `expiresAt` and attaches the verdict | Proceeds if `verifyVerdict` passes for that exact payment |
| `hold` | Does not pay the payee. With `route: "escrow"` it may pay `hold.account` only | Refuses, or settles into `hold.account` only |
| `block` | Does not pay | Refuses |
| No verdict, an error, an expired or unverifiable verdict | Does not pay | Refuses |

Three rules that every connector must keep:

- Verify, do not trust. Check the verdict with `verifyVerdict` against the evaluator keys you
  trust and the exact payment. Never act on the `decision` field alone.
- Fail closed. A timeout or an error from the evaluator is a refusal, not a pass.
- The evaluator runs where the agent cannot reach its key. A connector that starts the evaluator
  inside the agent's own process has connected nothing.

## Fystack

Status: the callback server is built ([`apps/fystack-approver`](../apps/fystack-approver)) and
tested with simulated cosigner requests. On 2026-12-17 it was linked to a real Fystack cosigner
(v0.3.1, sandbox): the two exchanged signed pings, but with the callback on the cosigner refused
to sign a Stellar payment before asking the server, so no real payment has been decided by KYP at
the wallet. The same payment went through with the callback off. Details in the
[approver's README](../apps/fystack-approver/README.md#tried-against-a-real-cosigner). The design
below comes from Fystack's public documentation, read on 2026-12-15.

A simpler connection does work today: [`examples/fystack-pay`](../examples/fystack-pay) is an
agent that asks KYP first and calls Fystack's hosted API only on `allow`. On 2026-12-16 it paid
1 XLM from a Fystack MPC wallet on Stellar testnet (transaction
`6783630616b3a3fabee1396d709d8eb2545d44e8158dff87bb7e461271343b7a`), after a person approved the
withdrawal in Fystack. There the check lives in the agent, not in the wallet: whoever holds the
Fystack credential can skip it.

[`apps/fystack-gate`](../apps/fystack-gate) closes that for the agent: a separate process holds
the Fystack credential and asks the wallet to pay only what a valid verdict allows, reading payee
and amount from the verdict itself. On 2026-12-17 an agent with no credential paid 1 XLM through it on
Stellar testnet (transaction `d594cff811834a9e50722cc2434c1dd02751f6ecbd4b7ac0c11424e25f812c47`), and an edited verdict was refused. Other API keys and the Fystack dashboard do
not go through the gate; the cosigner design below is what would close that at the wallet.

[Fystack](https://fystack.io) is MPC wallet infrastructure. Its cosigner has an
[approval callback](https://docs.fystack.io/cosigner/approval-callback): before joining a signing
session, the cosigner POSTs a signed request to a server you run and waits for a signed `approve`
or `reject`. It fails closed. That callback is the place to require a verdict:

1. The agent asks the evaluator through `kyp_check_payment` and gets a verdict.
2. The agent presents the verdict to the callback server (`POST /kyp/verdicts`) and then requests
   the payment from the Fystack wallet.
3. The callback server receives the SIGN request, decodes the transaction from the exact bytes to
   be signed, and runs `verifyVerdict` for that payer, payee, amount and asset.
4. It answers `approve` only for a valid `allow`. Anything else is `reject`, with the KYP error
   code as the reason, which Fystack writes to its audit log.

The result: the wallet's key shares do not sign a payment the owner's evaluator did not allow.

What is not settled:

- Stellar. Fystack's hosted API lists it: on 2026-12-15 its public `GET /api/v1/networks`
  returned "Stellar Testnet" (`STELLAR_TESTNET`) in the sandbox and "Stellar"
  (`STELLAR_MAINNET`) in production, with XLM and USDC as assets. Its
  [Networks](https://docs.fystack.io/networks) documentation page does not mention Stellar yet.
  An MPC Cloud wallet in the sandbox paid XLM on Stellar testnet on 2026-12-16 (see above); a
  co-signed `hd_mpc` wallet paid XLM on 2026-12-17 with the approval callback off, and could not
  with it on. USDC is not tested. Fystack also publishes an open-source
  [`stellar-wallet`](https://github.com/fystack/stellar-wallet) on the same MPC engine; what its
  code shows is below.
- The documented transaction context of the callback has no Stellar mode. Unless the sandbox
  shows otherwise, the server would get the bytes to sign and would have to match them to the
  transaction itself.
- A `hold` has no equivalent in the callback, which only approves or rejects. A held payment would
  be rejected at the payee's address and approved only toward the escrow account.

### On Stellar: `stellar-wallet`

Status: its code was read on 2026-12-15 at commit `7e96fbf`. Nothing was run and nothing is built.

- It is a wallet you host yourself: a Go backend, a web UI and three MPC nodes (2 of 3 sign). It
  does not call Fystack's hosted API, and its code has no approval callback or other outbound hook.
- The place to require a verdict is in its backend, in `TransactionService.Create`
  (`backend/internal/service/transaction.go`), after the recipient is resolved and before the
  transaction is built and sent to the nodes. That means a patch to the backend, which its
  Apache-2.0 license allows.
- A held payment has a home there. The wallet already parks a payment as a "payment request" that
  the workspace's other members approve or reject, and sends it only after approval. A KYP `hold`
  would create that request; `block` would refuse the payment.
- The same check has to run again when an approved request is sent, because the wallet rebuilds
  the transaction at that moment.
- It only knows the Stellar testnet, sends classic payments from an ordinary account, and takes
  requests from a signed-in browser session, not from an API key. An agent would need a way in.
- The patch sits in the wallet's backend, so it protects only as long as the agent cannot reach
  that backend or the nodes' signing channel directly.

## AgentPOS

Status: designed. Not built. AgentPOS lives in its own repository and nothing there has changed.

[AgentPOS](https://github.com/NovaCorpAI/agentpos) turns a store into an endpoint agents can buy
from, paid over x402. It touches KYP on both sides.

- The store requires a verdict. It advertises `extensions.kyp` in its `PaymentRequired`
  (`required`, `minLevel`, the evaluator keys it trusts) and either points at the KYP facilitator
  for `verify` and `settle`, or runs `verifyVerdict` before it settles. The order is still created
  only after settlement.
- The buyer asks before signing. The buyer's MCP server calls `kyp_check_payment` on the owner's
  evaluator, passing the store's offer, and attaches the verdict to the payment. The evaluator
  stays a separate process, like the mandate: the buyer's server holds no evaluator key.

In AgentPOS all contact with a protocol format goes through its adapters, so both changes belong
there, behind an adapter, and not in the store or buyer code directly.

## Connecting something else

A wallet, a custody service or a payment processor can be connected if it has one of these:

- A step before signing where your own code can refuse (a callback, a policy hook, a co-signer).
- A step before settlement where your own code can refuse (a facilitator, a checkout handler).

Put `verifyVerdict` in that step and keep the three rules above.
