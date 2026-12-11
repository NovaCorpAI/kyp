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
import { memoryStore, type SettledStore } from "./store.ts";

export { kypGate, type GateCode, type GateOptions, type GateResult } from "./gate.ts";
export { memoryStore, sqliteStore, type SettledStore } from "./store.ts";
export {
  createFacilitatorServer,
  type FacilitatorLike,
  type HttpErrorCode,
  type ServerOptions,
} from "./server.ts";

export interface KypFacilitatorOptions extends Omit<GateOptions, "hasSettled"> {
  /** CAIP-2 network id: `stellar:testnet` or `stellar:pubnet`. */
  network: `${string}:${string}`;
  /** Secret key of the account that pays network fees. */
  feePayerSecret: string;
  /** Ceiling for the fee of one settlement, in stroops. */
  maxTransactionFeeStroops?: number;
  /** Custom Soroban RPC endpoint. Required on mainnet, where there is no public default. */
  rpcUrl?: string;
  /** Where settled verdict ids are kept. Defaults to memory. */
  store?: SettledStore;
}

/** Builds the facilitator. */
export function createKypFacilitator(options: KypFacilitatorOptions): x402Facilitator {
  const store = options.store ?? memoryStore();
  const gate = kypGate({ ...options, hasSettled: (id, key) => store.has(id, key) });
  const scheme = new ExactStellarScheme([createEd25519Signer(options.feePayerSecret, options.network)], {
    ...(options.maxTransactionFeeStroops !== undefined && {
      maxTransactionFeeStroops: options.maxTransactionFeeStroops,
    }),
    ...(options.rpcUrl !== undefined && { rpcConfig: { url: options.rpcUrl } }),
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
      if (id && key) await store.add(id, key);
    });
}
