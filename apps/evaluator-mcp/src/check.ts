/**
 * `kyp_check_payment` without the transport: validates the request, applies
 * the policy and signs the verdict. It never moves money and never sees a key
 * that could.
 */
import { newVerdictId, sha256Hex, signVerdict, type Check, type Verdict, type VerdictBody } from "kyp-protocol";
import { evaluate, servesPayer, type PaymentRequest, type Policy } from "./policy.ts";
import { samePayment, type Review, type ReviewStore } from "./reviews.ts";
import { bindingOf, cosign, reviewAuthorization, type Authorization, type StellarConfig } from "./stellar.ts";

export type CheckErrorCode = "REQUEST_INVALID" | "PAYER_NOT_SERVED" | "AUTHORIZATION_UNSUPPORTED" | "REVIEW_UNSUPPORTED" | "REVIEW_UNKNOWN" | "REVIEW_DIFFERS";

/** A refusal to evaluate. Not a verdict: a relying party treats it as no verdict at all. */
export class CheckError extends Error {
  readonly code: CheckErrorCode;
  readonly hint: string;
  constructor(code: CheckErrorCode, message: string, hint: string) {
    super(message);
    this.name = "CheckError";
    this.code = code;
    this.hint = hint;
  }
}

export interface CheckInput extends PaymentRequest {
  /** The payee's offer exactly as the agent received it (an x402 `PaymentRequired`, a signed quote). */
  offer?: string;
  /** The task the agent says it is acting under. Logged by hash; a level 0 evaluator does not judge it. */
  context?: string;
  /**
   * Stellar smart accounts: the authorization the agent signed for this payment.
   * With it the verdict is bound to that authorization and, on `allow`, the
   * evaluator co-signs it.
   */
  authorization?: Authorization;
  /**
   * The `hold.ref` of an earlier hold verdict for this same payment. The answer
   * says what the account's owner decided: `allow` once approved, `block` once
   * rejected, `hold` again while it is pending.
   */
  review?: string;
}

/** What the evaluator answers: the verdict and, when it co-signed, the authorization with both signatures. */
export interface CheckResult {
  verdict: Verdict;
  /** Base64 XDR of the authorization entry carrying the agent's signature and the evaluator's. */
  authorization?: string;
}

export interface EvaluatorConfig {
  policy: Policy;
  /** The policy file's exact text: `policyHash` is its SHA-256. */
  policyText: string;
  /** The evaluator's 32 byte Ed25519 seed. */
  seed: Uint8Array;
  /** Base64 of the public key matching `seed`. */
  key: string;
  /** How relying parties name this evaluator, usually its URL. */
  id: string;
  /** Minutes a verdict stays valid. The specification recommends 15 at most. */
  ttlMinutes?: number;
  /** Set to review and co-sign Stellar smart account authorizations. */
  stellar?: StellarConfig;
  /** Set to record holds so that the owner can resolve them. Without it a hold is final. */
  reviews?: ReviewStore;
  /** Called once a hold is signed and recorded, to tell the owner. It must not throw and is not awaited. */
  onHold?: (review: Review) => void;
  /** Minutes a review stays open to be decided and used. Default: one day. */
  reviewTtlMinutes?: number;
  now?: () => Date;
  log?: (event: Record<string, unknown>) => void;
}

const filled = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 512;

function request(input: unknown): CheckInput {
  const refuse = (message: string, hint: string): never => {
    throw new CheckError("REQUEST_INVALID", message, hint);
  };
  if (typeof input !== "object" || input === null) return refuse("the request must be an object", "send payer, payee, amount and rail");
  const { payer, payee, amount, rail, offer, context, authorization, review } = input as Record<string, unknown>;
  if (!filled(payer) || !filled(payee)) return refuse("payer and payee are required", "send both as CAIP-10 accounts");
  const a = amount as Record<string, unknown> | undefined;
  if (!a || typeof a.value !== "string" || !/^(0|[1-9]\d*)$/.test(a.value) || a.value.length > 78) {
    return refuse("amount.value must be a non negative integer written as a string", "amounts are in the asset's smallest unit, never fractions");
  }
  if (!filled(a.asset) || !Number.isInteger(a.decimals) || (a.decimals as number) < 0 || (a.decimals as number) > 36) {
    return refuse("amount needs asset and decimals", "send the CAIP-19 asset id and its decimals on that network");
  }
  const r = rail as Record<string, unknown> | undefined;
  if (!r || !filled(r.protocol) || !filled(r.network)) return refuse("rail needs protocol and network", 'for example { "protocol": "x402", "network": "stellar:testnet" }');
  if (offer !== undefined && (typeof offer !== "string" || offer.length > 100_000)) return refuse("offer must be text", "send the payee's offer exactly as received");
  if (context !== undefined && (typeof context !== "string" || context.length > 20_000)) return refuse("context must be text", "describe the task in a few sentences");
  if (review !== undefined && (typeof review !== "string" || !/^[\w.-]{1,128}$/.test(review))) return refuse("review must be the ref of a hold verdict", "send hold.ref exactly as the hold verdict gave it");
  const z = authorization as Record<string, unknown> | undefined;
  const ledger = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 0 && (n as number) <= 0xffffffff;
  if (z !== undefined && (typeof z !== "object" || z === null || typeof z.entry !== "string" || z.entry.length === 0 || z.entry.length > 20_000 || !ledger(z.expiration) || !Array.isArray(z.ruleIds) || z.ruleIds.length === 0 || z.ruleIds.length > 8 || !z.ruleIds.every(ledger))) {
    return refuse("authorization needs entry, expiration and ruleIds", "send the signed authorization entry as base64 XDR, the ledger it expires at and the account's context rule ids");
  }
  return {
    payer,
    payee,
    amount: { value: a.value, asset: a.asset, decimals: a.decimals as number },
    rail: { protocol: r.protocol, network: r.network },
    ...(offer !== undefined && { offer }),
    ...(context !== undefined && { context }),
    ...(review !== undefined && { review }),
    ...(z !== undefined && { authorization: { entry: z.entry as string, expiration: z.expiration as number, ruleIds: z.ruleIds as number[] } }),
  };
}

