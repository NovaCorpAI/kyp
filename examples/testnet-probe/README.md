# Testnet probe

Deploys the KYP policy and an OpenZeppelin smart account on Stellar testnet, creates a payment
rule signed by an agent key and an evaluator key, and pays through it.

```bash
stellar contract build --package kyp-policy   # from the repository root
node probe.ts setup
node probe.ts pay --local                  # agent + evaluator: settles
node probe.ts pay --local --no-evaluator   # rejected, Error(Contract, #4205)
node probe.ts pay --local --amount 100     # above the 5 USD cap: rejected, #4211
node probe.ts pay                          # through the x402 facilitator (needs KYP_FACILITATOR_API_KEY)
```

Observed on testnet on 2026-12-10 with policy
`CDWVVSS27JLJGDNCV3IPXEH6DFGE7QGRBNU4KSHRQNWUHIRO6HRPEEXL` and account
`CBKNBZEI5VNJAJNARNRXI7RX6GKBGSF7NWLZTXBKAGDYAHCC27PH7OSL`:

- The three `--local` cases behave as listed. The two rejections were observed in enforcing
  simulation, not as submitted transactions.
- `node probe.ts pay` was verified and settled by the OpenZeppelin hosted facilitator, which
  paid the fee: transaction
  `ffd2e535cc0d686d31124487682d39bdcbf92676b3fe043722a5db1757eea740`, ledger 6181820.
- The two rejected cases never reach the facilitator: the probe stops when its own simulation
  fails. What the facilitator answers to such a payload has not been tested.

Two things had to be true for the facilitator to accept the payment:

1. The policy emits no event in `enforce`. The facilitator rejects any contract event other
   than the token transfer (`invalid_exact_stellar_payload_event_not_transfer`).
2. The account had already made one payment. The first payment after deployment cost
   1,433,401 stroops in resource fees, above the facilitator's ceiling
   (`invalid_exact_stellar_payload_fee_exceeds_maximum`); the next one cost 18,515.

`PROBE_DEBUG=1` prints the resources and contract events of each simulation.

Testnet only. Keys are generated locally into `.state.json`, which is ignored by git.
