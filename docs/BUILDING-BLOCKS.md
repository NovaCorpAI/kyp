# Reusable building blocks

Pieces of this repository that stand on their own and can be lifted into another project.
Each entry says where it lives, what it needs, how to check it, and what has actually been run.
Nothing here is audited.

| # | Block | Where | Depends on | Checked how |
| - | ----- | ----- | ---------- | ----------- |
| 1 | Signed verdict format, issuer and verifier | `packages/kyp`, `spec/kyp-v0.md`, `vectors/` | WebCrypto only | `pnpm --filter kyp-protocol test` (conformance vectors) |
| 2 | Policy contract for OpenZeppelin smart accounts: co-signer required, USD cap priced by Reflector | `contracts/kyp-policy` | `stellar-accounts` 0.8.0, Reflector | `cargo test -p kyp-policy`; deployed on testnet and on mainnet (2026-12-14) |
| 3 | x402 facilitator gate: refuses a payment that carries no valid verdict | `apps/facilitator/src/gate.ts` | `@x402/stellar`, block 1 | `pnpm --filter @kyp/facilitator test`; settles on testnet |
| 4 | Escrow holds: a held payment goes to a Trustless Work escrow, checked on chain | `apps/facilitator/src/holds.ts`, `examples/testnet-probe/trustlesswork.ts` | Trustless Work API v1 | unit tests; approve and reject run on testnet |
| 5 | Inspecting signer: reads a transaction a third-party API built before signing it | `examples/testnet-probe/escrow-signer.ts` | `@stellar/stellar-sdk` | used by every escrow run on testnet |
| 6 | WebAuthn bridge: a Node process runs passkey prompts in a browser tab on localhost | `examples/owner-passkey/webauthn-bridge.ts` | `@simplewebauthn/browser` | typechecked; real passkey run pending |
| 7 | Passkey-owned smart account that delegates one narrow rule to an agent and can revoke it | `examples/owner-passkey/owner.ts` | `smart-account-kit` 0.11.0, block 6 | typechecked; real passkey run pending |
| 7b | The same owner console with no server: the page runs the passkey prompt and talks to testnet itself, so it can be hosted as static files | `apps/site/src/owner/owner.ts` (bundled to `apps/site/owner.js`), `examples/owner-passkey/adopt.ts` | `smart-account-kit` 0.11.0, `esbuild` | create, delegate and revoke run with a real passkey (phone, cross-device) on the public site (2026-12-13); after the revoke the agent's transfer is refused by the network. The page keeps the kit's account record in IndexedDB and rebuilds it from the creation transaction when missing |
| 7c | Hosted demo service: agent, evaluator, store and escrow door as four functions, each with its own secret, so a web page can show an agent paying under a KYP verdict, and a held payment its owner approves or rejects | `apps/site/src/api/*.ts` (bundled to `apps/site/api/*.js`), `apps/site/demo-env.mjs` | `smart-account-kit` 0.11.0, `kyp-protocol`, `esbuild` | run locally against testnet: allow paid on chain, block above the cap, payment without a verdict rejected. Run on the host (2026-12-13): the same three outcomes with the probe account; on a passkey-created account, block above the cap and refusal after revoke; a paid purchase from a passkey-created account not yet observed. Held payments (2026-12-14): hold, release and refund run locally against testnet with the probe account, plus the refusals (no reviewer, a reviewer that did not deploy the account, close before release, refund before dispute, tampered verdict); run on the host the same day (hold, release with the superseding allow, dispute and refund, and the refusal of a reviewer that did not deploy the account); from a passkey-created account, one hold approved and released on 2026-12-15 (escrow `CDZQ24XYS2DGXO46TMAROHQ7ROWDJZYDVAY2KWLAGSBRJKSOKFUUKXW4`) and one rejected and refunded 2.991 of 3 USDC (escrow `CBSN2KP6GTS4VZODAVHM6ZKGKL2HZPGE6URG6DP5MKEWIO7WVWZMQYIY`) |
| 7d | Evaluator over MCP: the `kyp_check_payment` tool, a declarative level 0 policy file (payers, rails, assets with cap and review threshold, payee allow list) and the `offer.match` check for x402 offers | `apps/evaluator-mcp` | `@modelcontextprotocol/sdk` 1.32, `zod`, `kyp-protocol` | `pnpm --filter @kyp/evaluator-mcp test` (21 tests, tool called through an MCP client); run as a process over Streamable HTTP and stdio. Not connected to an agent framework yet |
| 8 | Deployment walk-through and read-only mainnet preflight | `examples/testnet-probe/probe.ts`, `preflight-mainnet.ts` | funded testnet account | `node probe.ts setup` on testnet; preflight reads mainnet without sending anything. The full sequence ran on mainnet on 2026-12-14 (two payments settled, three refusals, funds swept back); hashes in the probe README |
| 9 | Multi-process demo harness: store, facilitator, evaluator and agent as separate processes | `examples/agent-store/launch.ts`, `demo.ts` | AgentPOS from npm, blocks 1 to 5 | `node demo.ts` and `node demo.ts --reject` on testnet |

## Reusing a block

1. **Verdict (1).** Import `kyp-protocol`. `verifyVerdict` needs only the evaluator's public key; run
   the vectors in `vectors/` against any new implementation, in any language.
2. **Policy contract (2).** Install it on a context rule of an OpenZeppelin smart account with
   `{evaluator, cap_usd, oracle, oracle_asset, asset_decimals, max_price_age}`. It cannot emit events
   when it approves a payment if the hosted OpenZeppelin facilitator will settle it.
3. **Facilitator gate (3) and holds (4).** `createKypFacilitator` wraps the official x402 scheme; the
   gate is a pure function you can call from another facilitator. Holds are off unless
   `KYP_ACCEPT_ESCROW_HOLDS` is set.
4. **Inspecting signer (5).** `inspectingSigner(keypairs, passphrase, expectContract)` returns a
   `sign(xdr)` that refuses anything other than the contract call you expect.
5. **WebAuthn bridge (6).** `createWebAuthnBridge()` gives `{ webAuthn, handle }`. Pass `webAuthn` to
   `SmartAccountKit` and call `handle(req, res)` from your HTTP server; serve a page that polls
   `/webauthn/next` (see `page.html`). The relying party is `localhost`, so it works without a domain.
6. **Passkey owner (7).** `node owner.ts`, open `http://localhost:4024`. Create, delegate, revoke: one
   passkey prompt each. `KYP_OWNER=passkey node demo.ts` in `examples/agent-store` then pays from it.
   Or use the hosted console at `https://kyp.agentposhq.com/owner` (block 7b) and then
   `node adopt.ts <account> <rule id>` in `examples/owner-passkey`. A passkey belongs to the site it was
   created on, so an account made on one of the two consoles cannot be managed from the other.

## Steps that repeat in every deployment

1. Check verifier and WASM hashes on the target network (read only) before deploying anything.
2. Deploy the policy, then the account, then add the agent's rule signed by the owner.
3. Make one payment yourself per rule before using a hosted facilitator: the first one costs more
   than its fee cap.
4. Keep secrets in an ignored state file and scan every diff for keys before committing.
5. Mainnet only with the owner's explicit go-ahead, their own funds, and a cap.
