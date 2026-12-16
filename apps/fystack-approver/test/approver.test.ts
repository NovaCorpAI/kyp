import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Account, Asset, BASE_FEE, Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { decodeJwt, jwtVerify, SignJWT } from "jose";
import { newVerdictId, publicKeyFromSeed, sha256Hex, signVerdict, type Verdict, type VerdictBody } from "kyp-protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApprover, createHandler, type Approver } from "../src/index.ts";

const NETWORK = "stellar:testnet";
const USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const USDC = `${NETWORK}/asset:USDC-${USDC_ISSUER}`;
const wallet = Keypair.random().publicKey();
const store = Keypair.random().publicKey();
const escrow = Keypair.random().publicKey();
const seed = crypto.getRandomValues(new Uint8Array(32));
let evaluatorKey: string;

const cosigner = generateKeyPairSync("rsa", { modulusLength: 2048 });
const server = generateKeyPairSync("rsa", { modulusLength: 2048 });
const stranger = generateKeyPairSync("rsa", { modulusLength: 2048 });

function payment(to: string, amount: string, extra = false) {
  const builder = new TransactionBuilder(new Account(wallet, "1"), { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.payment({ destination: to, asset: new Asset("USDC", USDC_ISSUER), amount }))
    .setTimeout(300);
  if (extra) builder.addOperation(Operation.payment({ destination: escrow, asset: Asset.native(), amount: "1" }));
  return builder.build();
}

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
      amount: { value: "10000000", asset: USDC, decimals: 7 },
      rail: { protocol: "stellar", network: NETWORK },
      policyHash: await sha256Hex("policy"),
      ...change,
    },
    signer,
  );
}

function signRequest(tx: ReturnType<typeof payment>, change: Record<string, unknown> = {}) {
  return {
    request_id: crypto.randomUUID(),
    operation: "SIGN",
    protocol: "EdDSA",
    key_id: "key-1",
    signing_input: b64(tx.hash()),
    signing_context: { version: 1, tx: { raw: tx.toXDR() } },
    ...change,
  };
}

const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");
const reason = (decision: { action: string; reason?: string }) => `${decision.action} ${decision.reason ?? ""}`;

