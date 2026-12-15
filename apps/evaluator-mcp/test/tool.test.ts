import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { publicKeyFromSeed, sha256Hex, verifyVerdict, type Verdict } from "kyp-protocol";
import { beforeAll, describe, expect, it } from "vitest";
import { CheckError, checkPayment, type EvaluatorConfig } from "../src/check.ts";
import { parsePolicy } from "../src/policy.ts";
import { createEvaluatorServer, TOOL_NAME } from "../src/server.ts";

const USDC = "stellar:testnet/sep41:CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const PAYER = "stellar:testnet:CBKNBZEI5VNJAJNARNRXI7RX6GKBGSF7NWLZTXBKAGDYAHCC27PH7OSL";
const STORE = "stellar:testnet:GDQ6OAYCKEAFLFKGWI45PC4Q6HPNFCZBZLIZYTELC3BHQ3WSB6RQEMJT";
const rail = { protocol: "x402", network: "stellar:testnet" };
const policyText = JSON.stringify({ payers: [PAYER], rails: [rail], assets: [{ asset: USDC, decimals: 7, cap: "50000000", reviewAbove: "20000000" }], payees: [STORE] });
const ask = (value: string, extra: Record<string, unknown> = {}) => ({ payer: PAYER, payee: STORE, amount: { value, asset: USDC, decimals: 7 }, rail, ...extra });

let config: EvaluatorConfig;
let client: Client;
const logged: Record<string, unknown>[] = [];

beforeAll(async () => {
  const seed = crypto.getRandomValues(new Uint8Array(32));
  config = { policy: parsePolicy(policyText), policyText, seed, key: await publicKeyFromSeed(seed), id: "https://evaluator.test", log: (e) => logged.push(e) };
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createEvaluatorServer(config).connect(serverSide);
  client = new Client({ name: "test-agent", version: "0.0.0" });
  await client.connect(clientSide);
});

const call = async (args: Record<string, unknown>) => {
  const result = await client.callTool({ name: TOOL_NAME, arguments: args });
  const text = (result.content as { type: string; text: string }[])[0]!.text;
  return { isError: result.isError === true, body: JSON.parse(text) as Record<string, unknown>, structured: result.structuredContent as Record<string, unknown> | undefined };
};

