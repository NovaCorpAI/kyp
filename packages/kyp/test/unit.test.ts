import { describe, expect, it } from "vitest";
import {
  canonicalize,
  KypIssueError,
  kypRequirementExtension,
  kypVerdictExtension,
  newVerdictId,
  publicKeyFromSeed,
  readKypRequirement,
  readKypVerdict,
  signVerdict,
  validateBody,
  verifyVerdict,
  type VerdictBody,
} from "../src/index.ts";

const seed = new Uint8Array(32).fill(7);
const amount = { value: "5000000", asset: "stellar:testnet/sep41:CUSDC", decimals: 7 };
const rail = { protocol: "x402", network: "stellar:testnet" };

async function body(over: Partial<VerdictBody> = {}): Promise<VerdictBody> {
  return {
    v: "kyp-verdict-0",
    id: newVerdictId(),
    issuedAt: "2026-12-10T15:00:00Z",
    expiresAt: "2026-12-10T15:10:00Z",
    decision: "allow",
    level: 0,
    checks: [{ type: "policy.limits", result: "pass" }],
    evaluator: { id: "https://evaluator.example", alg: "ed25519", key: await publicKeyFromSeed(seed) },
    payer: "stellar:testnet:CPAYER",
    payee: { account: "stellar:testnet:GPAYEE" },
    amount,
    rail,
    policyHash: "0".repeat(64),
    ...over,
  };
}

describe("canonicalize", () => {
  it("rejects floats, null and non plain values", () => {
    expect(() => canonicalize({ a: 1.5 })).toThrow(TypeError);
    expect(() => canonicalize({ a: null })).toThrow(TypeError);
    expect(() => canonicalize({ a: 10n })).toThrow(TypeError);
    expect(() => canonicalize({ a: new Date() })).toThrow(TypeError);
    expect(() => canonicalize(Number.MAX_SAFE_INTEGER + 1)).toThrow(TypeError);
  });

  it("drops undefined members, as JSON does", () => {
    expect(canonicalize({ a: 1, b: undefined })).toBe('{"a":1}');
  });
});

describe("signVerdict", () => {
  it("round trips through verifyVerdict", async () => {
    const b = await body();
    const verdict = await signVerdict(b, seed);
    const result = await verifyVerdict(JSON.parse(JSON.stringify(verdict)), {
      trustedKeys: [b.evaluator.key],
      now: new Date("2026-12-10T15:01:00Z"),
      payment: { payer: b.payer, payee: b.payee.account, amount, rail },
    });
    expect(result).toMatchObject({ ok: true, decision: "allow" });
  });

  it("compares amounts as integers, not as strings", async () => {
    const b = await body();
    const result = await verifyVerdict(await signVerdict(b, seed), {
      trustedKeys: [b.evaluator.key],
      now: new Date("2026-12-10T15:01:00Z"),
      payment: { payer: b.payer, payee: b.payee.account, amount: { ...amount, value: "5000001" }, rail },
    });
    expect(result).toMatchObject({ ok: false, error: { code: "KYP_PAYMENT_MISMATCH" } });
  });

  it.each([
    ["an allow with a failed check", { checks: [{ type: "policy.limits", result: "fail", code: "X" }] }],
    ["a hold without a route", { decision: "hold" }],
    ["an escrow hold without an account", { decision: "hold", hold: { route: "escrow", ref: "r" } }],
    ["a non passing check without a code", { checks: [{ type: "policy.limits", result: "flag" }] }],
    ["an offerHash without offer.match", { offerHash: "a".repeat(64) }],
    ["an amount with a leading zero", { amount: { ...amount, value: "05" } }],
    ["a negative amount", { amount: { ...amount, value: "-5" } }],
    ["a local timestamp", { expiresAt: "2026-12-10T15:10:00+01:00" }],
    ["an expiry before issuance", { expiresAt: "2026-12-10T14:00:00Z" }],
    ["a short id", { id: "abc" }],
    ["an unknown field", { note: "hi" }],
  ] as [string, Record<string, unknown>][])("refuses to sign %s", async (_name, over) => {
    const bad = { ...(await body()), ...over } as VerdictBody;
    expect(validateBody(bad)).toBeDefined();
    await expect(signVerdict(bad, seed)).rejects.toBeInstanceOf(KypIssueError);
  });
});

describe("x402 extension", () => {
  it("a server states its requirement and a client reads it", () => {
    const required = {
      x402Version: 2,
      accepts: [],
      extensions: { kyp: kypRequirementExtension({ required: true, minLevel: 1, evaluators: ["k1"] }) },
    };
    expect(readKypRequirement(required)).toEqual({ required: true, minLevel: 1, evaluators: ["k1"] });
    expect(readKypRequirement({ x402Version: 2 })).toBeUndefined();
    expect(readKypRequirement({ extensions: { kyp: { info: { required: "yes" } } } })).toBeUndefined();
    expect(() => kypRequirementExtension({ required: true, minLevel: 0, evaluators: [] })).toThrow();
  });

  it("a client attaches a verdict and a facilitator reads it back", async () => {
    const verdict = await signVerdict(await body(), seed);
    const payload = { x402Version: 2, payload: {}, extensions: { kyp: kypVerdictExtension(verdict) } };
    expect(readKypVerdict(JSON.parse(JSON.stringify(payload)))).toEqual(verdict);
    expect(readKypVerdict({ x402Version: 2 })).toBeUndefined();
  });
});