/**
 * `offer.match` (spec 4.8): the payment equals what the payee asked for. Reads
 * x402 offers, a `PaymentRequired` or one of its requirements. An offer this
 * evaluator cannot read fails the check: it never vouches for text it did not understand.
 */
export function offerMatch(asked: CheckInput): Check {
  const fail = (code: string): Check => ({ type: "offer.match", result: "fail", code });
  if (asked.rail.protocol !== "x402") return fail("OFFER_FORMAT_UNSUPPORTED");
  let parsed: unknown;
  try {
    parsed = JSON.parse(asked.offer ?? "");
  } catch {
    return fail("OFFER_UNREADABLE");
  }
  if (typeof parsed !== "object" || parsed === null) return fail("OFFER_UNREADABLE");
  const accepts = (parsed as { accepts?: unknown }).accepts;
  const options = Array.isArray(accepts) ? accepts : [parsed];
  // CAIP ids end in the reference the rail itself uses: the account, the token contract.
  const tail = (id: string): string => id.slice(id.lastIndexOf(":") + 1);
  const same = options.some((option) => {
    const o = option as Record<string, unknown> | null;
    return (
      typeof o === "object" &&
      o !== null &&
      o.network === asked.rail.network &&
      o.amount === asked.amount.value &&
      typeof o.payTo === "string" &&
      o.payTo === tail(asked.payee) &&
      typeof o.asset === "string" &&
      o.asset === tail(asked.amount.asset)
    );
  });
  return same ? { type: "offer.match", result: "pass" } : fail("PAYMENT_DIFFERS_FROM_OFFER");
}

/**
 * Evaluates one payment: `allow`, `hold` or `block`, signed. With an
 * `authorization`, the verdict is bound to it and an `allow` comes with the
 * evaluator's signature on it.
 */
