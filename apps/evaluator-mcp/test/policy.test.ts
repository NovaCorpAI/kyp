import { describe, expect, it } from "vitest";
import { evaluate, parsePolicy, PolicyError, type PaymentRequest } from "../src/policy.ts";

const USDC = "stellar:testnet/sep41:CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const PAYER = "stellar:testnet:CBKNBZEI5VNJAJNARNRXI7RX6GKBGSF7NWLZTXBKAGDYAHCC27PH7OSL";
const STORE = "stellar:testnet:GDQ6OAYCKEAFLFKGWI45PC4Q6HPNFCZBZLIZYTELC3BHQ3WSB6RQEMJT";
const text = JSON.stringify({
  payers: [PAYER],
  rails: [{ protocol: "x402", network: "stellar:testnet" }],
  assets: [{ asset: USDC, decimals: 7, cap: "50000000", reviewAbove: "20000000" }],
  payees: [STORE],
});
const policy = parsePolicy(text);
const pay = (value: string, over: Partial<PaymentRequest> = {}): PaymentRequest => ({
  payer: PAYER,
  payee: STORE,
  amount: { value, asset: USDC, decimals: 7 },
  rail: { protocol: "x402", network: "stellar:testnet" },
  ...over,
});

describe("evaluate", () => {
  it("allows a payment at or under the review threshold", () => {
    expect(evaluate(policy, pay("10000000")).decision).toBe("allow");
    expect(evaluate(policy, pay("20000000")).decision).toBe("allow");
  });
  it("holds a payment above the review threshold and up to the cap", () => {
    const one = evaluate(policy, pay("20000001"));
    expect(one.decision).toBe("hold");
    expect(one.checks[0]).toEqual({ type: "policy.limits", result: "flag", code: "ABOVE_REVIEW_THRESHOLD" });
    expect(evaluate(policy, pay("50000000")).decision).toBe("hold");
  });
  it("blocks above the cap, by one unit", () => {
    expect(evaluate(policy, pay("50000001"))).toMatchObject({ decision: "block", code: "ABOVE_PAYMENT_CAP" });
  });
  it("blocks a payee outside the allow list", () => {
    expect(evaluate(policy, pay("10000000", { payee: "stellar:testnet:GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF" }))).toMatchObject({ decision: "block", code: "PAYEE_NOT_ALLOWED" });
  });
  it("blocks another asset, another rail, wrong decimals and a zero amount", () => {
    expect(evaluate(policy, pay("1", { amount: { value: "1", asset: "stellar:testnet/sep41:CXLM", decimals: 7 } }))).toMatchObject({ code: "ASSET_NOT_ALLOWED" });
    expect(evaluate(policy, pay("1", { rail: { protocol: "x402", network: "stellar:pubnet" } }))).toMatchObject({ code: "RAIL_NOT_ALLOWED" });
    expect(evaluate(policy, pay("1", { amount: { value: "1", asset: USDC, decimals: 6 } }))).toMatchObject({ code: "DECIMALS_MISMATCH" });
    expect(evaluate(policy, pay("0"))).toMatchObject({ code: "ZERO_AMOUNT" });
  });
  it("handles amounts beyond the safe integer range exactly", () => {
    const big = parsePolicy(text.replace('"50000000"', '"9007199254740993"').replace('"20000000"', '"9007199254740992"'));
    expect(evaluate(big, pay("9007199254740992")).decision).toBe("allow");
    expect(evaluate(big, pay("9007199254740993")).decision).toBe("hold");
    expect(evaluate(big, pay("9007199254740994")).decision).toBe("block");
  });
  it("every non passing check carries a code", () => {
    for (const value of ["1", "20000001", "50000001"]) {
      for (const check of evaluate(policy, pay(value)).checks) if (check.result !== "pass") expect(check.code).toBeTruthy();
    }
  });
});

describe("parsePolicy", () => {
  const broken = (change: (p: Record<string, unknown>) => void): string => {
    const p = JSON.parse(text) as Record<string, unknown>;
    change(p);
    return JSON.stringify(p);
  };
  it("refuses amounts written as numbers or fractions", () => {
    expect(() => parsePolicy(broken((p) => ((p.assets as Record<string, unknown>[])[0]!.cap = 50000000)))).toThrow(PolicyError);
    expect(() => parsePolicy(broken((p) => ((p.assets as Record<string, unknown>[])[0]!.cap = "5.5")))).toThrow(PolicyError);
  });
  it("refuses a field it would not enforce", () => {
    expect(() => parsePolicy(broken((p) => (p.dailyLimit = "1")))).toThrow(/unknown policy field/);
  });
  it("refuses a review threshold above the cap, no payers, and text that is not JSON", () => {
    expect(() => parsePolicy(broken((p) => ((p.assets as Record<string, unknown>[])[0]!.reviewAbove = "50000001")))).toThrow(PolicyError);
    expect(() => parsePolicy(broken((p) => (p.payers = [])))).toThrow(PolicyError);
    expect(() => parsePolicy("not json")).toThrow(PolicyError);
  });
  it("accepts a policy with no payee list and no review threshold", () => {
    const open = parsePolicy(broken((p) => { delete p.payees; delete (p.assets as Record<string, unknown>[])[0]!.reviewAbove; }));
    expect(evaluate(open, pay("50000000", { payee: "stellar:testnet:GANYONE" })).decision).toBe("allow");
  });
  it("the example file parses", async () => {
    const { readFileSync } = await import("node:fs");
    expect(parsePolicy(readFileSync(new URL("../policy.example.json", import.meta.url), "utf8")).assets).toHaveLength(1);
  });
});
