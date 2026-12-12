import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import type { GateResult } from "../src/gate.ts";
import { resolvePayTo } from "../src/holds.ts";

const store = Keypair.random().publicKey();
const escrow = StrKey.encodeContract(Buffer.from(Keypair.random().rawPublicKey()));
const accepted = (over: Partial<Extract<GateResult, { ok: true }>> = {}): Extract<GateResult, { ok: true }> => ({
  ok: true,
  verdictId: "v1",
  evaluatorKey: "k",
  decision: "hold",
  payee: store,
  destination: escrow,
  ...over,
});
const reads = (receiver: string | undefined) => ({ receiverOf: async () => receiver });

describe("resolvePayTo", () => {
  it("leaves a direct payment to the store alone", async () => {
    const gate = accepted({ decision: "allow", destination: store });
    expect(await resolvePayTo(gate, store, undefined)).toEqual({ ok: true, payTo: store, held: false });
  });

  it("leaves a hold alone when the store itself asked to be paid at the escrow", async () => {
    expect(await resolvePayTo(accepted(), escrow, undefined)).toEqual({ ok: true, payTo: escrow, held: false });
  });

  it("maps payTo to the escrow when the escrow names the store as receiver", async () => {
    expect(await resolvePayTo(accepted(), store, reads(store))).toEqual({ ok: true, payTo: escrow, held: true });
  });

  it("refuses a held payment when the merchant did not opt in", async () => {
    const resolved = await resolvePayTo(accepted(), store, undefined);
    expect(resolved).toMatchObject({ ok: false, code: "KYP_ESCROW_NOT_ACCEPTED" });
  });

  it("refuses an escrow that pays somebody else", async () => {
    const resolved = await resolvePayTo(accepted(), store, reads(Keypair.random().publicKey()));
    expect(resolved).toMatchObject({ ok: false, code: "KYP_ESCROW_RECEIVER_MISMATCH" });
  });

  it("refuses an escrow that cannot be read", async () => {
    const failing = { receiverOf: async () => Promise.reject(new Error("rpc down")) };
    expect(await resolvePayTo(accepted(), store, failing)).toMatchObject({ ok: false, code: "KYP_ESCROW_RECEIVER_MISMATCH" });
    expect(await resolvePayTo(accepted(), store, reads(undefined))).toMatchObject({ ok: false });
  });

  it("never maps an allow verdict, nor a hold in favor of another payee", async () => {
    const other = Keypair.random().publicKey();
    // The official scheme then refuses these: the transfer does not go to payTo.
    expect(await resolvePayTo(accepted({ decision: "allow" }), store, reads(store))).toEqual({ ok: true, payTo: store, held: false });
    expect(await resolvePayTo(accepted({ payee: other }), store, reads(store))).toEqual({ ok: true, payTo: store, held: false });
  });
});