describe("approver", () => {
  let approver: Approver;
  beforeAll(async () => {
    evaluatorKey = await publicKeyFromSeed(seed);
  });
  const fresh = (): Approver => (approver = createApprover({ trustedKeys: [evaluatorKey], network: NETWORK }));

  it("answers a ping without running policy", async () => {
    expect(await fresh().decide({ request_id: "p", operation: "PING" })).toEqual({ action: "pong" });
  });

  it("approves a payment an allow verdict covers", async () => {
    fresh();
    expect(approver.present(await verdict()).ok).toBe(true);
    expect(await approver.decide(signRequest(payment(store, "1")))).toEqual({ action: "approve" });
  });

  it("accepts the envelope as hex and the signature payload as signing input", async () => {
    fresh();
    approver.present(await verdict());
    const tx = payment(store, "1");
    const request = signRequest(tx, {
      signing_input: b64(tx.signatureBase()),
      signing_context: { tx: { raw: `0x${Buffer.from(tx.toXDR(), "base64").toString("hex")}` } },
    });
    expect(await approver.decide(request)).toEqual({ action: "approve" });
  });

  it("rejects when no verdict was presented", async () => {
    expect(reason(await fresh().decide(signRequest(payment(store, "1"))))).toMatch(/^reject VERDICT_MISSING/);
  });

  it("rejects another amount, and another destination", async () => {
    fresh();
    approver.present(await verdict());
    expect(reason(await approver.decide(signRequest(payment(store, "1.0000001"))))).toMatch(/^reject VERDICT_MISSING/);
    expect(reason(await approver.decide(signRequest(payment(escrow, "1"))))).toMatch(/^reject KYP_PAYMENT_MISMATCH/);
  });

  it("rejects a verdict issued for another rail", async () => {
    fresh();
    approver.present(await verdict({ rail: { protocol: "x402", network: NETWORK } }));
    expect(reason(await approver.decide(signRequest(payment(store, "1"))))).toMatch(/^reject KYP_PAYMENT_MISMATCH/);
  });

  it("rejects a block, and a hold that waits for a person", async () => {
    fresh();
    approver.present(await verdict({ decision: "block", checks: [{ type: "policy.limits", result: "fail", code: "ABOVE_PAYMENT_CAP" }] }));
    expect(reason(await approver.decide(signRequest(payment(store, "1"))))).toMatch(/^reject KYP_BLOCKED/);
    fresh();
    approver.present(await verdict({ decision: "hold", checks: [{ type: "policy.limits", result: "flag", code: "ABOVE_REVIEW_THRESHOLD" }], hold: { route: "human", ref: "r1" } }));
    expect(reason(await approver.decide(signRequest(payment(store, "1"))))).toMatch(/^reject KYP_HOLD_PENDING/);
  });

  it("lets a held payment move to the escrow account only", async () => {
    fresh();
    approver.present(
      await verdict({ decision: "hold", checks: [{ type: "policy.limits", result: "flag", code: "ABOVE_REVIEW_THRESHOLD" }], hold: { route: "escrow", ref: "r2", account: `${NETWORK}:${escrow}` } }),
    );
    expect(reason(await approver.decide(signRequest(payment(store, "1"))))).toMatch(/^reject KYP_PAYMENT_MISMATCH/);
    expect(await approver.decide(signRequest(payment(escrow, "1")))).toEqual({ action: "approve" });
  });

  it("rejects when the bytes to sign are not the described transaction", async () => {
    fresh();
    approver.present(await verdict());
    const request = signRequest(payment(store, "1"), { signing_input: b64(payment(escrow, "1").hash()) });
    expect(reason(await approver.decide(request))).toMatch(/^reject TRANSACTION_NOT_SIGNED_BYTES/);
  });

  it("rejects a transaction with more than one operation, and one it cannot see", async () => {
    fresh();
    approver.present(await verdict());
    expect(reason(await approver.decide(signRequest(payment(store, "1", true))))).toMatch(/^reject TRANSACTION_UNSUPPORTED/);
    expect(reason(await approver.decide(signRequest(payment(store, "1"), { signing_context: {} })))).toMatch(/^reject TRANSACTION_NOT_PROVIDED/);
    expect(reason(await approver.decide(signRequest(payment(store, "1"), { signing_context: { tx: { raw: "not a transaction" } } })))).toMatch(/^reject TRANSACTION_UNREADABLE/);
    expect(reason(await approver.decide(signRequest(payment(store, "1"), { protocol: "ECDSA" })))).toMatch(/^reject PROTOCOL_UNSUPPORTED/);
  });

  it("uses a verdict once, and repeats its answer to a retried request", async () => {
    fresh();
    approver.present(await verdict());
    const first = signRequest(payment(store, "1"));
    expect(await approver.decide(first)).toEqual({ action: "approve" });
    expect(await approver.decide(first)).toEqual({ action: "approve" });
    expect(reason(await approver.decide(signRequest(payment(store, "1"))))).toMatch(/^reject KYP_REPLAYED/);
  });

  it("rejects an expired verdict", async () => {
    let clock = new Date();
    approver = createApprover({ trustedKeys: [evaluatorKey], network: NETWORK, now: () => clock });
    approver.present(await verdict());
    clock = new Date(Date.now() + 10 * 60_000);
    expect(reason(await approver.decide(signRequest(payment(store, "1"))))).toMatch(/^reject VERDICT_MISSING/);
  });

  it("refuses a verdict from an evaluator it does not trust, and a malformed one", async () => {
    fresh();
    const other = await verdict({}, crypto.getRandomValues(new Uint8Array(32)));
    expect(approver.present(other)).toMatchObject({ ok: false, error: { code: "KYP_UNTRUSTED_EVALUATOR" } });
    expect(approver.present({ nope: true })).toMatchObject({ ok: false, error: { code: "KYP_MALFORMED" } });
  });

  it("rejects a verdict whose signature was tampered with", async () => {
    fresh();
    const good = await verdict();
    const forged = await verdict({ amount: { value: "10000000", asset: USDC, decimals: 7 } });
    approver.present({ ...good, signature: forged.signature });
    expect(reason(await approver.decide(signRequest(payment(store, "1"))))).toMatch(/^reject KYP_BAD_SIGNATURE/);
  });

  it("keeps wallet creation and committee changes off unless turned on", async () => {
    fresh();
    expect(reason(await approver.decide({ request_id: "k", operation: "KEYGEN" }))).toMatch(/^reject KEYGEN_NOT_ALLOWED/);
    expect(reason(await approver.decide({ request_id: "r", operation: "RESHARE" }))).toMatch(/^reject RESHARE_NOT_ALLOWED/);
    expect(reason(await approver.decide({ request_id: "x", operation: "EXPORT" }))).toMatch(/^reject OPERATION_UNKNOWN/);
    const open = createApprover({ trustedKeys: [evaluatorKey], network: NETWORK, allowKeygen: true });
    expect(await open.decide({ request_id: "k", operation: "KEYGEN" })).toEqual({ action: "approve" });
  });
});

