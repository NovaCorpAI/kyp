import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFacilitatorServer, type FacilitatorLike } from "../src/server.ts";
import { memoryStore, sqliteStore } from "../src/store.ts";

const calls: string[] = [];
const fake: FacilitatorLike = {
  verify: async (payload: { fail?: boolean }) => {
    calls.push("verify");
    if (payload.fail) throw new Error("secret detail of the server");
    return { isValid: false, invalidReason: "KYP_VERDICT_MISSING" };
  },
  settle: async () => {
    calls.push("settle");
    return { success: true, transaction: "abc", network: "stellar:testnet" };
  },
  getSupported: () => ({ kinds: [{ x402Version: 2, scheme: "exact", network: "stellar:testnet" }] }),
};

const body = { x402Version: 2, paymentPayload: { payload: {} }, paymentRequirements: { network: "stellar:testnet" } };

describe("facilitator HTTP server", () => {
  const records: Record<string, unknown>[] = [];
  const server = createFacilitatorServer(fake, { token: "t0ken", maxBodyBytes: 512, log: (r) => records.push(r) });
  let base = "";
  const auth = { authorization: "Bearer t0ken", "content-type": "application/json" };
  const post = (path: string, data: unknown, headers: Record<string, string> = auth) =>
    fetch(base + path, { method: "POST", headers, body: typeof data === "string" ? data : JSON.stringify(data) });

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise((resolve) => server.close(resolve)));

  it("answers /health without a token", async () => {
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it("lists what it supports", async () => {
    const res = await fetch(`${base}/supported`, { headers: auth });
    expect(await res.json()).toEqual(fake.getSupported());
  });

  it("requires the token on every other endpoint", async () => {
    for (const res of [
      await fetch(`${base}/supported`),
      await post("/verify", body, { authorization: "Bearer wrong" }),
      await post("/settle", body, {}),
    ]) {
      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ code: "KYP_HTTP_UNAUTHORIZED" });
    }
    expect(calls).toEqual([]);
  });

  it("returns a refused payment as a normal answer with its code", async () => {
    const res = await post("/verify", body);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ isValid: false, invalidReason: "KYP_VERDICT_MISSING" });
    expect(records.at(-1)).toMatchObject({ path: "/verify", status: 200, isValid: false, reason: "KYP_VERDICT_MISSING" });
  });

  it("settles and logs the transaction with the trace id of the response", async () => {
    const res = await post("/settle", body);
    expect(await res.json()).toMatchObject({ success: true, transaction: "abc" });
    expect(records.at(-1)).toMatchObject({ traceId: res.headers.get("x-trace-id"), transaction: "abc" });
  });

  it("rejects bodies it cannot process, with a code and a hint", async () => {
    const cases: [unknown, number, string][] = [
      ["{not json", 400, "KYP_HTTP_BAD_REQUEST"],
      [{ paymentPayload: {} }, 400, "KYP_HTTP_BAD_REQUEST"],
      [{ paymentPayload: {}, paymentRequirements: {} }, 400, "KYP_HTTP_BAD_REQUEST"],
      [{ ...body, padding: "x".repeat(600) }, 413, "KYP_HTTP_TOO_LARGE"],
    ];
    for (const [data, status, code] of cases) {
      const res = await post("/verify", data);
      expect(res.status).toBe(status);
      const error = (await res.json()) as Record<string, unknown>;
      expect(error.code).toBe(code);
      expect(typeof error.message).toBe("string");
      expect(typeof error.hint).toBe("string");
    }
  });

  it("rejects unknown paths and wrong methods", async () => {
    expect((await fetch(`${base}/nope`, { headers: auth })).status).toBe(404);
    expect((await fetch(`${base}/verify`, { headers: auth })).status).toBe(405);
  });

  it("does not echo an unexpected error to the caller", async () => {
    const res = await post("/verify", { ...body, paymentPayload: { fail: true } });
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).toContain("KYP_HTTP_INTERNAL");
    expect(text).not.toContain("secret detail");
    expect(records.at(-1)).toMatchObject({ detail: "secret detail of the server" });
  });
});

describe("settled stores", () => {
  it("memory store separates evaluators", () => {
    const store = memoryStore();
    store.add("id-1", "key-a");
    expect(store.has("id-1", "key-a")).toBe(true);
    expect(store.has("id-1", "key-b")).toBe(false);
  });

  it("sqlite store keeps settled ids across restarts", () => {
    const dir = mkdtempSync(join(tmpdir(), "kyp-store-"));
    const path = join(dir, "settled.db");
    try {
      const first = sqliteStore(path);
      first.add("id-1", "key-a");
      first.add("id-1", "key-a");
      first.close();
      const second = sqliteStore(path);
      expect(second.has("id-1", "key-a")).toBe(true);
      expect(second.has("id-2", "key-a")).toBe(false);
      expect(second.has("id-1", "key-b")).toBe(false);
      second.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
