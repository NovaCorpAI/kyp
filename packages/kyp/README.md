# kyp-protocol

Issue and verify KYP (Know Your Payment) verdicts: a signed `allow`, `hold` or `block` that an
independent evaluator issues before an AI agent pays. Zero dependencies; hashing and signatures
go through WebCrypto. Unaudited.

```ts
import { verifyVerdict } from "kyp-protocol";

const result = await verifyVerdict(verdict, {
  trustedKeys: [EVALUATOR_PUBLIC_KEY],          // trust comes from your list only
  payment: { payer, payee, amount, rail },      // the payment actually presented
  offer: paymentRequiredAsReceived,             // optional: binds the verdict to the quote
  minLevel: 0,
});

if (!result.ok) throw new Error(result.error.code); // anything not ok is a block
```

`verifyVerdict` runs section 6 of the [specification](../../spec/kyp-v0.md) in order and never
throws on a bad verdict. Errors are `{ code, message, hint }`.

Evaluators use `signVerdict(body, seed)`. The seed must live in a process the agent's model
cannot run code in.

x402: `kypRequirementExtension`, `kypVerdictExtension`, `readKypRequirement`, `readKypVerdict`
build and read the `extensions.kyp` entry. Verify and settle stay with the official x402 packages.
