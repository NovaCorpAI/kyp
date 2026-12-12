import { Keypair } from "@stellar/stellar-sdk";
import { beforeAll, describe, expect, it } from "vitest";
import { kypGate, type GateResult } from "../src/gate.ts";
import {
  buildPayment,
  issueVerdict,
  NETWORK,
  parties,
  PASSPHRASE,
  payload,
  unsignedEntry,
  type BuiltPayment,
  type Parties,
} from "./fixture.ts";

const code = (result: GateResult) => (result.ok ? "ok" : result.code);

describe("kypGate", () => {
  let p: Parties;
  let payment: BuiltPayment;
  let gate: ReturnType<typeof kypGate>;

  beforeAll(async () => {
    p = parties();
    payment = await buildPayment(p);
    gate = kypGate({ trustedKeys: [p.evaluatorKey], networkPassphrase: PASSPHRASE });
  });

  it("accepts a verdict bound to the authorization of the transfer", async () => {
    const verdict = await issueVerdict(p, payment);
    const result = await gate(payload(payment.transaction, verdict), NETWORK);
    expect(result).toEqual({
      ok: true,
      verdictId: verdict.body.id,
      evaluatorKey: p.evaluatorKey,
      decision: "allow",
      payee: p.payee,
      destination: p.payee,
    });
  });

  it("refuses a payment with no verdict", async () => {
    expect(code(await gate(payload(payment.transaction), NETWORK))).toBe("KYP_VERDICT_MISSING");
  });

  it("refuses a payload with no transaction", async () => {
    const verdict = await issueVerdict(p, payment);
    const broken = { ...payload(payment.transaction, verdict), payload: {} };
    expect(code(await gate(broken, NETWORK))).toBe("KYP_UNSUPPORTED_TRANSACTION");
  });

  it("refuses a transaction that cannot be decoded", async () => {
    const verdict = await issueVerdict(p, payment);
    expect(code(await gate(payload("not-xdr", verdict), NETWORK))).toBe("KYP_UNSUPPORTED_TRANSACTION");
  });

  it("refuses a transaction with more than one operation", async () => {
    const two = await buildPayment(p, { operations: 2 });
    const verdict = await issueVerdict(p, two);
    expect(code(await gate(payload(two.transaction, verdict), NETWORK))).toBe("KYP_UNSUPPORTED_TRANSACTION");
  });

  it("refuses an authorization for a call other than transfer", async () => {
    const approve = await buildPayment(p, { functionName: "approve" });
    const verdict = await issueVerdict(p, approve);
    expect(code(await gate(payload(approve.transaction, verdict), NETWORK))).toBe("KYP_UNSUPPORTED_TRANSACTION");
  });

  it("refuses an authorization that carries nested calls", async () => {
    const nested = await buildPayment(p, { subInvocations: [unsignedEntry(p).rootInvocation] });
    const verdict = await issueVerdict(p, nested);
    expect(code(await gate(payload(nested.transaction, verdict), NETWORK))).toBe("KYP_UNSUPPORTED_TRANSACTION");
  });

  it("refuses an authorization issued by an address that is not the payer", async () => {
    const other = parties();
    const foreign = await buildPayment(p, { credentialsAddress: other.account });
    const verdict = await issueVerdict(p, foreign);
    expect(code(await gate(payload(foreign.transaction, verdict), NETWORK))).toBe("KYP_UNSUPPORTED_TRANSACTION");
  });

  it("refuses a verdict from an evaluator it does not trust", async () => {
    const verdict = await issueVerdict(p, payment, { signer: Keypair.random() });
    expect(code(await gate(payload(payment.transaction, verdict), NETWORK))).toBe("KYP_UNTRUSTED_EVALUATOR");
  });

  it("refuses a verdict issued for another amount", async () => {
    const larger = await buildPayment(p, { amount: 90_000_000n });
    const verdict = await issueVerdict(p, payment);
    expect(code(await gate(payload(larger.transaction, verdict), NETWORK))).toBe("KYP_PAYMENT_MISMATCH");
  });

  it("refuses a verdict issued for another payee", async () => {
    const other = parties();
    const verdict = await issueVerdict(p, payment, { body: { payee: { account: `${NETWORK}:${other.payee}` } } });
    expect(code(await gate(payload(payment.transaction, verdict), NETWORK))).toBe("KYP_PAYMENT_MISMATCH");
  });

  it("refuses a genuine verdict bound to another authorization", async () => {
    const verdict = await issueVerdict(p, payment, { boundExpiration: payment.expiration + 1 });
    expect(code(await gate(payload(payment.transaction, verdict), NETWORK))).toBe("KYP_BINDING_MISMATCH");
  });

  it("refuses a verdict with no binding", async () => {
    const verdict = await issueVerdict(p, payment, { body: { binding: undefined as never } });
    expect(code(await gate(payload(payment.transaction, verdict), NETWORK))).toBe("KYP_BINDING_MISMATCH");
  });

  it("refuses an expired verdict", async () => {
    const verdict = await issueVerdict(p, payment, { now: Date.now() - 60 * 60_000 });
    expect(code(await gate(payload(payment.transaction, verdict), NETWORK))).toBe("KYP_EXPIRED");
  });

  it("refuses a block verdict", async () => {
    const verdict = await issueVerdict(p, payment, {
      body: { decision: "block", checks: [{ type: "policy.limits", result: "fail", code: "OVER_CAP" }] },
    });
    expect(code(await gate(payload(payment.transaction, verdict), NETWORK))).toBe("KYP_BLOCKED");
  });

  it("refuses a hold that waits for a human", async () => {
    const verdict = await issueVerdict(p, payment, {
      body: { decision: "hold", hold: { route: "human", ref: "approval-1" } },
    });
    expect(code(await gate(payload(payment.transaction, verdict), NETWORK))).toBe("KYP_HOLD_PENDING");
  });

  it("refuses an escrow hold when the transfer goes to the payee instead of the escrow", async () => {
    const escrow = parties();
    const verdict = await issueVerdict(p, payment, {
      body: { decision: "hold", hold: { route: "escrow", ref: "escrow-1", account: `${NETWORK}:${escrow.account}` } },
    });
    expect(code(await gate(payload(payment.transaction, verdict), NETWORK))).toBe("KYP_PAYMENT_MISMATCH");
  });

  it("refuses a verdict below the level it asks for", async () => {
    const strict = kypGate({ trustedKeys: [p.evaluatorKey], networkPassphrase: PASSPHRASE, minLevel: 1 });
    const verdict = await issueVerdict(p, payment);
    expect(code(await strict(payload(payment.transaction, verdict), NETWORK))).toBe("KYP_LEVEL_TOO_LOW");
  });

  it("refuses a verdict that already settled", async () => {
    const verdict = await issueVerdict(p, payment);
    const settled = new Set([verdict.body.id]);
    const once = kypGate({
      trustedKeys: [p.evaluatorKey],
      networkPassphrase: PASSPHRASE,
      hasSettled: (id) => settled.has(id),
    });
    expect(code(await once(payload(payment.transaction, verdict), NETWORK))).toBe("KYP_REPLAYED");
  });

  it("refuses a verdict issued for another network", async () => {
    const verdict = await issueVerdict(p, payment);
    expect(code(await gate(payload(payment.transaction, verdict), "stellar:pubnet"))).toBe("KYP_PAYMENT_MISMATCH");
  });
});
