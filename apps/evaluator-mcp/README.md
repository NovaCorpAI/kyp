# KYP evaluator over MCP

The `kyp_check_payment` tool of the specification ([7.1](../../spec/kyp-v0.md)), as an MCP server
built on the official `@modelcontextprotocol/sdk`. An agent calls the tool before a payment and
gets a signed KYP verdict back: `allow`, `hold` or `block`. The tool never moves money.

Spanish: [README.es.md](README.es.md).

## Run it

```sh
pnpm install
cd apps/evaluator-mcp
node src/main.ts keygen evaluator.seed        # prints the public key; the seed stays in the file
cp policy.example.json policy.json            # edit: your account, your limits
KYP_EVALUATOR_SEED_FILE=evaluator.seed KYP_POLICY_FILE=policy.json node src/main.ts
```

It serves MCP over Streamable HTTP at `http://127.0.0.1:4810/mcp` (`KYP_MCP_HOST`, `KYP_MCP_PORT`).
`KYP_EVALUATOR_ID` is how relying parties name the evaluator, usually its URL. Give the public key
to whoever verifies the verdicts: a store, a facilitator, the account's policy.

Run it on a machine the agent does not control. `node src/main.ts --stdio` exists to try the tool,
but under stdio the agent's host starts the process and can read the key, and a key the agent can
reach makes every verdict meaningless.

## The tool

Input: `payer`, `payee` (CAIP-10 accounts), `amount` (`{ value, asset, decimals }`, `value` an
integer string in the asset's smallest unit), `rail` (`{ protocol, network }`), and optionally
`offer` (the payee's offer exactly as received) and `context` (the task, in the agent's words).

Output: `{ decision, verdict }`, as text and as structured content. Verify the verdict with
`verifyVerdict` from `kyp-protocol`; do not trust `decision` on its own.

When the evaluator will not evaluate (a malformed request, a payer it does not serve) the result is
an error `{ code, message, hint }` and there is no verdict. Treat that as a block.

## The policy

One JSON file. The verdict's `policyHash` is the SHA-256 of its exact text.

| Field | Meaning |
|---|---|
| `payers` | Accounts this evaluator answers for |
| `rails` | Allowed `{ protocol, network }` pairs |
| `assets` | Per asset: `decimals`, `cap` (most per payment) and optional `reviewAbove` (above it, a person decides) |
| `payees` | Optional allow list of payee accounts |

Amounts are integers written as strings. A field the evaluator does not know is an error, not
something it ignores: an ignored rule would be a rule nobody enforces.

| Outcome | When |
|---|---|
| `block` | Rail, asset or payee not allowed; amount above the cap; the payment differs from the offer it came with, or the offer could not be read |
| `hold` (`route: "human"`) | Amount above `reviewAbove` and within the cap |
| `allow` | Everything else |

## What it does not do

- Level 0 only. It does not verify who the payee is (level 1) and does not judge whether the
  payment serves the task (level 2). `context` is logged by hash and nothing else.
- No per period or velocity limits: it keeps no state between calls.
- A `hold` has no way out yet: there is no tool to record the person's decision and issue the
  `allow` that supersedes it.
- It reads x402 offers only.
- It does not produce the Stellar `binding`, and it does not co-sign a smart account's
  authorization. On Stellar, the evaluator that does both is `apps/site/src/api/evaluator.ts`.
- No authentication on the HTTP endpoint. Verdicts are only issued for the payers in the policy,
  but anyone who can reach the port can ask. Put it behind your own access control.

## Tests

`pnpm test`: 21 tests. The policy alone, and the tool called through an MCP client, with each
verdict checked by `verifyVerdict`.
