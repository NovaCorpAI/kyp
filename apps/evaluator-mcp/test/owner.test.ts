import { createHmac } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { publicKeyFromSeed } from "kyp-protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkPayment, type EvaluatorConfig } from "../src/check.ts";
import { holdWebhook, newOwnerToken, ownerConsole } from "../src/owner.ts";
import { parsePolicy } from "../src/policy.ts";
import { memoryReviews, type Review, type ReviewStore } from "../src/reviews.ts";

const USDC = "stellar:testnet/sep41:CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const PAYER = "stellar:testnet:CBKNBZEI5VNJAJNARNRXI7RX6GKBGSF7NWLZTXBKAGDYAHCC27PH7OSL";
const STORE = "stellar:testnet:GDQ6OAYCKEAFLFKGWI45PC4Q6HPNFCZBZLIZYTELC3BHQ3WSB6RQEMJT";
const rail = { protocol: "x402", network: "stellar:testnet" };
const policyText = JSON.stringify({ payers: [PAYER], rails: [rail], assets: [{ asset: USDC, decimals: 7, cap: "50000000", reviewAbove: "20000000" }], payees: [STORE] });
const ask = (value: string, extra: Record<string, unknown> = {}) => ({ payer: PAYER, payee: STORE, amount: { value, asset: USDC, decimals: 7 }, rail, ...extra });

let config: EvaluatorConfig;
let reviews: ReviewStore;
let server: Server;
let base: string;
const token = newOwnerToken();
const events: Record<string, unknown>[] = [];

beforeEach(async () => {
  const seed = crypto.getRandomValues(new Uint8Array(32));
  reviews = memoryReviews();
  events.length = 0;
  config = { policy: parsePolicy(policyText), policyText, seed, key: await publicKeyFromSeed(seed), id: "https://evaluator.test", reviews };
  server = createServer(ownerConsole(reviews, { token, log: (event) => void events.push(event) }));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(() => new Promise<void>((done) => void server.close(() => done())));

const call = (path: string, init: RequestInit = {}, auth: string | null = token) =>
  fetch(`${base}${path}`, { ...init, headers: { ...(auth !== null && { authorization: `Bearer ${auth}` }), ...init.headers } });
const hold = async (): Promise<string> => (await checkPayment(ask("30000000"), config)).body.hold!.ref;

describe("the owner's page", () => {
  it("lists what is waiting and an approval there turns the agent's next question into an allow", async () => {
    const ref = await hold();
    const listed = (await (await call("/reviews")).json()) as { reviews: Review[] };
    expect(listed.reviews).toMatchObject([{ ref, status: "pending", payee: STORE, amount: { value: "30000000" } }]);

    const approved = await call(`/reviews/${ref}/approve`, { method: "POST" });
    expect(approved.status).toBe(200);
    expect(((await approved.json()) as { review: Review }).review.status).toBe("approved");
    expect(events).toContainEqual({ process: "evaluator-mcp", event: "review.decided", ref, status: "approved", door: "page" });

    expect(((await (await call("/reviews")).json()) as { reviews: Review[] }).reviews).toEqual([]);
    expect((await checkPayment(ask("30000000", { review: ref }), config)).body.decision).toBe("allow");
  });

  it("a rejection there turns the next question into a block", async () => {
    const ref = await hold();
    expect((await call(`/reviews/${ref}/reject`, { method: "POST" })).status).toBe(200);
    const verdict = await checkPayment(ask("30000000", { review: ref }), config);
    expect(verdict.body.decision).toBe("block");
    expect(verdict.body.checks).toContainEqual({ type: "human.review", result: "fail", code: "REVIEW_REJECTED" });
  });

  it("decides nothing without the token, with a wrong one, or with the token in the address", async () => {
    const ref = await hold();
    for (const auth of [null, "wrong", `${token}x`]) {
      const refused = await call(`/reviews/${ref}/approve`, { method: "POST" }, auth);
      expect(refused.status).toBe(401);
      expect(await refused.json()).toMatchObject({ code: "OWNER_TOKEN_REQUIRED" });
      expect((await call("/reviews", {}, auth)).status).toBe(401);
    }
    expect((await call(`/reviews/${ref}/approve?token=${token}`, { method: "POST" }, null)).status).toBe(401);
    expect(reviews.get(ref)!.status).toBe("pending");
  });

  it("refuses a request addressed to any name but the loopback interface", async () => {
    const ref = await hold();
    const { port } = server.address() as AddressInfo;
    // What a rebinding page sends: the right address, somebody else's name.
    const status = await new Promise<number>((done, failed) => {
      import("node:http").then(({ request }) =>
        request({ host: "127.0.0.1", port, path: `/reviews/${ref}/approve`, method: "POST", headers: { host: "evil.example", authorization: `Bearer ${token}` } }, (res) => {
          res.resume();
          done(res.statusCode ?? 0);
        })
          .on("error", failed)
          .end(),
      );
    });
    expect(status).toBe(403);
    expect(reviews.get(ref)!.status).toBe("pending");
  });

  it("decides once and names what it does not know", async () => {
    const ref = await hold();
    await call(`/reviews/${ref}/approve`, { method: "POST" });
    const again = await call(`/reviews/${ref}/reject`, { method: "POST" });
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ code: "REVIEW_NOT_PENDING" });
    expect((await call("/reviews/review-missing/approve", { method: "POST" })).status).toBe(404);
    expect((await call(`/reviews/${ref}/approve`)).status).toBe(405);
    expect((await call("/elsewhere")).status).toBe(404);
  });

  it("serves a page with no payment data and no token in it, locked to its own scripts", async () => {
    await hold();
    const page = await call("/", {}, null);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).not.toContain(token);
    expect(html).not.toContain(STORE);
    expect(page.headers.get("content-security-policy")).toMatch(/default-src 'none'.*script-src 'nonce-/);
    expect(html).not.toContain("{{nonce}}");
  });
});

