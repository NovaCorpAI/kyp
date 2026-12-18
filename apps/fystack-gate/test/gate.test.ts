import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { newVerdictId, publicKeyFromSeed, sha256Hex, signVerdict, type Verdict, type VerdictBody } from "kyp-protocol";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createGate, createHandler, FystackError, toDecimal, type Gate, type WalletClient } from "../src/index.ts";

const NETWORK = "stellar:testnet";
const XLM = `${NETWORK}/slip44:148`;
const XLM_FYSTACK = "c3f7a0b2-4d8e-4f26-8b3c-9e5d2f7a1b66";
const WALLET_ID = "cc51a51f-6005-43e7-bd4e-7def013319fd";
const WITHDRAWAL_ID = "f56bcb5f-a61a-4cbc-8690-ec370164a2ca";
const wallet = "GANPEXAIKBYS77PV4YIMGSJABSPYE4F6Z4LYMWKH37FQIACDUVBSYU2Y";
const store = "GDQ6OAYCKEAFLFKGWI45PC4Q6HPNFCZBZLIZYTELC3BHQ3WSB6RQEMJT";
const other = "GAIH3ULLFQ4DGSECF2AR555KZ4KNDGEKN4AFI4SU2M7B43MGK3QJZNSR";
const seed = crypto.getRandomValues(new Uint8Array(32));
const strangerSeed = crypto.getRandomValues(new Uint8Array(32));
let evaluatorKey: string;

async function verdict(change: Partial<VerdictBody> = {}, signer = seed): Promise<Verdict> {
  const now = Date.now();
  return signVerdict(
    {
      v: "kyp-verdict-0",
      id: newVerdictId(),
      issuedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 300_000).toISOString(),
      decision: "allow",
      level: 0,
      checks: [{ type: "policy.limits", result: "pass" }],
      evaluator: { id: "urn:kyp:evaluator:test", alg: "ed25519", key: await publicKeyFromSeed(signer) },
      payer: `${NETWORK}:${wallet}`,
      payee: { account: `${NETWORK}:${store}` },
      amount: { value: "10000000", asset: XLM, decimals: 7 },
      rail: { protocol: "stellar", network: NETWORK },
      policyHash: await sha256Hex("policy"),
      ...change,
    },
    signer,
  );
}

type Request = Parameters<WalletClient["request"]>[0];
let requests: Request[];
let failWith: FystackError | undefined;
let gate: Gate;

beforeAll(async () => {
  evaluatorKey = await publicKeyFromSeed(seed);
});

beforeEach(() => {
  requests = [];
  failWith = undefined;
  gate = createGate({
    trustedKeys: [evaluatorKey],
    network: NETWORK,
    payer: wallet,
    walletId: WALLET_ID,
    assets: { [XLM]: { fystackId: XLM_FYSTACK, decimals: 7 } },
    wallet: {
      request: async (input) => {
        if (failWith) throw failWith;
        requests.push(input);
        return { id: WITHDRAWAL_ID, status: "PENDING_APPROVAL", autoApproved: false };
      },
      status: async (_wallet, id) => ({ id, status: "SUCCESS", autoApproved: false, txHash: "ab".repeat(32) }),
    },
  });
});

const code = async (input: unknown): Promise<string> => {
  const result = await gate.pay(input);
  return result.ok ? "PAID" : result.error.code;
};

describe("toDecimal", () => {
  it("is exact", () => {
    expect(toDecimal(10_000_000n, 7)).toBe("1");
    expect(toDecimal(1n, 7)).toBe("0.0000001");
    expect(toDecimal(12_345_000n, 7)).toBe("1.2345");
    expect(toDecimal(5n, 0)).toBe("5");
  });
});

