# Security

KYP is a working draft. **Nothing in this repository has been audited by a third party.** The
specification is at v0 and will change. Do not use it with funds you cannot afford to lose. The
one mainnet run (2026-12-14) used 6 USDC of the author's own funds under a 5 USD cap per payment.

Spanish: [SECURITY.es.md](SECURITY.es.md).

## Reporting a vulnerability

Use GitHub's private vulnerability reporting on this repository ("Security", then "Report a
vulnerability"). Please do not open a public issue for something exploitable. Say what you found,
how to reproduce it and what an attacker gains. You will get an answer within five working days.
There is no bounty.

## What is being protected

An AI agent holds a key that can pay from its owner's account. KYP's claim is narrow: a payment
the owner's policy does not permit does not go through, **even if the agent is fully
compromised**, as long as the agent cannot reach the evaluator's key.

| Party | Trusted for | Not trusted for |
| ----- | ----------- | --------------- |
| The owner (operator) | Everything: it is the account's root of authority | |
| The evaluator | Applying the owner's policy and keeping its key | Exceeding the cap in the account: it cannot |
| The agent | Nothing | Describing its own payment honestly, asking before paying, leaving held payments alone |
| The payee | Nothing at level 0 | Keeping its quoted price, being who it says |
| The price oracle | The price and its timestamp | |
| A facilitator | Nothing the account does not check again | |

