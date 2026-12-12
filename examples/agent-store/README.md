# An agent shops at a store

Three scenes on Stellar testnet: an AI agent buys from a real x402 store and KYP decides, before
any money moves, whether the payment is allowed, held for the owner, or blocked.

| Process | What it is | Keys it holds |
| --- | --- | --- |
| `store.ts` | An unmodified [AgentPOS](https://github.com/NovaCorpAI/agentpos) store (`@agentpos/site` from npm) selling three products for USDC | none that move funds |
| `apps/facilitator` | The KYP facilitator the store settles through | pays network fees |
| `evaluator.ts` | The owner's side: policy, verdicts, second signature, escrow approvals | evaluator key, escrow roles |
| `agent.ts` | The buyer | the agent key, which alone cannot pay |

The agent's money is in an OpenZeppelin smart account whose payment rule carries the KYP policy
contract: a transfer needs the agent's signature and the evaluator's, and stays under a cap in
USD read from Reflector. The evaluator runs in its own process, so nothing the agent is told
(or tricked into) can produce the second signature.

## Run it

```bash
# once: deploy the account and the policy (see ../testnet-probe)
cd ../testnet-probe && node probe.ts setup && node probe.ts hold --own && node probe.ts release
cd ../agent-store
export KYP_TRUSTLESSWORK_API_KEY=...   # Trustless Work dApp, Settings, API Keys (testnet)

node demo.ts            # allowed, held then approved, blocked
node demo.ts --reject   # the owner rejects the held payment: the money comes back
node demo.ts --manual   # the held payment waits for a click at http://127.0.0.1:4022/
node refill.ts 10       # testnet only: the demo store sends USDC back to the account
```

`node launch.ts` starts the three services and leaves them running.

## The scenes

Policy of the demo evaluator: USDC only, 5 USDC per payment at most, owner review from 2 USDC.

1. **Allowed.** Coffee beans, 1 USDC. The store answers 402, the agent asks the evaluator, signs
   the transfer, the evaluator co-signs that exact authorization and issues an `allow` verdict
   bound to it. The store's facilitator checks the verdict and settles; the store creates the order.
2. **Held.** A grinder, 3 USDC. The evaluator answers `hold`: it deploys a
   [Trustless Work](https://www.trustlesswork.com) escrow that names the store as receiver and
   co-signs a transfer to that escrow and nowhere else. The owner approves (the escrow pays the
   store and an `allow` verdict supersedes the hold) or rejects (the escrow returns the money).
3. **Blocked.** An espresso machine, 8 USDC. The evaluator issues a `block` verdict and signs
   nothing. Then a compromised agent pays alone: the smart account refuses in simulation and the
   store answers 402 `KYP_VERDICT_MISSING`. No funds move.

## Observed on testnet, 2026-12-11

Account `CBKNBZEI5VNJAJNARNRXI7RX6GKBGSF7NWLZTXBKAGDYAHCC27PH7OSL`, store wallet
`GDQ6OAYCKEAFLFKGWI45PC4Q6HPNFCZBZLIZYTELC3BHQ3WSB6RQEMJT`.

| Scene | Result |
| --- | --- |
| Allowed, 1 USDC | paid, tx `1dc4e897ce2e83287c15120a017a0224484e5c25e9946dc0361f2e4a55c80192`, order created |
| Held, 3 USDC | in escrow `CANIXUB2NZWZMNKYXZVM23ZXUVM2KHE4LWAVG5KW22TNCTA3QHBC5QYX`, tx `1637219db036500889b8f85ce74d0375d47007d0b17f8da8942662f74f9932f8`, order created |
| Owner approves | store received 2.991 USDC (Trustless Work keeps 0.3%), `allow` verdict `3ff38fdf…2897` supersedes hold `901021fa…1925` |
| Owner rejects (second run) | escrow `CBGDL7LVDZMP4TE2SXBCBZGCP7MMW2W45ETYCBR6EIMT7VOCIQUPJFOT`, 2.991 USDC back in the account |
| Blocked, 8 USDC | `block` verdict, code `ABOVE_PAYMENT_CAP`, nothing signed |
| Agent pays alone, 1 USDC | simulation rejected by the account, store answers 402 `KYP_VERDICT_MISSING`, balance unchanged |

## Limits of this demo

- The store creates its order when the escrow is funded, not when it is released: an unmodified
  store cannot tell a held payment from a paid one. If the owner rejects, the store keeps an
  order it was never paid for. A store that ships on release needs to read the hold from the
  verdict; that is not built.
- The escrow roles all belong to the payer's side (the owner approves, releases and names the
  dispute resolver). The facilitator checks only that the store is the receiver.
- The owner page has no login and listens on localhost only. Held payments live in memory: they
  are lost if the evaluator restarts, and the escrow then has to be resolved by hand.
- The evaluator's 5 USDC cap repeats the on chain cap of 5 USD; the oracle price decides on chain.
- Testnet only. Every key comes from the probe's ignored state file; in production the agent,
  the evaluator and the store are different machines owned by different parties.
