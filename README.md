# KYP: Know Your Payment

An open protocol for checking an AI agent's payment **before** it happens.

KYA (Know Your Agent) tells you who the agent is. KYP tells you whether this payment should
happen: to whom, for what, under which policy and at what price.

[Leer en español](README.es.md)

**Live demo (testnet):** <https://kyp.agentposhq.com>. Create an account with a passkey, give an
agent permission to spend up to 5 USD, watch it pay, get blocked, and revoke it.

## The idea in one minute

An agent that can pay can also be tricked into paying. KYP puts one independent check between the
agent and the money:

1. Before paying, the agent asks an **evaluator** it does not control.
2. The evaluator signs a **verdict** for that exact payment: `allow`, `hold` or `block`.
3. The payment only settles if the verdict travels with it. On Stellar the network itself refuses a
   transfer the evaluator did not sign, and refuses any amount above the owner's cap.

The owner keeps the keys. The agent holds a narrow permission the owner can remove at any time.

## Run on Stellar mainnet

> **In plain words.** This is the proof that it works with real money, not only in a lab. Each row is one attempt to pay: the ones marked "settled" went through, the ones marked "refused" were stopped by the network itself. The links open a public explorer where anyone can check it. A second run, from an account created with a passkey, is described under Status.

On 2026-12-14 the whole sequence ran on mainnet with the owner's own funds (6 USDC, all of it back
in the owner's wallet at the end). **The policy contract is not audited.**

