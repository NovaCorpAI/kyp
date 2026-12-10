# Testnet probe

Deploys the KYP policy and an OpenZeppelin smart account on Stellar testnet, creates a payment
rule signed by an agent key and an evaluator key, and pays through it.

```bash
stellar contract build --package kyp-policy   # from the repository root
node probe.ts setup                           # deploys, buys testnet USDC, adds one rule per asset
node probe.ts pay --local                     # agent + evaluator: settles
node probe.ts pay --local --no-evaluator      # rejected, Error(Contract, #4205)
node probe.ts pay --local --amount 100        # above the 5 USD cap: rejected, #4211
node probe.ts pay                             # hosted x402 facilitator (needs KYP_FACILITATOR_API_KEY)
node probe.ts pay --force --no-evaluator      # sends a rejected payment to the facilitator anyway
node probe.ts pay --asset usdc --own          # the KYP facilitator of apps/facilitator, in process
node probe.ts pay --asset usdc --own --strip-verdict | --foreign-verdict | --untrusted
```

`--asset usdc` works with every command; the default is XLM. `PROBE_DEBUG=1` prints the
resources and contract events of each simulation.

Observed on testnet on 2026-12-10 with policy
`CDWVVSS27JLJGDNCV3IPXEH6DFGE7QGRBNU4KSHRQNWUHIRO6HRPEEXL` and account
`CBKNBZEI5VNJAJNARNRXI7RX6GKBGSF7NWLZTXBKAGDYAHCC27PH7OSL`:

| Case | Result |
| --- | --- |
| XLM and USDC, agent + evaluator, `--local` | Settled |
| No evaluator signature | Rejected in simulation, #4205 |
| 100 XLM, and 5 USDC priced at 1.0006 USD, under a 5 USD cap | Rejected in simulation, #4211 |
| 1 XLM through the OpenZeppelin hosted facilitator | Settled, `ffd2e535cc0d686d31124487682d39bdcbf92676b3fe043722a5db1757eea740` |
| 1 USDC through the OpenZeppelin hosted facilitator | Settled, `593c8c7730f4d2e1221e55a4a84423cb093485b9092c4bea7d8084ded389d439` |
| Rejected payments sent to the hosted facilitator with `--force` | Refused at verify and at settle, `invalid_exact_stellar_payload_simulation_failed` |
| KYP facilitator (`--own`) | See `apps/facilitator/README.md` |

Two things had to be true for a facilitator to accept a payment:

1. The policy emits no event in `enforce`. A facilitator rejects any contract event other
   than the token transfer (`invalid_exact_stellar_payload_event_not_transfer`).
2. One payment had already been made under that rule. The first one cost 1,433,401 stroops
   (XLM rule) and 791,621 (USDC rule) in resource fees, above the facilitator's ceiling
   (`invalid_exact_stellar_payload_fee_exceeds_maximum`); the following ones cost about 18,700.

Testnet only. Keys are generated locally into `.state.json`, which is ignored by git.