describe("pay", () => {
  it("asks the wallet for exactly what an allow verdict describes", async () => {
    const v = await verdict();
    const result = await gate.pay(v);
    expect(result).toEqual({ ok: true, value: { verdict: v.hash, withdrawal: { id: WITHDRAWAL_ID, status: "PENDING_APPROVAL", autoApproved: false } } });
    expect(requests).toEqual([{ walletId: WALLET_ID, assetId: XLM_FYSTACK, amount: "1", recipient: store, idempotency: v.hash }]);
  });

  it("answers a repeated verdict with the same withdrawal and no second request", async () => {
    const v = await verdict();
    const [first, second] = await Promise.all([gate.pay(v), gate.pay(v)]);
    const third = await gate.pay(v);
    expect(second).toEqual(first);
    expect(third).toEqual(first);
    expect(requests).toHaveLength(1);
  });

  it("refuses anything that is not a verdict", async () => {
    expect(await code(undefined)).not.toBe("PAID");
    expect(await code({ to: store, amount: "1" })).not.toBe("PAID");
    expect(requests).toHaveLength(0);
  });

  it("refuses a verdict whose payee or amount was changed after signing", async () => {
    const v = await verdict();
    const moved = { ...v, body: { ...v.body, payee: { account: `${NETWORK}:${other}` } } };
    const raised = { ...v, body: { ...v.body, amount: { ...v.body.amount, value: "990000000" } } };
    expect(await code(moved)).toBe("KYP_HASH_MISMATCH");
    expect(await code(raised)).toBe("KYP_HASH_MISMATCH");
    expect(requests).toHaveLength(0);
  });

  it("refuses a verdict from an evaluator the owner did not list", async () => {
    expect(await code(await verdict({}, strangerSeed))).toBe("KYP_UNTRUSTED_EVALUATOR");
    expect(requests).toHaveLength(0);
  });

  it("refuses block and hold verdicts", async () => {
    expect(await code(await verdict({ decision: "block" }))).not.toBe("PAID");
    expect(await code(await verdict({ decision: "hold", hold: { route: "human", ref: "r-1" } }))).not.toBe("PAID");
    expect(await code(await verdict({ decision: "hold", hold: { route: "escrow", ref: "r-2", account: `${NETWORK}:${other}` } }))).toBe("KYP_HOLD_ESCROW_UNSUPPORTED");
    expect(requests).toHaveLength(0);
  });

  it("refuses a verdict about another wallet, another network or an expired one", async () => {
    expect(await code(await verdict({ payer: `${NETWORK}:${other}` }))).not.toBe("PAID");
    expect(await code(await verdict({ rail: { protocol: "stellar", network: "stellar:pubnet" } }))).not.toBe("PAID");
    expect(await code(await verdict({ issuedAt: new Date(Date.now() - 900_000).toISOString(), expiresAt: new Date(Date.now() - 600_000).toISOString() }))).not.toBe("PAID");
    expect(requests).toHaveLength(0);
  });

  it("refuses an asset the wallet is not configured to pay", async () => {
    expect(await code(await verdict({ amount: { value: "10000000", asset: `${NETWORK}/asset:USDC-${other}`, decimals: 7 } }))).toBe("ASSET_NOT_CONFIGURED");
    expect(await code(await verdict({ amount: { value: "10000000", asset: XLM, decimals: 6 } }))).toBe("ASSET_NOT_CONFIGURED");
    expect(requests).toHaveLength(0);
  });

  it("refuses a payee that is not an account on the wallet's network", async () => {
    expect(await code(await verdict({ payee: { account: "stellar:pubnet:" + store } }))).toBe("PAYEE_UNSUPPORTED");
    expect(await code(await verdict({ payee: { account: `${NETWORK}:not-an-account` } }))).toBe("PAYEE_UNSUPPORTED");
    expect(requests).toHaveLength(0);
  });

  it("refuses a second verdict that reuses an id already paid", async () => {
    const id = newVerdictId();
    expect(await code(await verdict({ id }))).toBe("PAID");
    expect(await code(await verdict({ id, amount: { value: "20000000", asset: XLM, decimals: 7 } }))).not.toBe("PAID");
    expect(requests).toHaveLength(1);
  });

  it("passes Fystack's rate limit on with Retry-After, and lets the same verdict be retried", async () => {
    const v = await verdict();
    failWith = new FystackError("FYSTACK_RATE_LIMITED", "Fystack answered 429", "retry", 7);
    expect(await gate.pay(v)).toMatchObject({ ok: false, status: 429, retryAfter: 7, error: { code: "FYSTACK_RATE_LIMITED" } });
    failWith = new FystackError("FYSTACK_DENIED", "Fystack answered 403", "policy");
    expect(await gate.pay(v)).toMatchObject({ ok: false, status: 403 });
    failWith = undefined;
    expect(await code(v)).toBe("PAID");
    expect(requests).toHaveLength(1);
  });
});

describe("http", () => {
  let server: Server;
  let url: string;

  beforeAll(async () => {
    server = createServer((req, res) => void createHandler(gate)(req, res));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => void server.close());

  const post = (body: string): Promise<Response> => fetch(`${url}/pay`, { method: "POST", body });

  it("pays over POST /pay and reads the withdrawal back", async () => {
    const v = await verdict();
    const response = await post(JSON.stringify({ verdict: v }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ verdict: v.hash, withdrawal: { id: WITHDRAWAL_ID } });
    const status = await fetch(`${url}/withdrawals/${WITHDRAWAL_ID}`);
    expect(await status.json()).toMatchObject({ status: "SUCCESS", txHash: "ab".repeat(32) });
  });

  it("answers every refusal with code, message and hint", async () => {
    for (const response of [await post("not json"), await post("{}"), await post("null"), await fetch(`${url}/other`), await fetch(`${url}/withdrawals/..%2Fwallets`)]) {
      expect(response.status).toBeGreaterThanOrEqual(400);
      const error = (await response.json()) as Record<string, unknown>;
      expect(Object.keys(error).sort()).toEqual(["code", "hint", "message"]);
    }
    expect(requests).toHaveLength(0);
  });

  it("sets Retry-After on a 429", async () => {
    failWith = new FystackError("FYSTACK_RATE_LIMITED", "Fystack answered 429", "retry", 12);
    const response = await post(JSON.stringify({ verdict: await verdict() }));
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("12");
  });
});