| Step | Result | On chain |
| ---- | ------ | -------- |
| Policy contract | deployed | [`CDV4TB…QB2F`](https://stellar.expert/explorer/public/contract/CDV4TBUAMTG62VGGDPWLDH23YNHU5RSIEMTM46XWQMO2WGOOEOLQQB2F) |
| Smart account, rule with a 5 USD cap | deployed | [`CCWQOV…47TD`](https://stellar.expert/explorer/public/contract/CCWQOVMC64DN742I3UQQWBWUSA4MTWSAAIU2PCVWP2ECOI6JLYO647TD) |
| 6 USDC, above the cap, with an `allow` verdict | refused by the contract (`#4211`) | nothing sent |
| 1 USDC with a verdict | settled | [`75261be7…65d1e8`](https://stellar.expert/explorer/public/tx/75261be74d10a80eee3ecf641eb69675776e05012bd58d2f2f817a60d565d1e8) |
| 1 USDC through the KYP x402 facilitator | settled | [`985349bf…9e0a80`](https://stellar.expert/explorer/public/tx/985349bf758baf7371f78cebfe9baa651db8f1f2cf87640551d3dc663c9e0a80) |
| The same payment sent again | refused (`KYP_REPLAYED`) | nothing sent |
| 1 USDC without the evaluator's signature | refused by the contract (`#4205`) | nothing sent |
| Remaining 4 USDC | returned to the owner | [`d3bec727…f6bdc2`](https://stellar.expert/explorer/public/tx/d3bec72731b7a703ed402dd936077ffea9ecd8f0c8680a3d74f1f46bd6f6bdc2) |

The commands, costs and addresses are in [`examples/testnet-probe`](examples/testnet-probe/README.md).

## What it is

> **In plain words.** KYP is three things that fit together: a signed note that says whether a payment may happen, a way to send that note along with the payment, and a lock on the owner's account that will not open without it.

1. **A verdict format.** An independent evaluator signs `allow`, `hold` or `block` for one exact
   payment: payer, payee, amount, asset and expiry. Anyone can verify it offline with the
   evaluator's public key.
2. **A transport.** The verdict travels with the payment as an x402 extension. An agent asks for
   one through an MCP tool, `kyp_check_payment`.
3. **On-chain enforcement.** On Stellar, a policy contract on the owner's smart account requires
   the evaluator's signature on the transfer and caps its value in USD. Without both, the network
   rejects the payment.

KYP does not say how an evaluator decides. A rules engine and a system that also verifies the
merchant and reviews intent emit the same format at different conformance levels.

## Built on the Stellar ecosystem

> **In plain words.** KYP does not reinvent what already exists. This table lists the existing Stellar tools it stands on and what each one does for it.

| Piece | Used for | State |
| ----- | -------- | ----- |
| OpenZeppelin smart accounts (`stellar-accounts` 0.8.0) | The owner's account and its per-agent rules | Mainnet and testnet |
| Reflector oracle | Pricing the payment in USD for the cap | Mainnet and testnet |
| x402 on Stellar | Carrying the verdict with the payment | Mainnet and testnet |
| Passkeys (`smart-account-kit`) | The owner creates, delegates and revokes with a passkey | Testnet, on the live demo; mainnet, from the local console |
| Trustless Work escrow | A `hold` verdict sends the funds to an escrow a human releases or refunds | Testnet: by script, and in the hosted demo |

## Status

> **In plain words.** What is finished, what is tested and what is still missing, without rounding up. If you only read one line: it works and has moved real money, but nobody outside the team has audited it yet.

Working draft with a reference implementation. **Nothing here is audited.** The specification is
at v0 and will change.

| Piece | State |
| ----- | ----- |
| Specification v0 (`spec/kyp-v0.md`) | Draft |
| Conformance vectors (`vectors/`) | 35 cases, passed by two implementations |
| TypeScript verifier and issuer (`packages/kyp`) | 51 tests, including every vector |
| Soroban policy contract (`contracts/kyp-policy`) | 23 unit tests; deployed on testnet and mainnet |
| KYP facilitator (`apps/facilitator`) | x402 service (`/verify`, `/settle`, `/supported`); 37 tests; settled on testnet and mainnet |
| Evaluator over MCP (`apps/evaluator-mcp`) | The `kyp_check_payment` tool over a level 0 policy file; binds and co-signs smart account transfers; records held payments for the owner to approve or reject; 42 tests; settled on testnet from a real agent (`examples/agent-mcp`) |
| Owner console and hosted demo (`apps/site`) | Live on testnet |

Not done yet:

- No audit and no verified build tying the deployed contract to this source.
- The MCP evaluator is level 0 and has no per period limits. The owner resolves a `hold` from the
  evaluator's command line; there is no page or notification for it yet. One agent host has been
  connected to it, Claude Code, on testnet (2026-12-18); no other host was tried.
- Held payments in the hosted demo: hold, release and refund ran on the live service on testnet
  (2026-12-14). From a passkey-created account, one held payment was approved and released
  and another was rejected and refunded (2026-12-15).
- Passkeys ran on mainnet once, from the local owner console (2026-12-20), with the owner's own
  funds and a 5 USD cap: account `CCTI7IKCYPQ6SXG56VU4DAUBJUO42NVMTMQFEMU2BPO3KD3IODI2UX4T` created
  with a passkey and funded with 5 USDC, one rule delegated to the agent, 1 USDC paid under an
  `allow` verdict, the agent alone refused (`#4205`), the rule revoked, the same payment refused
  after the revoke (`#3000`) and the remaining 4 USDC taken back by the passkey. Network fees for
  the whole run: 0.5377744 XLM, paid by the operator. Hashes in `docs/BUILDING-BLOCKS.md`. The
  hosted demo stays on testnet, and the account has a single passkey and no recovery signer.

## What was built when

Every commit is dated in the history (`git log --date=iso`). Times below are UTC-3.

**Before 2026-12-14 13:00** (2026-12-01 to 2026-12-13, 15 commits): the v0 draft of the
specification, the TypeScript verifier and the conformance vectors, the Soroban policy contract,
the testnet probe, the x402 facilitator gate and its HTTP service, escrow holds through Trustless
Work, the AgentPOS store demo, and the owner console with a passkey and the hosted demo on testnet.

**From 2026-12-14 13:00** (`git log --since="2026-12-14T13:00:00-03:00"`):

| Date | What | Where |
|---|---|---|
| 12-14 | The mainnet run with 6 USDC, recorded with its transactions | `examples/testnet-probe/README.md` |
| 12-14 | Rate limit on the hosted demo; held payments in it, approved or rejected by the owner | `apps/site/src/api` |
| 12-14 | The evaluator as an MCP server, tool `kyp_check_payment` | `apps/evaluator-mcp` |
| 12-15 | Held payments approved and rejected from a passkey-created account; guide for connecting a wallet or a store | `docs/` |
| 12-16 to 12-18 | Fystack: an agent that asks KYP before paying, the cosigner approver and the payment gate, run in Fystack's sandbox on testnet | `apps/fystack-approver`, `apps/fystack-gate`, `examples/fystack-pay` |
| 12-18 | The page of connected pieces with live checks against the network | `apps/site` |
| 12-18 | One-command demo from a fresh clone, and CI | `examples/testnet-probe/demo.ts`, `.github/workflows/ci.yml` |
| 12-18 | The MCP evaluator co-signs the payment it allowed; an agent's wallet, an attacker's store and Claude Code as the agent | `apps/evaluator-mcp/src/stellar.ts`, `examples/agent-mcp` |
| 12-18 | The owner approves or rejects a held payment and the agent gets the verdict that supersedes it | `apps/evaluator-mcp/src/reviews.ts` |
| 12-18 | A local page for those decisions and a webhook when a payment is held | `apps/evaluator-mcp/src/owner.ts` |
| 12-18 | JSON Schema of the verdict, a conformance command for other implementations and a threat table in the specification | `spec/schema`, `packages/kyp/scripts/conformance.ts`, `spec/kyp-v0.md` section 9.1 |
| 12-19 | A second verifier, in Python, written from the specification alone. It passed 32 of 33 vectors on its first run; the differences it exposed were settled in the specification and six vectors were added | `implementations/python`, `spec/kyp-v0.md`, `vectors/` |
| 12-18 | Self-review of the policy contract, with its known limits pinned by tests | `SECURITY.md`, `contracts/kyp-policy/src/test.rs` |

## How to run

> **In plain words.** For developers. Two commands start a full demonstration on Stellar's test network, with play money. If you do not write code, the live site shows the same thing with buttons.

One command, from a fresh clone. It needs Node 22.18 or newer, pnpm and a network connection.
No keys, no accounts, no Rust toolchain.

```bash
pnpm install
pnpm demo
```

`pnpm demo` creates throwaway keys, funds them from friendbot and, on Stellar testnet:

1. deploys the KYP policy and an OpenZeppelin smart account, and adds one capped rule per asset;
2. pays 1 XLM with the evaluator's co-signature: settles;
3. pays without the evaluator: the account refuses (`#4205`);
4. pays 100 XLM with a valid verdict, above the owner's 5 USD cap: the policy refuses (`#4211`);
5. pays 1 USDC: settles;
6. pays 1 USDC as an x402 payment through the KYP facilitator: settles, and the same payload
   presented again is refused (`KYP_REPLAYED`);
7. the same payment with the verdict removed: refused (`KYP_VERDICT_MISSING`);
8. the same payment with a verdict from an evaluator the store does not trust: refused
   (`KYP_UNTRUSTED_EVALUATOR`).

It checks each result, prints an explorer link for every settled payment and ends with
`8 of 8 steps did what KYP says they do`. It takes about a minute and a half. State is kept in
`examples/testnet-probe/.state.demo.json`, ignored by git; delete it to deploy again from zero.
The policy code it deploys is the build already installed on testnet (hash `1bb675ac…65fd`, the
same one on mainnet); with a local build (`stellar contract build --package kyp-policy`) it
uploads yours instead.

A second command puts an agent in front of it:

```bash
pnpm demo:agent            # scripted, no model and no keys
pnpm demo:agent --claude   # plus a real agent: Claude Code, headless
```

An agent's wallet reaches the owner's evaluator over MCP and shops at an x402 store where one
listing tries to redirect AI agents to an attacker's store. Nine scenes: allowed, blocked, held,
approved by the owner, rejected by the owner, fooled, lying to the evaluator, and skipping it at
each store. In the last two the attacker's
store and facilitator ask for nothing, and the smart account still refuses. See
[`examples/agent-mcp`](examples/agent-mcp/README.md).

Without running anything: [kyp.agentposhq.com](https://kyp.agentposhq.com) has a button per
connected piece that questions the public network and prints the answer, and an owner console
at [/owner](https://kyp.agentposhq.com/owner) where a passkey creates the account.

The rest of the checks:

```bash
pnpm test                  # verifier against the conformance vectors, facilitator, MCP evaluator, Fystack gate and approver
pnpm conformance           # the vectors against the reference verifier; --cmd "<command>" for another implementation
pnpm conformance:python    # the same vectors against the Python verifier (needs Python 3 and the cryptography package)
cargo test -p kyp-policy   # on Windows use the MSVC toolchain: cargo +stable-x86_64-pc-windows-msvc
```

Held payments through a Trustless Work escrow, the hosted OpenZeppelin facilitator and the
Fystack wallet need an API key each: see
[`examples/testnet-probe`](examples/testnet-probe/README.md) and
[`examples/fystack-pay`](examples/fystack-pay/README.md). For a store, a facilitator, an
evaluator and an agent running as separate processes, see
[`examples/agent-store`](examples/agent-store/README.md).

## Read the spec

Threat model, what was reviewed and the known limits: [`SECURITY.md`](SECURITY.md).

[`spec/kyp-v0.md`](spec/kyp-v0.md)

## Layout

| Path | Content |
| ---- | ------- |
| `spec/` | The specification |
| `vectors/` | Test vectors every implementation must pass |
| `packages/kyp` | TypeScript verifier, issuer and x402 extension helpers (`kyp-protocol`) |
| `contracts/kyp-policy` | Soroban policy contract for OpenZeppelin smart accounts |
| `apps/facilitator` | x402 facilitator that refuses a payment without a valid verdict |
| `apps/evaluator-mcp` | Evaluator as an MCP server: the `kyp_check_payment` tool |
| `apps/fystack-approver` | Approval callback server for a Fystack cosigner on Stellar; linked to a real cosigner on 2026-12-17, which does not yet sign Stellar payments with the callback on |
| `apps/site` | The public site, the owner console and the hosted demo |
| `apps/fystack-gate` | Payment gate in front of a Fystack wallet: holds the Fystack credential and pays only what a valid verdict allows; run on Stellar testnet on 2026-12-17 |
| `examples/` | Deployment walk-through, passkey owner, multi-process demo, agent paying from a Fystack wallet |
| `docs/BUILDING-BLOCKS.md` | The pieces that can be reused on their own |
| `docs/CONNECT.md` | How to connect a wallet or a store; Fystack and AgentPOS; a Fystack wallet pays on testnet through an agent that asks KYP, the wallet-level and store connections are not done |

## How KYP sustains itself

> **In plain words.** The protocol is free and open, and it stays that way. The business is the
> service around it: someone has to run the evaluator that signs the verdicts, and that is what
> gets paid for.

Nothing in this section exists yet as a product. It is the plan, written down so that anyone
adopting KYP knows where it is going.

**Free and open, always:** the specification, the verdict format, the verifiers, the conformance
vectors and the policy contract. Nobody adopts a security standard they cannot read and verify,
and there is no token and no fee inside the protocol.

**Paid, around the protocol:**

| Source | What is paid for | Who pays |
| ------ | ---------------- | -------- |
| Hosted evaluator | The service that issues verdicts, priced per verdict in volume tiers, with a free tier | Wallets, stores, companies running agents |
| Advanced policies | Risk rules, merchant lists, fraud signals, limits per period | Companies and fintechs |
| Owner dashboard | Approving held payments, alerts, history, reports for audits | Finance and compliance teams |
| Certification | A "KYP compatible" mark for third-party wallets and evaluators, checked with the conformance vectors | Vendors |
| Integration | Installing KYP in a customer's platform | Banks, processors, large merchants |

Three rules keep the business from damaging the protocol:

1. **A verdict costs the same whether it says allow, hold or block.** An evaluator paid only for
   approved payments has a reason to approve. Ours does not.
2. **No cut taken from the payment.** Pricing follows the volume a customer evaluates, billed
   separately. The money of a payment never passes through us: no custody, no intermediation.
3. **Other evaluators are welcome.** A verdict is worth what its signer's reputation is worth.
   Competing evaluators make KYP a standard, and relying parties choose whom they trust.

## Principles

- No custody. Evaluator keys sign statements and never hold funds.
- The evaluator runs in a process the agent does not run.
- Integer amounts in minor units. No floating point.
- No token and no fee in the protocol.
- Evaluator agnostic. Relying parties choose whom they trust.

## License

Code: Apache-2.0 (see `LICENSE`). Specification text under `spec/`: CC BY 4.0.

Started by NovaCorpAI SpA. Contributions and competing implementations are welcome.