describe("callback over HTTP", () => {
  let http: Server;
  let url: string;
  let approver: Approver;

  const jwt = (claims: Record<string, unknown>, key: KeyObject = cosigner.privateKey, expires = "30s") =>
    new SignJWT(claims).setProtectedHeader({ alg: "RS256", typ: "JWT" }).setIssuedAt().setExpirationTime(expires).sign(key);
  const call = (token: string) => fetch(`${url}/cosigner/approve`, { method: "POST", headers: { "content-type": "application/jwt" }, body: token });

  beforeAll(async () => {
    approver = createApprover({ trustedKeys: [await publicKeyFromSeed(seed)], network: NETWORK });
    const handler = createHandler(approver, { cosignerPublic: cosigner.publicKey, serverPrivate: server.privateKey });
    http = createServer((req, res) => void handler(req, res));
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  });
  afterAll(() => http.close());

  it("answers a ping with a signed pong that echoes the request id", async () => {
    const response = await call(await jwt({ request_id: "ping-1", operation: "PING" }));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/jwt");
    const { payload, protectedHeader } = await jwtVerify(await response.text(), server.publicKey, { algorithms: ["RS256"] });
    expect(protectedHeader.alg).toBe("RS256");
    expect(payload).toMatchObject({ request_id: "ping-1", action: "pong" });
    expect(payload.exp! - payload.iat!).toBe(60);
  });

  it("takes a presented verdict and approves the payment it covers", async () => {
    const presented = await fetch(`${url}/kyp/verdicts`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ verdict: await verdict() }) });
    expect(presented.status).toBe(200);
    const request = signRequest(payment(store, "1"));
    const answer = decodeJwt(await (await call(await jwt(request))).text());
    expect(answer).toMatchObject({ request_id: request.request_id, action: "approve" });
    expect(answer.reason).toBeUndefined();
  });

  it("answers a payment with no verdict with a signed reject and its reason", async () => {
    const request = signRequest(payment(store, "2"));
    const answer = decodeJwt(await (await call(await jwt(request))).text());
    expect(answer).toMatchObject({ request_id: request.request_id, action: "reject" });
    expect(answer.reason).toMatch(/^VERDICT_MISSING/);
  });

  it("gives 401 and no signed answer to a request it cannot verify", async () => {
    const claims = { request_id: "x", operation: "PING" };
    expect((await call(await jwt(claims, stranger.privateKey))).status).toBe(401);
    expect((await call(await jwt(claims, cosigner.privateKey, "-10s"))).status).toBe(401);
    expect((await call(await jwt({ operation: "PING" }))).status).toBe(401);
    expect((await call("not a token")).status).toBe(401);
    const hs256 = await new SignJWT(claims).setProtectedHeader({ alg: "HS256" }).setExpirationTime("30s").sign(new TextEncoder().encode("a".repeat(32)));
    expect((await call(hs256)).status).toBe(401);
  });

  it("refuses a bad verdict, an oversized body and an unknown path", async () => {
    const post = (path: string, body: string) => fetch(`${url}${path}`, { method: "POST", body });
    expect((await post("/kyp/verdicts", "{")).status).toBe(400);
    expect((await post("/kyp/verdicts", JSON.stringify({ verdict: { a: 1 } }))).status).toBe(422);
    expect((await post("/kyp/verdicts", "x".repeat(200_000))).status).toBe(413);
    expect((await post("/other", "")).status).toBe(404);
    expect((await fetch(`${url}/cosigner/approve`)).status).toBe(404);
  });
});