The threats, the control that answers each one and the error code it produces are a table in the
specification: [section 9.1](spec/kyp-v0.md#91-threats-and-the-control-that-answers-each). The
same section lists what v0 does not answer.

## What was checked, and how

| Piece | Evidence | Run it |
| ----- | -------- | ------ |
| Verdict format and verifier (`packages/kyp`) | 35 verification vectors and 4 canonicalization vectors with fixed expected results, passed by the reference verifier and by a second one in Python written from the specification alone; the JSON Schema agrees with the verifier on every vector a schema can decide | `pnpm conformance`, `pnpm conformance:python`, `pnpm --filter kyp-protocol test` |
| Evaluator (`apps/evaluator-mcp`) | Unit tests for the policy, the authorization check, co-signing, held payments, the owner's page and the webhook | `pnpm --filter @kyp/evaluator-mcp test` |
| Policy contract (`contracts/kyp-policy`) | 28 unit tests against the Soroban test host, including the ones that pin the limits below | `cargo test -p kyp-policy` |
| The whole path, on a network | An agent, two stores (one hostile) and a facilitator on Stellar testnet; one run on mainnet | `pnpm demo`, `pnpm demo:agent` |

CI runs the Node tests, the type check and the contract tests on every push.

## Review of the policy contract

A self-review by the author, assisted by an AI model, on 2026-12-18, of
`contracts/kyp-policy/src/lib.rs` (324 lines) against the recurring failure classes of Soroban
contracts. It is not an audit and does not replace one. The linter and the dependency
advisory scan were run and are reported below; Scout, the static analyzer for Soroban, has not
produced a result yet and is listed under "Not done".

| Class | Finding |
| ----- | ------- |
| Authorization | `enforce`, `install`, `uninstall` and `set_cap` all start with `smart_account.require_auth()`. Configuration is keyed by `(smart account, rule id)`, so one account cannot read or change another's (`accounts_do_not_share_config`). `set_cap` is a call to this contract, so the agent's payment rule (`CallContract(<asset>)`) cannot authorize it. |
| Who must sign | The evaluator plus at least one more signer of the rule. The smart account hands the policy only signers that belong to the rule, without duplicates (`stellar-accounts` 0.8.0, `get_validated_context_by_id`), so two entries are two distinct signers. |
| What may be called | Only `transfer` with exactly three arguments of the expected types. `approve`, `transfer_from`, `burn` and anything else are rejected, as is a destination that is not a plain address. |
| Initialization | No constructor and no global state. `install` refuses a second installation for the same account and rule, a rule that is not `CallContract`, non-positive caps, a zero price age and an evaluator that is not a signer of the rule. |
| Admin and upgrades | None. There is no owner, no pause and no `update_current_contract_wasm`. A fix means a new deployment that accounts choose to install. |
| Arithmetic | `i128` with `checked_mul` and `checked_add`; release builds keep `overflow-checks`. Decimals are bounded at 18 for the asset and for the oracle, so the largest power of ten is 10^29. USD value rounds up, so rounding never lets a payment over the cap. A negative amount and a non-positive price are rejected. |
| Storage and TTL | One persistent entry per installation, extended to 30 days on every read. If it is archived after 30 days without use, payments fail until it is restored: it fails closed. |
| Cross-contract calls | Two read-only calls to the oracle (`lastprice`, `decimals`). The oracle is chosen by the owner at installation. The host forbids reentrancy, and `enforce` writes no state besides the TTL. |
| Events | `enforce` emits none on purpose: x402 facilitators reject a payment whose simulation shows any event besides the token transfer (`enforce_emits_no_events`). `install`, `set_cap` and `uninstall` emit. |
| Funds | The contract never holds funds and has no function that moves any. |

### Tools run on 2026-12-18

| Tool | Result |
| ---- | ------ |
| `cargo clippy -p kyp-policy --all-targets -- -D warnings` | Clean: no warnings. |
| `cargo audit` 0.23.0 over `Cargo.lock` | 2 vulnerabilities and 11 warnings, all in dependencies. Read below before trusting the count either way. |
| `pnpm audit --prod` | 3 moderate advisories, all for `css-what` below 8.1.0. It arrives through `@agentpos/site` and its page scanner, which only the example stores in `examples/` use. The verifier, the evaluator, the facilitator and the Fystack apps do not depend on it. |

What `cargo audit` reported, and whether it reaches the contract that is deployed
(`cargo tree -p kyp-policy -e normal --target wasm32v1-none`):

| Advisory | Crate | In the deployed contract? |
| -------- | ----- | ------------------------- |
| RUSTSEC-2026-0387, timing variability | `crypto-bigint` 0.5.5 | No. It comes with the Soroban test host, used only by `cargo test`. |
| RUSTSEC-2026-0620, arithmetic bug in the AVX-512 backend | `curve25519-dalek` 4.1.3 | No. Same: test host only. |
| RUSTSEC-2026-0543 and RUSTSEC-2024-0436, unmaintained | `chrono`, `paste` | No. Test host and build time only. |
| RUSTSEC-2026-0574 to 0582, unsound (nine) | `heapless` 0.8.0 | Yes, through `soroban-sdk` 28 and `stellar-strkey` 0.0.16, which use its `String` and `Vec`. The nine advisories are about `Deque`, `IndexMap`, `Spsc`, the Treiber stack, `SortedLinkedList` and `FindMutView`, none of which that code uses. The fix is an upstream upgrade to `heapless` 0.9.4, not available to this repository. |

So nothing reported is known to be reachable from the contract, and the two vulnerabilities
are in code that never runs on chain. That is the author's reading of the dependency tree, not
a guarantee.

### Known limits

Each one is pinned by a test so that a change in behaviour is noticed.

1. **The cap is per payment, not per period** (`the_cap_does_not_add_up_across_payments`). With a
   stolen evaluator key and a compromised agent, an account can be drained one capped payment at a
   time until the owner removes the rule. Keep the agent's account funded for what it may lose.
2. **The second signature can come from any other signer of the rule**
   (`evaluator_and_any_other_signer_of_the_rule_are_enough`). Keep the payment rule at two
   signers: the agent and the evaluator.
3. **The oracle is trusted for the timestamp as well as the price**
   (`accepts_a_price_dated_after_the_ledger_time`). A feed that reports a low price, or a price
   dated in the future, weakens the cap. A feed that stops reporting stops payments.
4. **The policy does not check that `oracle_asset` is the asset the rule transfers.** A wrong
   value at installation prices the payment with another asset's feed. The owner console
   installs the policy for USDC only, with the USDC feed.
5. **It depends on `stellar-accounts` 0.8.0**, which its authors mark experimental, pinned exactly.
6. **The owner's default rule is outside the policy.** By design: the owner's own key moves funds
   without a verdict.

## Not done

- An audit by a third party. None is scheduled or funded.
- A result from Scout, the static analyzer for Soroban contracts.
- Fuzzing or property tests of the USD valuation.
- A build of the deployed contract that anyone can reproduce and match to this source (SEP-55).
- A review of the evaluator's HTTP surface by anyone other than the author.

## Operating an evaluator

- Run it on a machine the agent cannot reach. Never over stdio in production: the agent's host
  would start the process and could read the key.
- The seed file, the reviews file and the evaluator's stderr are secrets of the same rank. The
  owner's page prints its address, token included, to stderr.
- Keep the cap in the account low enough that losing the evaluator key is survivable.
