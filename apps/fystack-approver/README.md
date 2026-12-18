# KYP approver for Fystack

[Español](./README.es.md)

A server for the [approval callback](https://docs.fystack.io/cosigner/approval-callback) of a
Fystack cosigner. With it in place, the wallet's key shares sign a Stellar payment only when a
valid KYP verdict covers that exact payment.

**Status: connected to a real Fystack cosigner, but it has not decided a real payment.** On
2026-12-17 a cosigner (v0.3.1, Fystack sandbox) was linked to this server and its signed pings
were verified and answered. A Stellar payment never reached it: with the callback turned on, the
cosigner itself refuses to sign Stellar transactions. Reading a payment and matching it to a
verdict is covered only by the tests, which build real Stellar transactions and sign real
verdicts but simulate the cosigner's request. See
[Tried against a real cosigner](#tried-against-a-real-cosigner).

## What it does

1. An agent asks a KYP evaluator about a payment and gets a signed verdict.
2. The agent presents the verdict here: `POST /kyp/verdicts` with `{ "verdict": ... }`.
3. The agent asks the Fystack wallet to pay.
4. Before signing, the cosigner calls `POST /cosigner/approve`. This server:
   - verifies the request is an RS256 JWT from the pinned cosigner key;
   - decodes the transaction, hashes it again and checks that the bytes to sign are that
     transaction, on the configured network;
   - accepts only a transaction with exactly one classic payment;
   - runs `verifyVerdict` for that payer, destination, asset and amount.
5. It answers `approve` only for a valid `allow`, or for a `hold` whose escrow account is the
   destination. Anything else is `reject`, with the reason. The cosigner fails closed.

A verdict approves one payment. A retried request gets the same answer.

## Run it

```sh
pnpm install
cd apps/fystack-approver
node src/main.ts keygen keys          # this server's RSA-4096 key; never overwritten
cosigner-cli callback add ./keys      # Fystack's CLI: reads server-public.pem, writes cosigner-public.pem
KYP_APPROVER_KEYS_DIR=keys KYP_TRUSTED_EVALUATORS=<evaluator public key> node src/main.ts
```

It listens on `127.0.0.1:8089`, the default the cosigner expects on the same host.

| Variable | Meaning |
|---|---|
| `KYP_APPROVER_KEYS_DIR` | Folder with `server-private.pem` and `cosigner-public.pem` |
| `KYP_TRUSTED_EVALUATORS` | Comma separated base64 public keys of the evaluators that count |
| `KYP_APPROVER_NETWORK` | `stellar:testnet` (default) or `stellar:pubnet` |
| `KYP_APPROVER_RAIL` | `rail.protocol` a verdict must carry. Default `stellar` |
| `KYP_APPROVER_ALLOW_KEYGEN` | `1` to approve wallet creation. Off by default |
| `KYP_APPROVER_ALLOW_RESHARE` | `1` to approve committee changes. Off by default |
| `KYP_APPROVER_DUMP_DIR` | Folder where every verified cosigner request is written as JSON. For debugging |
| `KYP_APPROVER_HOST`, `KYP_APPROVER_PORT` | Where it listens |

Wallet creation is rejected until `KYP_APPROVER_ALLOW_KEYGEN=1` is set: turn it on to create the
wallet, then turn it off.

## How a payment is named

The verdict has to describe the payment the way this server reads it from the transaction:

| Field | Value |
|---|---|
| `payer`, `payee.account` | `stellar:testnet:G...` |
| `amount.asset` | `stellar:testnet/asset:USDC-<issuer>`, or `stellar:testnet/slip44:148` for XLM |
| `amount.decimals` | `7` |
| `rail` | `{ "protocol": "stellar", "network": "stellar:testnet" }` |

The asset form is this project's choice for classic Stellar assets. Put the same strings in the
evaluator's policy file.

## Rejection reasons

`VERDICT_MISSING`, `TRANSACTION_NOT_PROVIDED`, `TRANSACTION_UNREADABLE`,
`TRANSACTION_NOT_SIGNED_BYTES`, `TRANSACTION_UNSUPPORTED`, `PROTOCOL_UNSUPPORTED`,
`KEYGEN_NOT_ALLOWED`, `RESHARE_NOT_ALLOWED`, `OPERATION_UNKNOWN`, and every `KYP_*` code of the
verifier (`KYP_BLOCKED`, `KYP_HOLD_PENDING`, `KYP_PAYMENT_MISMATCH`, `KYP_REPLAYED`, ...). Fystack
writes the reason to its audit log.

## Tried against a real cosigner

On 2026-12-17, with Fystack's sandbox, a server cosigner (`cosigner-cli` and runtime v0.3.1, the
newest that day) and a co-signed `hd_mpc` wallet on Stellar testnet:

| Step | Result |
|---|---|
| `cosigner-cli callback add` with this server's public key | Linked; the fingerprints matched |
| Cosigner's signed `PING` | Verified with the cosigner's key and answered `pong`; the cosigner accepted the answer |
| Master key and wallet creation (2 of 2: Fystack and the cosigner) | Done. It is not known whether the callback was consulted |
| 1 XLM payment with the callback on, approved by a person in Fystack | Not signed. The withdrawal ended `FAILED`, nothing reached the chain, and no request reached this server |
| The same payment with the callback removed | Signed and paid: transaction `71830bdef3240fad305dd0098db4bcd21d9e108f88c2f45ab4d50bfb5a2d19c3` |

The cosigner's audit log gives the reason for the failed payment:
`callback authorization failed: validate callback request: invalid signing_context verification_mode`.
The cosigner builds the callback request before sending it, and what Fystack's service sends for
a Stellar signing session does not pass the cosigner's own check. Fystack's documentation lists
verification modes for EVM, Solana, Tron and Bitcoin, plus `digest_only`, and none for Stellar.

So today a Fystack cosigner with the approval callback on cannot sign a Stellar payment, and
this server cannot gate one. That is in Fystack's cosigner, not in this server. It does fail
closed: no approval, no signature.

On Windows with Docker Desktop and WSL 2, `cosigner-cli start` could not hand the storage
passphrase to its container: the CLI listens on an IPv6 socket and Docker Desktop's relay only
forwards IPv4 listeners. Running the CLI with IPv6 sockets blocked made it work:
`systemd-run --user -t -p RestrictAddressFamilies="~AF_INET6" cosigner-cli start`.

## Limits

- No real Stellar payment has reached this server (see above). It reads the transaction from
  `signing_context.tx.raw`. What Fystack will send there for Stellar, once its cosigner supports
  it, is not known; if it is something else, every payment is rejected with
  `TRANSACTION_NOT_PROVIDED` until this is adapted.
- Classic payments only. A contract call, a path payment or a transaction with several operations
  is rejected.
- Verdicts and used verdict ids are kept in memory. A restart forgets them: waiting verdicts must
  be presented again, and a verdict used before the restart could be used once more until it
  expires (5 minutes with the evaluator in this repository).
- An approved signing session that later fails still uses up its verdict. Ask for a new one.
- `POST /kyp/verdicts` has no authentication. A verdict is signed by the evaluator, so a stranger
  can only present verdicts the evaluator really issued, but the endpoint should not face the
  public internet as it is.
- Whoever holds `server-private.pem` can approve any payment. Keep it where the agent cannot read
  it. The key file is not encrypted.
- No audit and no rate limiting.

## Tests

```sh
pnpm --filter @kyp/fystack-approver test        # 20 tests
pnpm --filter @kyp/fystack-approver typecheck
```