describe("kyp_check_payment over MCP", () => {
  it("is the only tool, under the name the specification gives it", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["kyp_check_payment"]);
    expect(tools[0]!.inputSchema.required).toEqual(expect.arrayContaining(["payer", "payee", "amount", "rail"]));
  });

  it("returns an allow verdict that a relying party verifies for that exact payment", async () => {
    const offer = JSON.stringify({ x402Version: 2, accepts: [{ scheme: "exact", network: "stellar:testnet", asset: USDC.split(":").pop(), amount: "10000000", payTo: STORE.split(":").pop() }] });
    const { isError, body, structured } = await call(ask("10000000", { offer, context: "buy coffee for the office" }));
    expect(isError).toBe(false);
    expect(body.decision).toBe("allow");
    expect(structured?.verdict).toEqual(body.verdict);
    const verdict = body.verdict as Verdict;
    const payment = { payer: PAYER, payee: STORE, amount: { value: "10000000", asset: USDC, decimals: 7 }, rail };
    expect((await verifyVerdict(verdict, { trustedKeys: [config.key], payment, offer })).ok).toBe(true);
    expect(verdict.body.policyHash).toBe(await sha256Hex(policyText));
    // The same verdict does not cover one unit more, another payee, or another offer.
    expect((await verifyVerdict(verdict, { trustedKeys: [config.key], payment: { ...payment, amount: { ...payment.amount, value: "10000001" } } })).ok).toBe(false);
    expect((await verifyVerdict(verdict, { trustedKeys: [config.key], payment: { ...payment, payee: PAYER } })).ok).toBe(false);
    expect((await verifyVerdict(verdict, { trustedKeys: [config.key], payment, offer: `${offer} ` })).ok).toBe(false);
    // And an evaluator the relying party does not trust is not believed.
    expect((await verifyVerdict(verdict, { trustedKeys: ["AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="], payment })).ok).toBe(false);
  });

  it("blocks a payment that differs from the offer it came with, or whose offer it cannot read", async () => {
    const requirement = { scheme: "exact", network: "stellar:testnet", asset: USDC.split(":").pop(), amount: "10000000", payTo: STORE.split(":").pop() };
    const cases: [string, string][] = [
      [JSON.stringify({ ...requirement, amount: "9000000" }), "PAYMENT_DIFFERS_FROM_OFFER"],
      [JSON.stringify({ ...requirement, payTo: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF" }), "PAYMENT_DIFFERS_FROM_OFFER"],
      [JSON.stringify({ ...requirement, network: "stellar:pubnet" }), "PAYMENT_DIFFERS_FROM_OFFER"],
      ["price: one dollar", "OFFER_UNREADABLE"],
    ];
    for (const [offer, code] of cases) {
      const verdict = (await call(ask("10000000", { offer }))).body.verdict as Verdict;
      expect(verdict.body.decision).toBe("block");
      expect(verdict.body.checks).toContainEqual({ type: "offer.match", result: "fail", code });
    }
    // A single requirement, not wrapped in PaymentRequired, is read too.
    expect(((await call(ask("10000000", { offer: JSON.stringify(requirement) }))).body.verdict as Verdict).body.decision).toBe("allow");
  });

  it("holds for a person above the review threshold, and that verdict authorizes nothing", async () => {
    const { body } = await call(ask("30000000"));
    const verdict = body.verdict as Verdict;
    expect(verdict.body.decision).toBe("hold");
    expect(verdict.body.hold?.route).toBe("human");
    const checked = await verifyVerdict(verdict, { trustedKeys: [config.key], payment: { payer: PAYER, payee: STORE, amount: { value: "30000000", asset: USDC, decimals: 7 }, rail } });
    expect(checked).toMatchObject({ ok: false, error: { code: "KYP_HOLD_PENDING" } });
  });

  it("blocks above the cap with a signed verdict that names the failed check", async () => {
    const { isError, body } = await call(ask("80000000"));
    expect(isError).toBe(false);
    const verdict = body.verdict as Verdict;
    expect(verdict.body.decision).toBe("block");
    expect(verdict.body.checks).toContainEqual({ type: "policy.limits", result: "fail", code: "ABOVE_PAYMENT_CAP" });
    const checked = await verifyVerdict(verdict, { trustedKeys: [config.key], payment: { payer: PAYER, payee: STORE, amount: { value: "80000000", asset: USDC, decimals: 7 }, rail } });
    expect(checked).toMatchObject({ ok: false, error: { code: "KYP_BLOCKED" } });
  });

  it("gives no verdict for a payer it does not serve, with a typed error", async () => {
    const { isError, body } = await call(ask("10000000", { payer: "stellar:testnet:CSOMEONEELSE" }));
    expect(isError).toBe(true);
    expect(body).toMatchObject({ code: "PAYER_NOT_SERVED" });
    expect(body.hint).toBeTruthy();
    expect(body.verdict).toBeUndefined();
  });

  it("refuses a fractional or negative amount", async () => {
    for (const value of ["1.5", "-1", "1e3", ""]) {
      await expect(checkPayment(ask(value), config)).rejects.toBeInstanceOf(CheckError);
    }
  });

  it("logs the task context by hash only", async () => {
    logged.length = 0;
    await call(ask("10000000", { context: "a private task description" }));
    expect(logged).toHaveLength(1);
    expect(JSON.stringify(logged[0])).not.toContain("private task");
    expect(logged[0]!.contextHash).toBe(await sha256Hex("a private task description"));
  });

  it("never signs two verdicts with the same id", async () => {
    const a = (await call(ask("10000000"))).body.verdict as Verdict;
    const b = (await call(ask("10000000"))).body.verdict as Verdict;
    expect(a.body.id).not.toBe(b.body.id);
  });
});
