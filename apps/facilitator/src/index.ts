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
import { kypGate, type GateOptions, type GateResult } from "./gate.ts";
import { resolvePayTo, type EscrowHoldOptions } from "./holds.ts";
import { memoryStore, type SettledStore } from "./store.ts";

export { kypGate, type GateCode, type GateOptions, type GateResult } from "./gate.ts";
export { memoryStore, sqliteStore, type SettledStore } from "./store.ts";
export {
  resolvePayTo,
  trustlessWorkReceiver,
  type EscrowHoldOptions,
  type HoldResolution,
  type TrustlessWorkReaderOptions,
} from "./holds.ts";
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
  /**
   * Opt in: settle a payment held in escrow for a store that asked to be paid
   * at its own wallet, when the escrow names that wallet as receiver.
   */
  escrowHolds?: EscrowHoldOptions;
}

/** Builds the facilitator. */
export function createKypFacilitator(options: KypFacilitatorOptions): x402Facilitator {
  const store = options.store ?? memoryStore();
  const gate = kypGate({ ...options, hasSettled: (id, key) => store.has(id, key) });
  const exact = new ExactStellarScheme([createEd25519Signer(options.feePayerSecret, options.network)], {
    ...(options.maxTransactionFeeStroops !== undefined && {
      maxTransactionFeeStroops: options.maxTransactionFeeStroops,
    }),
    ...(options.rpcUrl !== undefined && { rpcConfig: { url: options.rpcUrl } }),
  });

  // The gate runs in the hooks below, before the scheme. Its accepted result is
  // kept per payload object so the scheme does not run it twice.
  const accepted = new WeakMap<object, Extract<GateResult, { ok: true }>>();
  const before = async (context: { paymentPayload: unknown; requirements: { network: string } }) => {
    const result = await gate(context.paymentPayload, context.requirements.network);
    if (!result.ok) return { abort: true as const, reason: result.code, message: result.message };
    if (typeof context.paymentPayload === "object" && context.paymentPayload !== null) {
      accepted.set(context.paymentPayload, result);
    }
    return undefined;
  };

  type Requirements = Parameters<ExactStellarScheme["verify"]>[1];
  type Payload = Parameters<ExactStellarScheme["verify"]>[0];
  /** The requirements the official scheme checks: `payTo` is the escrow under an accepted hold. */
  const mapped = async (payload: Payload, requirements: Requirements) => {
    const result = accepted.get(payload) ?? (await gate(payload, requirements.network));
    if (!result.ok) return { reason: result.code, message: result.message };
    const resolved = await resolvePayTo(result, requirements.payTo, options.escrowHolds);
    if (!resolved.ok) return { reason: resolved.code, message: resolved.message };
    return { requirements: resolved.held ? { ...requirements, payTo: resolved.payTo } : requirements };
  };
  const scheme = {
    scheme: exact.scheme,
    caipFamily: exact.caipFamily,
    getExtra: exact.getExtra.bind(exact),
    getSigners: exact.getSigners.bind(exact),
    verify: async (...args: Parameters<ExactStellarScheme["verify"]>) => {
      const [payload, requirements, ...rest] = args;
      const to = await mapped(payload, requirements);
      if (!to.requirements) return { isValid: false, invalidReason: to.reason, invalidMessage: to.message };
      return exact.verify(payload, to.requirements, ...rest);
    },
    settle: async (...args: Parameters<ExactStellarScheme["settle"]>) => {
      const [payload, requirements, ...rest] = args;
      const to = await mapped(payload, requirements);
      if (!to.requirements) {
        return {
          success: false,
          errorReason: to.reason,
          errorMessage: to.message,
          transaction: "",
          network: requirements.network,
        };
      }
      return exact.settle(payload, to.requirements, ...rest);
    },
  } satisfies Pick<ExactStellarScheme, "scheme" | "caipFamily" | "getExtra" | "getSigners" | "verify" | "settle">;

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