describe("the hold webhook", () => {
  const sent: { url: string; headers: Record<string, string>; body: string }[] = [];
  const capture = (status = 200): typeof fetch =>
    (async (url: string | URL | Request, init?: RequestInit) => {
      sent.push({ url: String(url), headers: init!.headers as Record<string, string>, body: init!.body as string });
      return new Response(null, { status });
    }) as typeof fetch;
  beforeEach(() => void (sent.length = 0));
  const settled = () => new Promise((done) => setTimeout(done, 0));

  it("is called once when a payment is held, signed, and never for an allow or a repeated question", async () => {
    config.onHold = holdWebhook("https://hooks.test/kyp", { secret: "s3", fetch: capture() });
    await checkPayment(ask("10000000"), config);
    const verdict = await checkPayment(ask("30000000"), config);
    await checkPayment(ask("30000000", { review: verdict.body.hold!.ref }), config);
    await settled();
    expect(sent).toHaveLength(1);
    const { url, headers, body } = sent[0]!;
    expect(url).toBe("https://hooks.test/kyp");
    expect(JSON.parse(body)).toEqual({ event: "payment.held", ref: verdict.body.hold!.ref, hold: verdict.hash, payer: PAYER, payee: STORE, amount: { value: "30000000", asset: USDC, decimals: 7 }, rail, openedAt: verdict.body.issuedAt });
    expect(headers["x-kyp-signature"]).toBe(`sha256=${createHmac("sha256", "s3").update(body).digest("hex")}`);
  });

  it("a failing endpoint changes nothing: the hold is issued and recorded, and the failure is logged", async () => {
    const log: Record<string, unknown>[] = [];
    const down = (async () => {
      throw new Error("connection refused");
    }) as unknown as typeof fetch;
    config.onHold = holdWebhook("https://hooks.test/kyp", { fetch: down, log: (event) => void log.push(event) });
    const verdict = await checkPayment(ask("30000000"), config);
    await settled();
    expect(verdict.body.decision).toBe("hold");
    expect(reviews.list()).toHaveLength(1);
    expect(log).toContainEqual({ process: "evaluator-mcp", event: "review.webhook_failed", ref: verdict.body.hold!.ref, reason: "connection refused" });

    config.onHold = holdWebhook("https://hooks.test/kyp", { fetch: capture(500), log: (event) => void log.push(event) });
    const second = await checkPayment(ask("30000001"), config);
    await settled();
    expect(log).toContainEqual({ process: "evaluator-mcp", event: "review.webhook_failed", ref: second.body.hold!.ref, reason: "status 500" });
  });
});
