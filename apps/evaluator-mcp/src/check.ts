/**
 * `kyp_check_payment` without the transport: validates the request, applies
 * the policy and signs the verdict. It never moves money and never sees a key
 * that could.
 */
import { newVerdictId, sha256Hex, signVerdict, type Check, type Verdict, type VerdictBody } from "kyp-protocol";
import { evaluate, servesPayer, type PaymentRequest, type Policy } from "./policy.ts";

export type CheckErrorCode = "REQUEST_INVALID" | "PAYER_NOT_SERVED";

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
  now?: () => Date;
  log?: (event: Record<string, unknown>) => void;
}

const filled = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 512;

function request(input: unknown): CheckInput {
  const refuse = (message: string, hint: string): never => {
    throw new CheckError("REQUEST_INVALID", message, hint);
  };
  if (typeof input !== "object" || input === null) return refuse("the request must be an object", "send payer, payee, amount and rail");
  const { payer, payee, amount, rail, offer, context } = input as Record<string, unknown>;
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
  return {
    payer,
    payee,
    amount: { value: a.value, asset: a.asset, decimals: a.decimals as number },
    rail: { protocol: r.protocol, network: r.network },
    ...(offer !== undefined && { offer }),
    ...(context !== undefined && { context }),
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

/** Evaluates one payment and returns the signed verdict: `allow`, `hold` or `block`. */
export async function checkPayment(input: unknown, config: EvaluatorConfig): Promise<Verdict> {
  const asked = request(input);
  if (!servesPayer(config.policy, asked.payer)) {
    throw new CheckError("PAYER_NOT_SERVED", "this evaluator does not answer for that payer", "ask the evaluator the account's owner configured");
  }
  const policy = evaluate(config.policy, asked);
  // A payment that differs from the payee's offer is blocked whatever the policy said.
  const offer = asked.offer !== undefined ? offerMatch(asked) : undefined;
  const outcome = offer?.result === "fail" && policy.decision !== "block" ? { decision: "block" as const, checks: policy.checks, code: offer.code! } : policy;
  const checks: Check[] = offer ? [...policy.checks, offer] : policy.checks;
  const now = (config.now ?? (() => new Date()))().getTime();
  const body: VerdictBody = {
    v: "kyp-verdict-0",
    id: newVerdictId(),
    issuedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + (config.ttlMinutes ?? 5) * 60_000).toISOString(),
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
    // A person has to decide: nothing may move until a later allow supersedes this verdict.
    ...(outcome.decision === "hold" && { hold: { route: "human" as const, ref: `review-${newVerdictId()}` } }),
  };
  const verdict = await signVerdict(body, config.seed);
  config.log?.({
    process: "evaluator-mcp",
    event: "verdict",
    decision: outcome.decision,
    ...(outcome.decision === "block" && { code: outcome.code }),
    verdict: verdict.hash,
    ...(asked.context !== undefined && { contextHash: await sha256Hex(asked.context) }),
  });
  return verdict;
}
