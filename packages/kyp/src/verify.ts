import { hashBody, sha256Hex, verifyHashSignature } from "./crypto.ts";
import { kypError, type KypError } from "./errors.ts";
import {
  KYP_VERDICT_VERSION,
  type Level,
  type PresentedPayment,
  type Verdict,
} from "./types.ts";
import { validateAmount, validateVerdict } from "./validate.ts";

/** Clock skew a relying party tolerates (spec 6, step 4). */
export const MAX_CLOCK_SKEW_SECONDS = 60;

export interface VerifyOptions {
  /**
   * Base64 public keys of the evaluators this relying party trusts. Trust
   * comes from this list only, never from the key a verdict carries.
   */
  trustedKeys: readonly string[];
  /** The payment actually presented. Its `payee` is where the funds would go. */
  payment: PresentedPayment;
  /** Current time. Defaults to the system clock. */
  now?: Date;
  /** Lowest conformance level accepted. Defaults to 0. */
  minLevel?: Level;
  /**
   * The payee's offer exactly as received (the x402 `PaymentRequired`, a
   * signed quote). When given, the verdict must carry its SHA-256.
   */
  offer?: string | Uint8Array<ArrayBuffer>;
  /** Returns true when a verdict id has already settled (spec 6, step 9). */
  hasSettled?: (id: string, evaluatorKey: string) => boolean | Promise<boolean>;
}

export type VerifyResult =
  | {
      ok: true;
      /** `allow`: pay the payee. `hold`: the funds may move to escrow only. */
      decision: "allow" | "hold";
      /** The account the funds may move to under this verdict. */
      destination: string;
      verdict: Verdict;
    }
  | { ok: false; error: KypError };

const fail = (...args: Parameters<typeof kypError>): VerifyResult => ({
  ok: false,
  error: kypError(...args),
});

/**
 * Runs the verification of spec section 6, in order, and tells the relying
 * party whether the presented payment may proceed. Never throws on a bad
 * verdict: anything that is not `ok` is to be treated as a block.
 */
export async function verifyVerdict(input: unknown, options: VerifyOptions): Promise<VerifyResult> {
  const malformed = validateVerdict(input);
  if (malformed) return { ok: false, error: malformed };
  const verdict = input as Verdict;
  const { body } = verdict;
  const { payment } = options;

  const paymentProblem = validateAmount(payment.amount, "payment.amount");
  if (paymentProblem) throw new TypeError(paymentProblem.message);

  // 1. hash
  if ((await hashBody(body)) !== verdict.hash) {
    return fail("KYP_HASH_MISMATCH", "the body does not hash to verdict.hash");
  }
  // 2. version
  if (body.v !== KYP_VERDICT_VERSION) {
    return fail("KYP_UNSUPPORTED_VERSION", `unsupported verdict version ${String(body.v)}`);
  }
  // 3. trust, then signature
  if (!options.trustedKeys.includes(body.evaluator.key)) {
    return fail(
      "KYP_UNTRUSTED_EVALUATOR",
      "the evaluator key is not in the trusted list",
      "obtain a verdict from one of the evaluators this party advertises",
    );
  }
  if (!(await verifyHashSignature(verdict.hash, verdict.signature, body.evaluator.key))) {
    return fail("KYP_BAD_SIGNATURE", "the evaluator signature does not verify");
  }
  // 4. time
  const now = (options.now ?? new Date()).getTime();
  const skew = MAX_CLOCK_SKEW_SECONDS * 1000;
  if (Date.parse(body.issuedAt) > now + skew) {
    return fail("KYP_NOT_YET_VALID", "the verdict is dated in the future");
  }
  if (now >= Date.parse(body.expiresAt) + skew) {
    return fail("KYP_EXPIRED", "the verdict has expired", "request a new verdict and pay before it expires");
  }
  // 8 (first half). A block or a hold waiting for a human authorizes nothing,
  // whatever payment it is shown with.
  if (body.decision === "block") {
    const failed = body.checks.find((c) => c.result === "fail");
    return fail(
      "KYP_BLOCKED",
      "the evaluator blocked this payment",
      failed ? `failed check ${failed.type}: ${failed.code ?? ""}` : undefined,
    );
  }
  if (body.decision === "hold" && body.hold?.route === "human") {
    return fail(
      "KYP_HOLD_PENDING",
      "the payment is held for human approval",
      `wait for an allow verdict that supersedes ${verdict.hash} (ref ${body.hold.ref})`,
    );
  }
  // 5. the verdict is about this payment. Under an escrow hold the only
  // destination permitted is the escrow account.
  const destination = body.decision === "hold" ? (body.hold?.account ?? "") : body.payee.account;
  const mismatch = (field: string): VerifyResult =>
    fail("KYP_PAYMENT_MISMATCH", `the verdict does not cover this payment: ${field} differs`);
  if (payment.payer !== body.payer) return mismatch("payer");
  if (payment.payee !== destination) {
    return body.decision === "hold"
      ? fail(
          "KYP_PAYMENT_MISMATCH",
          "the payment is held: funds may move to the escrow account only",
          `pay ${destination} instead`,
        )
      : mismatch("payee");
  }
  if (payment.amount.asset !== body.amount.asset) return mismatch("asset");
  if (payment.amount.decimals !== body.amount.decimals) return mismatch("decimals");
  if (BigInt(payment.amount.value) !== BigInt(body.amount.value)) return mismatch("amount");
  if (payment.rail.protocol !== body.rail.protocol) return mismatch("rail.protocol");
  if (payment.rail.network !== body.rail.network) return mismatch("rail.network");
  // 6. offer
  if (options.offer !== undefined) {
    const offerHash = await sha256Hex(options.offer);
    if (body.offerHash !== offerHash) {
      return fail(
        "KYP_OFFER_MISMATCH",
        "the verdict was not issued for this offer",
        "the offer changed after evaluation, or the verdict omits offerHash",
      );
    }
  }
  // 7. level
  const minLevel = options.minLevel ?? 0;
  if (body.level < minLevel) {
    return fail("KYP_LEVEL_TOO_LOW", `level ${body.level} is below the required level ${minLevel}`);
  }
  // 9. replay
  if (options.hasSettled && (await options.hasSettled(body.id, body.evaluator.key))) {
    return fail("KYP_REPLAYED", "this verdict has already settled a payment");
  }
  return { ok: true, decision: body.decision, destination, verdict };
}
