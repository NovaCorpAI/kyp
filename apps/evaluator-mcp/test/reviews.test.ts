import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publicKeyFromSeed, verifyVerdict } from "kyp-protocol";
import { beforeEach, describe, expect, it } from "vitest";
import { CheckError, checkPayment, type EvaluatorConfig } from "../src/check.ts";
import { parsePolicy } from "../src/policy.ts";
import { decide, fileReviews, memoryReviews, ReviewError, type ReviewStore } from "../src/reviews.ts";

const USDC = "stellar:testnet/sep41:CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const PAYER = "stellar:testnet:CBKNBZEI5VNJAJNARNRXI7RX6GKBGSF7NWLZTXBKAGDYAHCC27PH7OSL";
const STORE = "stellar:testnet:GDQ6OAYCKEAFLFKGWI45PC4Q6HPNFCZBZLIZYTELC3BHQ3WSB6RQEMJT";
const rail = { protocol: "x402", network: "stellar:testnet" };
const policyText = JSON.stringify({ payers: [PAYER], rails: [rail], assets: [{ asset: USDC, decimals: 7, cap: "50000000", reviewAbove: "20000000" }], payees: [STORE] });
const ask = (value: string, extra: Record<string, unknown> = {}) => ({ payer: PAYER, payee: STORE, amount: { value, asset: USDC, decimals: 7 }, rail, ...extra });
const payment = (value: string) => ({ payer: PAYER, payee: STORE, amount: { value, asset: USDC, decimals: 7 }, rail });

let config: EvaluatorConfig;
let reviews: ReviewStore;
let clock: Date;

beforeEach(async () => {
  const seed = crypto.getRandomValues(new Uint8Array(32));
  reviews = memoryReviews();
  clock = new Date("2026-12-18T12:00:00Z");
  config = { policy: parsePolicy(policyText), policyText, seed, key: await publicKeyFromSeed(seed), id: "https://evaluator.test", reviews, now: () => clock };
});

const failure = async (run: Promise<unknown>): Promise<string> => run.then(() => "no error", (e) => (e instanceof CheckError || e instanceof ReviewError ? e.code : String(e)));
const code = (verdict: { body: { checks: { type: string; code?: string }[] } }) => verdict.body.checks.find((c) => c.type === "human.review")?.code;

