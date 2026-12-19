# AGENTS.md

Instructions for a person or an agent that has just cloned this repository.

## Run the demo

```bash
pnpm install
pnpm demo
```

Needs Node 22.18 or newer, pnpm and a network connection. No environment variables, no keys, no
accounts and no Rust toolchain. It deploys on Stellar testnet with throwaway keys funded by
friendbot, makes eight payments and refusals, checks each one and exits 0 when all eight did what
they should. Expect about a minute and a half. If friendbot or testnet is slow, run it again: it
continues from `examples/testnet-probe/.state.demo.json`.

## Run the checks

```bash
pnpm typecheck
pnpm test                  # 218 tests, no network
pnpm conformance           # the vectors against the reference verifier; --cmd "<command>" for another one
pnpm conformance:python    # the same vectors against implementations/python (Python 3 + cryptography)
cargo test -p kyp-policy   # needs Rust; on Windows: cargo +stable-x86_64-pc-windows-msvc
```

## Where things are

| Path | What |
| ---- | ---- |
| `spec/kyp-v0.md`, `spec/schema/`, `vectors/` | The verdict format, its JSON Schema and its conformance vectors |
| `implementations/python/` | A second verifier, written from the specification alone. Keep it independent: settle a disagreement in the spec first, then in each implementation |
| `SECURITY.md` | Threat model, the contract's self-review and its known limits |
| `packages/kyp` | Issuer and verifier (WebCrypto only) |
| `contracts/kyp-policy` | Policy for OpenZeppelin smart accounts: evaluator co-signature and a USD cap priced by Reflector |
| `apps/facilitator` | x402 facilitator that settles only payments carrying a valid verdict |
| `apps/evaluator-mcp` | Evaluator as an MCP server, tool `kyp_check_payment`; co-signs smart account transfers; holds the owner resolves with `approve` and `reject`, or from a page on 127.0.0.1 |
| `examples/agent-mcp` | An agent's wallet, two stores and that evaluator: `pnpm demo:agent` |
| `apps/fystack-gate`, `apps/fystack-approver` | KYP in front of a Fystack custody wallet |
| `apps/site` | Public site, owner console with a passkey, live test bench |
| `examples/` | Testnet probe, multi-process store demo, passkey owner, Fystack agent |

## Rules for changes

- Amounts are integers in the asset's smallest unit. Never floats.
- Cryptography only through WebCrypto, `node:crypto` and the official Stellar and x402 SDKs.
- Errors carry `{ code, message, hint }`.
- No secrets in the repository. Local state files (`.state*.json`, `.secrets/`, `*.pem`) are ignored.
- Mainnet only with `KYP_NETWORK=mainnet KYP_ALLOW_MAINNET=yes`, the owner's own funds and a cap.
  The contract is not audited.
