/**
 * The operator's policy, as a file the evaluator loads and the verdict commits
 * to (`policyHash` is the SHA-256 of the file's exact text).
 *
 * Level 0 only: who may pay, on which rails, in which assets, to whom, and how
 * much per payment. Nothing here looks at the agent's task.
 */
import type { Amount, Check, Rail } from "kyp-protocol";

export interface AssetRule {
  /** CAIP-19 asset id, or `iso4217:CODE`. */
  asset: string;
  decimals: number;
  /** Highest amount of one payment, in the asset's smallest unit. */
  cap: bigint;
  /** Payments above this wait for a person. Absent: none does. */
  reviewAbove?: bigint;
}

export interface Policy {
  /** Accounts this evaluator answers for. */
  payers: string[];
  rails: Rail[];
  assets: AssetRule[];
  /** Allow list of payee accounts. Absent: any payee. */
  payees?: string[];
}

export class PolicyError extends Error {
  readonly code = "POLICY_INVALID";
  readonly hint: string;
  constructor(message: string, hint = "see policy.example.json") {
    super(message);
    this.name = "PolicyError";
    this.hint = hint;
  }
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const strings = (value: unknown, name: string, required: boolean): string[] | undefined => {
  if (value === undefined && !required) return undefined;
  if (!Array.isArray(value) || value.length === 0 || value.some((v) => typeof v !== "string" || v === "")) {
    throw new PolicyError(`${name} must be a list of one or more strings`);
  }
  return value as string[];
};
/** Amounts are integers written as decimal strings: a JSON number could lose precision. */
const units = (value: unknown, name: string): bigint => {
  if (typeof value !== "string" || !/^(0|[1-9]\d*)$/.test(value)) {
    throw new PolicyError(`${name} must be a non negative integer written as a string`, "amounts are in the asset's smallest unit, never fractions");
  }
  return BigInt(value);
};

/** Parses and checks the policy file. Throws `PolicyError` on anything it does not understand. */
export function parsePolicy(text: string): Policy {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new PolicyError("the policy is not JSON");
  }
  if (!isObject(raw)) throw new PolicyError("the policy must be a JSON object");
  const unknown = Object.keys(raw).find((key) => !["payers", "rails", "assets", "payees"].includes(key));
  if (unknown) throw new PolicyError(`unknown policy field ${unknown}`, "a field this evaluator ignores would be a rule it does not enforce");

  if (!Array.isArray(raw.rails) || raw.rails.length === 0) throw new PolicyError("rails must list one or more { protocol, network }");
  const rails = raw.rails.map((rail: unknown): Rail => {
    if (!isObject(rail) || typeof rail.protocol !== "string" || typeof rail.network !== "string" || !rail.protocol || !rail.network) {
      throw new PolicyError("each rail needs protocol and network");
    }
    return { protocol: rail.protocol, network: rail.network };
  });

  if (!Array.isArray(raw.assets) || raw.assets.length === 0) throw new PolicyError("assets must list one or more asset rules");
  const assets = raw.assets.map((rule: unknown): AssetRule => {
    if (!isObject(rule) || typeof rule.asset !== "string" || !rule.asset) throw new PolicyError("each asset rule needs an asset id");
    if (!Number.isInteger(rule.decimals) || (rule.decimals as number) < 0 || (rule.decimals as number) > 36) {
      throw new PolicyError(`asset ${rule.asset} needs its decimals`);
    }
    const cap = units(rule.cap, `cap of ${rule.asset}`);
    const reviewAbove = rule.reviewAbove === undefined ? undefined : units(rule.reviewAbove, `reviewAbove of ${rule.asset}`);
    if (reviewAbove !== undefined && reviewAbove > cap) throw new PolicyError(`reviewAbove of ${rule.asset} is above its cap`);
    return { asset: rule.asset, decimals: rule.decimals as number, cap, ...(reviewAbove !== undefined && { reviewAbove }) };
  });
  if (new Set(assets.map((a) => a.asset)).size !== assets.length) throw new PolicyError("an asset appears twice");

  const payees = strings(raw.payees, "payees", false);
  return { payers: strings(raw.payers, "payers", true)!, rails, assets, ...(payees && { payees }) };
}

export interface PaymentRequest {
  payer: string;
  payee: string;
  amount: Amount;
  rail: Rail;
}

export type Outcome =
  | { decision: "allow"; checks: Check[] }
  | { decision: "hold"; checks: Check[] }
  | { decision: "block"; checks: Check[]; code: string };

/**
 * Applies the policy to one payment. Pure: same policy and request, same outcome.
 * A payer the policy does not name is not evaluated at all: see `servesPayer`.
 */
export function evaluate(policy: Policy, request: PaymentRequest): Outcome {
  const block = (failing: Check & { code: string }, rest: Check[] = []): Outcome => ({ decision: "block", checks: [failing, ...rest], code: failing.code });
  const rule = policy.assets.find((a) => a.asset === request.amount.asset);
  const railKnown = policy.rails.some((r) => r.protocol === request.rail.protocol && r.network === request.rail.network);
  if (!railKnown) return block({ type: "policy.limits", result: "fail", code: "RAIL_NOT_ALLOWED" });
  if (!rule) return block({ type: "policy.limits", result: "fail", code: "ASSET_NOT_ALLOWED" });
  if (rule.decimals !== request.amount.decimals) return block({ type: "policy.limits", result: "fail", code: "DECIMALS_MISMATCH" });

  const amount = BigInt(request.amount.value);
  const payeeOk = !policy.payees || policy.payees.includes(request.payee);
  const payee: Check = payeeOk ? { type: "policy.payee", result: "pass" } : { type: "policy.payee", result: "fail", code: "PAYEE_NOT_ALLOWED" };
  if (amount > rule.cap) return block({ type: "policy.limits", result: "fail", code: "ABOVE_PAYMENT_CAP" }, [payee]);
  if (!payeeOk) return block({ type: "policy.payee", result: "fail", code: "PAYEE_NOT_ALLOWED" }, [{ type: "policy.limits", result: "pass" }]);
  if (amount === 0n) return block({ type: "policy.limits", result: "fail", code: "ZERO_AMOUNT" }, [payee]);
  if (rule.reviewAbove !== undefined && amount > rule.reviewAbove) {
    return { decision: "hold", checks: [{ type: "policy.limits", result: "flag", code: "ABOVE_REVIEW_THRESHOLD" }, payee] };
  }
  return { decision: "allow", checks: [{ type: "policy.limits", result: "pass" }, payee] };
}

export const servesPayer = (policy: Policy, payer: string): boolean => policy.payers.includes(payer);