describe("payments held for the owner", () => {
  it("records a hold, and the owner's approval turns the next question into an allow that supersedes it", async () => {
    const hold = await checkPayment(ask("30000000"), config);
    expect(hold.body.decision).toBe("hold");
    const ref = hold.body.hold!.ref;
    expect(reviews.list()).toMatchObject([{ ref, hold: hold.hash, status: "pending", payee: STORE }]);

    // Asking again changes nothing while the owner has not decided: same hold, no second review.
    const waiting = await checkPayment(ask("30000000", { review: ref }), config);
    expect(waiting.body.decision).toBe("hold");
    expect(waiting.body.hold!.ref).toBe(ref);
    expect(code(waiting)).toBe("REVIEW_PENDING");
    expect(reviews.list()).toHaveLength(1);

    decide(reviews, ref, "approved", clock);
    const allow = await checkPayment(ask("30000000", { review: ref }), config);
    expect(allow.body.decision).toBe("allow");
    expect(allow.body.supersedes).toBe(hold.hash);
    expect(allow.body.checks).toEqual(expect.arrayContaining([{ type: "policy.limits", result: "flag", code: "ABOVE_REVIEW_THRESHOLD" }, { type: "human.review", result: "pass" }]));
    expect((await verifyVerdict(allow, { trustedKeys: [config.key], payment: payment("30000000"), now: clock })).ok).toBe(true);
    expect(reviews.get(ref)!.status).toBe("used");
  });

  it("spends an approval once, even when two questions arrive together", async () => {
    const ref = (await checkPayment(ask("30000000"), config)).body.hold!.ref;
    decide(reviews, ref, "approved", clock);
    const [a, b] = await Promise.all([checkPayment(ask("30000000", { review: ref }), config), checkPayment(ask("30000000", { review: ref }), config)]);
    expect([a.body.decision, b.body.decision].sort()).toEqual(["allow", "block"]);
    const again = await checkPayment(ask("30000000", { review: ref }), config);
    expect(again.body.decision).toBe("block");
    expect(code(again)).toBe("REVIEW_ALREADY_USED");
    expect(again.body.supersedes).toBeUndefined();
  });

  it("blocks after a rejection, with a verdict that supersedes the hold", async () => {
    const hold = await checkPayment(ask("30000000"), config);
    decide(reviews, hold.body.hold!.ref, "rejected", clock);
    const block = await checkPayment(ask("30000000", { review: hold.body.hold!.ref }), config);
    expect(block.body.decision).toBe("block");
    expect(code(block)).toBe("REVIEW_REJECTED");
    expect(block.body.supersedes).toBe(hold.hash);
  });

  it("does not let an approval cover another payment", async () => {
    const ref = (await checkPayment(ask("30000000"), config)).body.hold!.ref;
    decide(reviews, ref, "approved", clock);
    expect(await failure(checkPayment(ask("30000001", { review: ref }), config))).toBe("REVIEW_DIFFERS");
    expect(await failure(checkPayment(ask("30000000", { review: ref, payee: PAYER }), config))).toBe("REVIEW_DIFFERS");
    expect(await failure(checkPayment(ask("30000000", { review: "review-made-up" }), config))).toBe("REVIEW_UNKNOWN");
    expect(await failure(checkPayment(ask("30000000", { review: "../x y" }), config))).toBe("REQUEST_INVALID");
    // None of those spent it.
    expect(reviews.get(ref)!.status).toBe("approved");
  });

  it("keeps blocking what the policy or the offer blocks, approval or not, and leaves the approval unspent", async () => {
    const ref = (await checkPayment(ask("30000000"), config)).body.hold!.ref;
    decide(reviews, ref, "approved", clock);
    const offer = JSON.stringify({ network: "stellar:testnet", asset: USDC.split(":").pop(), amount: "10000000", payTo: STORE.split(":").pop() });
    const mismatch = await checkPayment(ask("30000000", { review: ref, offer }), config);
    expect(mismatch.body.decision).toBe("block");
    expect(mismatch.body.supersedes).toBeUndefined();
    const stricter = { ...config, policy: parsePolicy(policyText.replace("50000000", "25000000")) };
    expect((await checkPayment(ask("30000000", { review: ref }), stricter)).body.decision).toBe("block");
    expect(reviews.get(ref)!.status).toBe("approved");
  });

  it("lets a review lapse after a day", async () => {
    const ref = (await checkPayment(ask("30000000"), config)).body.hold!.ref;
    decide(reviews, ref, "approved", clock);
    clock = new Date("2026-12-19T12:00:01Z");
    const late = await checkPayment(ask("30000000", { review: ref }), config);
    expect(late.body.decision).toBe("block");
    expect(code(late)).toBe("REVIEW_EXPIRED");
  });

  it("decides a review once, and only one that exists", async () => {
    const ref = (await checkPayment(ask("30000000"), config)).body.hold!.ref;
    decide(reviews, ref, "rejected", clock);
    expect(() => decide(reviews, ref, "approved", clock)).toThrow(ReviewError);
    expect(() => decide(reviews, "review-nope", "approved", clock)).toThrow(ReviewError);
  });

  it("refuses a review question when it keeps no reviews, and then a hold is final", async () => {
    const { reviews: _, ...plain } = config;
    const hold = await checkPayment(ask("30000000"), plain);
    expect(hold.body.decision).toBe("hold");
    expect(await failure(checkPayment(ask("30000000", { review: hold.body.hold!.ref }), plain))).toBe("REVIEW_UNSUPPORTED");
  });

  it("shares reviews through a file: what the owner's command writes, the evaluator reads", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kyp-reviews-"));
    try {
      const file = join(dir, "reviews.json");
      const evaluator = { ...config, reviews: fileReviews(file) };
      const ref = (await checkPayment(ask("30000000"), evaluator)).body.hold!.ref;
      const owner = fileReviews(file); // another process, in practice
      expect(owner.list().map((r) => r.ref)).toEqual([ref]);
      decide(owner, ref, "approved", clock);
      expect((await checkPayment(ask("30000000", { review: ref }), evaluator)).body.decision).toBe("allow");
      expect(owner.get(ref)!.status).toBe("used");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