export async function evaluatePayment(input: unknown, config: EvaluatorConfig): Promise<CheckResult> {
  const asked = request(input);
  if (!servesPayer(config.policy, asked.payer)) {
    throw new CheckError("PAYER_NOT_SERVED", "this evaluator does not answer for that payer", "ask the evaluator the account's owner configured");
  }
  const { authorization, stellar } = { authorization: asked.authorization, stellar: config.stellar };
  if (authorization && !stellar) {
    throw new CheckError("AUTHORIZATION_UNSUPPORTED", "this evaluator is not set up to co-sign authorizations", "ask without authorization, or set KYP_STELLAR_ED25519_VERIFIER and KYP_STELLAR_RPC_URL on the evaluator");
  }
  const ttlMinutes = config.ttlMinutes ?? 5;
  const now = (config.now ?? (() => new Date()))().getTime();
  let review: Review | undefined;
  if (asked.review !== undefined) {
    if (!config.reviews) throw new CheckError("REVIEW_UNSUPPORTED", "this evaluator keeps no reviews", "a hold from this evaluator is final: ask its owner");
    review = config.reviews.get(asked.review);
    if (!review) throw new CheckError("REVIEW_UNKNOWN", "no review with that ref", "send hold.ref exactly as the hold verdict gave it");
    if (!samePayment(review, asked)) throw new CheckError("REVIEW_DIFFERS", "that review is about another payment", "payer, payee, amount and rail must equal the held payment");
  }
  const policy = evaluate(config.policy, asked);
  // A payment that differs from the payee's offer, or from the authorization that
  // would pay it, is blocked whatever the policy said.
  const offer = asked.offer !== undefined ? offerMatch(asked) : undefined;
  const signed = authorization && stellar ? await reviewAuthorization(asked, authorization, stellar, ttlMinutes) : undefined;
  const extra = [offer, signed].filter((check): check is Check => check !== undefined);
  const failed = extra.find((check) => check.result === "fail");
  const machine = failed && policy.decision !== "block" ? { decision: "block" as const, checks: policy.checks, code: failed.code! } : policy;
  // The owner's decision only matters for a payment nothing else stopped.
  const human = review && machine.decision !== "block" ? humanReview(review, config, now) : undefined;
  const outcome = human?.outcome ?? machine;
  const checks: Check[] = [...policy.checks, ...extra, ...(human?.check ? [human.check] : [])];
  const bound = outcome.decision === "allow" && authorization && stellar ? bindingOf(asked, authorization, stellar) : undefined;
  const body: VerdictBody = {
    v: "kyp-verdict-0",
    id: newVerdictId(),
    issuedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + ttlMinutes * 60_000).toISOString(),
    decision: outcome.decision,
    level: 0,
    checks,
    evaluator: { id: config.id, alg: "ed25519", key: config.key },
    payer: asked.payer,
    payee: { account: asked.payee },
    amount: asked.amount,
    rail: asked.rail,
    policyHash: await sha256Hex(config.policyText),
    ...(asked.offer !== undefined && { offerHash: await sha256Hex(asked.offer) }),
    ...(bound && { binding: bound }),
    // A person has to decide: nothing may move until a later allow supersedes this verdict.
    ...(outcome.decision === "hold" && { hold: { route: "human" as const, ref: review?.ref ?? `review-${newVerdictId()}` } }),
    ...(human?.resolves && review && { supersedes: review.hold }),
  };
  let verdict: Verdict;
  let cosigned: string | undefined;
  try {
    verdict = await signVerdict(body, config.seed);
    // The second signature exists only next to an allow verdict bound to the same authorization.
    cosigned = bound && authorization && stellar ? await cosign(asked, authorization, stellar, config.seed) : undefined;
  } catch (error) {
    // Nothing was issued: the approval is still the owner's to use.
    if (human?.spent && review) config.reviews!.put(review);
    throw error;
  }
  if (outcome.decision === "hold" && !review && config.reviews) {
    const { payer, payee, amount, rail } = asked;
    const opened: Review = { ref: body.hold!.ref, hold: verdict.hash, status: "pending", openedAt: body.issuedAt, payer, payee, amount, rail };
    config.reviews.put(opened);
    config.onHold?.(opened);
    config.log?.({ process: "evaluator-mcp", event: "review.opened", ref: body.hold!.ref, verdict: verdict.hash });
  }
  config.log?.({
    process: "evaluator-mcp",
    event: "verdict",
    decision: outcome.decision,
    ...(outcome.decision === "block" && { code: outcome.code }),
    verdict: verdict.hash,
    ...(cosigned !== undefined && { cosigned: true }),
    ...(review && { review: review.ref }),
    ...(body.supersedes !== undefined && { supersedes: body.supersedes }),
    ...(asked.context !== undefined && { contextHash: await sha256Hex(asked.context) }),
  });
  return { verdict, ...(cosigned !== undefined && { authorization: cosigned }) };
}

interface HumanOutcome {
  outcome: { decision: "allow"; checks: Check[] } | { decision: "hold"; checks: Check[] } | { decision: "block"; checks: Check[]; code: string };
  check?: Check;
  /** The verdict resolves the hold: it carries `supersedes`. */
  resolves: boolean;
  /** The approval was spent on this verdict. */
  spent: boolean;
}

/**
 * What the owner's decision makes of a payment the policy did not block.
 * Spending the approval reads and writes the store with nothing awaited in
 * between: two requests cannot both get the `allow`.
 */
function humanReview(asked: Review, config: EvaluatorConfig, now: number): HumanOutcome {
  // Read again: the copy the request started with may be older than another request's verdict.
  const review = config.reviews!.get(asked.ref) ?? asked;
  const type = "human.review";
  const block = (code: string, resolves: boolean): HumanOutcome => ({ outcome: { decision: "block", checks: [], code }, check: { type, result: "fail", code }, resolves, spent: false });
  if (review.status === "rejected") return block("REVIEW_REJECTED", true);
  if (review.status === "used") return block("REVIEW_ALREADY_USED", false);
  if (now > Date.parse(review.openedAt) + (config.reviewTtlMinutes ?? 24 * 60) * 60_000) return block("REVIEW_EXPIRED", false);
  if (review.status === "pending") return { outcome: { decision: "hold", checks: [] }, check: { type, result: "flag", code: "REVIEW_PENDING" }, resolves: false, spent: false };
  config.reviews!.put({ ...review, status: "used" });
  return { outcome: { decision: "allow", checks: [] }, check: { type, result: "pass" }, resolves: true, spent: true };
}

/** Evaluates one payment and returns the signed verdict: `allow`, `hold` or `block`. */
export async function checkPayment(input: unknown, config: EvaluatorConfig): Promise<Verdict> {
  return (await evaluatePayment(input, config)).verdict;
}
