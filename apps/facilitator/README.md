# KYP facilitator

An x402 facilitator for Stellar that settles only payments carrying a valid KYP verdict. Verify
and settle are the official `@x402/stellar` scheme; this package puts the KYP gate in front of
both (`src/gate.ts`).

For each payment the gate:

1. Requires a verdict in `extensions.kyp`.
2. Reads the transfer (payer, payee, amount, token) from the transaction itself, not from what
   the client states.
3. Runs the checks of spec section 6 against that transfer, with its own list of trusted
   evaluators.
4. Requires `binding.payloadHash` to equal the auth digest of the payer's authorization entry,
   so a verdict issued for one transfer cannot ride on another.
5. Refuses a verdict id that already settled.

```ts
import { createKypFacilitator } from "@kyp/facilitator";

const facilitator = createKypFacilitator({
  network: "stellar:testnet",
  networkPassphrase: "Test SDF Network ; September 2015",
  feePayerSecret: process.env.FEE_PAYER_SECRET,
  trustedKeys: ["<base64 evaluator key>"],
});
await facilitator.verify(paymentPayload, paymentRequirements);
```

Codes it adds to the ones of spec 6.1: `KYP_VERDICT_MISSING`, `KYP_UNSUPPORTED_TRANSACTION`,
`KYP_BINDING_MISMATCH`.

## Run it as a service

```sh
cp .env.example .env   # fee payer secret, trusted evaluator keys
node --env-file=.env src/main.ts
```

| Endpoint | Answer |
| --- | --- |
| `GET /supported` | Schemes and networks, as any x402 facilitator |
| `POST /verify` | `{ isValid }`, or `{ isValid: false, invalidReason: "KYP_..." }` |
| `POST /settle` | `{ success, transaction }`, or `{ success: false, errorReason: "KYP_..." }` |
| `GET /health` | `{ ok: true }`, no token needed |

`/verify` and `/settle` take `{ x402Version, paymentPayload, paymentRequirements }`, so a resource
server points its x402 facilitator client at this URL and changes nothing else. A refused payment
is an HTTP 200 with its code; HTTP errors are kept for requests the server cannot process and
carry `{ code, message, hint }`. Each response has an `x-trace-id` header that matches one JSON
log line.

Settled verdict ids go to a SQLite file when `KYP_STORE_PATH` is set (`node:sqlite`, no native
dependency), otherwise to memory. With `KYP_API_TOKEN` set, callers send
`Authorization: Bearer <token>`. Mainnet is opt in (`KYP_ALLOW_MAINNET=yes`) and needs
`KYP_RPC_URL`.

## Status

`pnpm --filter @kyp/facilitator test` runs 37 tests offline: 20 on the gate (each refusal code,
with transactions signed by throwaway keys), 7 on held payments and 10 on the HTTP server and the
stores.

Observed on Stellar testnet on 2026-12-10 through `examples/testnet-probe`, with the service
running on localhost and the SQLite store
(`KYP_FACILITATOR_URL=http://127.0.0.1:4021 node probe.ts pay --asset usdc --replay`):

| Payment | Result |
| --- | --- |
| Valid verdict, 1 USDC | Settled, transaction `4cf4e5a715cb5469817dc71b1a4c795fe14a7280a0142d67adb9ad7d3750b97e` |
| Same payload again | `KYP_REPLAYED` |
| No verdict | `KYP_VERDICT_MISSING` at verify and at settle |
| Verdict bound to another authorization | `KYP_BINDING_MISMATCH` at verify and at settle |
| Evaluator not in the trusted list (in process run) | `KYP_UNTRUSTED_EVALUATOR` |
| `hold` verdict, transfer to a Trustless Work escrow (in process run) | settled, tx `f5f88daf755fad1893509f68ce0e57d0a57f80a0513521f5d2d291297e04748e` |

The first transfer to a new escrow creates its balance entry and cost about 336,000 stroops here,
above the default ceiling of 50,000: raise `KYP_MAX_FEE_STROOPS` on a facilitator that settles held
payments.

## Held payments at a store that asks to be paid at its own wallet

An x402 store states `payTo: <its wallet>`. Under an escrow hold the transfer goes to an escrow,
so the official scheme would refuse it. With `KYP_ACCEPT_ESCROW_HOLDS=trustless-work` (off by
default) the facilitator settles such a payment for the store when all of this holds: the verdict
is a `hold` with `route: escrow`, its payee is the store's `payTo`, the transfer goes to the
verdict's `hold.account`, and that contract, read on chain with `get_escrow`, names the store as
receiver. `KYP_ESCROW_WASM_HASHES` restricts the escrow code accepted and is required on mainnet.
Refusals: `KYP_ESCROW_NOT_ACCEPTED` (not opted in), `KYP_ESCROW_RECEIVER_MISMATCH`.

What the merchant accepts by turning this on: the store sees a settled payment and creates its
order while the money is still in escrow. It is paid when the payer's owner releases, and it is
not paid if the escrow is resolved against it. The facilitator checks the receiver only; who may
release and who resolves a dispute are terms of the escrow that this version does not check.
`createKypFacilitator({ escrowHolds: { receiverOf } })` is where a merchant puts stricter rules.

Observed on testnet on 2026-12-11 through `examples/agent-store`, with an unmodified AgentPOS
store (`@agentpos/site` 0.1.11) settling through this service:

| Payment | Result |
| --- | --- |
| `allow`, 1 USDC to the store | settled, tx `1dc4e897ce2e83287c15120a017a0224484e5c25e9946dc0361f2e4a55c80192`, order created |
| `hold`, 3 USDC to an escrow naming the store | settled, tx `1637219db036500889b8f85ce74d0375d47007d0b17f8da8942662f74f9932f8`, order created |
| Agent signs alone, no verdict | store answers 402 `KYP_VERDICT_MISSING` |

Not done yet: the service has not run on a public host or on mainnet. The fee payer key pays network fees only and
never holds the payer's funds. Unaudited.
