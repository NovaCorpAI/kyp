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

## Status

Observed on Stellar testnet on 2026-12-10, in process, through `examples/testnet-probe`
(`node probe.ts pay --asset usdc --own`):

| Payment | Result |
| --- | --- |
| Valid verdict, 1 USDC | Settled, transaction `0c20ffe6a8950a4e5acf3c315a1b8b86706e9cc50b958be8133c8349ec0b4d68` |
| Same payload again | `KYP_REPLAYED` |
| No verdict | `KYP_VERDICT_MISSING` |
| Verdict bound to another authorization | `KYP_BINDING_MISMATCH` |
| Evaluator not in the trusted list | `KYP_UNTRUSTED_EVALUATOR` |

Not done yet: an HTTP server (`/verify`, `/settle`, `/supported`), durable storage of settled
verdict ids (they are kept in memory), unit tests of the gate, `hold` verdicts. The fee payer key
pays network fees only and never holds the payer's funds. Unaudited.
