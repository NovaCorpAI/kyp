# KYP: Know Your Payment

An open protocol for checking an AI agent's payment **before** it happens.

KYA (Know Your Agent) tells you who the agent is. KYP tells you whether this payment should
happen: to whom, for what, under which policy and at what price.

[Leer en español](README.es.md)

## Status

Working draft with a reference implementation. **Nothing here is audited.** The specification is
at v0 and will change.

| Piece | State |
| ----- | ----- |
| Specification v0 | Draft |
| Conformance vectors (`vectors/`) | 29 cases |
| TypeScript verifier and issuer (`packages/kyp`) | Tested against the vectors |
| Soroban policy contract (`contracts/kyp-policy`) | Unit tested, not deployed |
| x402 extension helpers | Used by the KYP facilitator below |
| KYP facilitator (`apps/facilitator`) | HTTP service (`/verify`, `/settle`, `/supported`) settling on testnet; 30 tests |

## Try it

```bash
pnpm install
pnpm test              # verifier against the conformance vectors
cargo test -p kyp-policy
```

## What it is

1. **A verdict format.** An independent evaluator signs `allow`, `hold` or `block` for one exact
   payment: payer, payee, amount, asset and expiry. Anyone can verify it offline.
2. **A transport.** The verdict travels with the payment as an x402 extension, and agents request
   it through a standard MCP tool.
3. **On-chain enforcement.** On Stellar, a smart account requires the evaluator's signature on the
   transfer. Without it, the network rejects the payment.

KYP does not say how an evaluator decides. A rules engine and a system that also verifies the
merchant and reviews intent emit the same format at different conformance levels.

## Read the spec

[`spec/kyp-v0.md`](spec/kyp-v0.md)

## Planned layout

| Path         | Content                                                        |
| ------------ | -------------------------------------------------------------- |
| `spec/`      | The specification and JSON Schemas                             |
| `vectors/`   | Test vectors every implementation must pass                    |
| `contracts/` | Soroban policy contract for OpenZeppelin smart accounts        |
| `packages/`  | TypeScript verifier and x402 extension helpers                 |
| `examples/`  | End to end demos                                               |

## Principles

- No custody. Evaluator keys sign statements and never hold funds.
- Integer amounts in minor units. No floating point.
- No token and no fee in the protocol.
- Evaluator agnostic. Relying parties choose whom they trust.

## License

Code: Apache-2.0 (see `LICENSE`). Specification text under `spec/`: CC BY 4.0.

Started by NovaCorpAI SpA. Contributions and competing implementations are welcome.
