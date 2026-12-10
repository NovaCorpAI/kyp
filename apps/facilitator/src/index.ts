/**
 * An x402 facilitator for Stellar that settles only payments carrying a valid
 * KYP verdict. Verify and settle are the official `@x402/stellar` scheme; this
 * package adds the KYP gate in front of both.
 *
 * Zero custody: the facilitator key pays network fees and never holds or
 * moves the payer's funds.
 */
import { x402Facilitator } from "@x402/core/facilitator";
import { createEd25519Signer } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/facilitator";
import { readKypVerdict } from "kyp-protocol";
import { kypGate, type GateOptions } from "./gate.ts";

export { kypGate, type GateCode, type GateOptions, type GateResult } from "./gate.ts";

export interface KypFacilitatorOptions extends Omit<GateOptions, "hasSettled"> {
  /** CAIP-2 network id: `stellar:testnet` or `stellar:pubnet`. */
  network: `${string}:${string}`;
  /** Secret key of the account that pays network fees. */
  feePayerSecret: string;
  /** Ceiling for the fee of one settlement, in stroops. */
  maxTransactionFeeStroops?: number;
}

/** Builds the facilitator. Settled verdict ids are kept in memory. */
export function createKypFacilitator(options: KypFacilitatorOptions): x402Facilitator {
  const settled = new Set<string>();
  const gate = kypGate({ ...options, hasSettled: (id, key) => settled.has(`${key}:${id}`) });
  const scheme = new ExactStellarScheme([createEd25519Signer(options.feePayerSecret, options.network)], {
    ...(options.maxTransactionFeeStroops !== undefined && {
      maxTransactionFeeStroops: options.maxTransactionFeeStroops,
    }),
  });

  const before = async (context: { paymentPayload: unknown; requirements: { network: string } }) => {
    const result = await gate(context.paymentPayload, context.requirements.network);
    if (!result.ok) return { abort: true as const, reason: result.code, message: result.message };
    return undefined;
  };

  return new x402Facilitator()
    .register(options.network, scheme)
    .onBeforeVerify(before)
    .onBeforeSettle(before)
    .onAfterSettle(async ({ paymentPayload, result }) => {
      if (!result.success) return;
      const verdict = readKypVerdict(paymentPayload) as
        | { body?: { id?: string; evaluator?: { key?: string } } }
        | undefined;
      const id = verdict?.body?.id;
      const key = verdict?.body?.evaluator?.key;
      if (id && key) settled.add(`${key}:${id}`);
    });
}
