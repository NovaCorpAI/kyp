/**
 * Held payments at an unmodified x402 store (spec 4.2).
 *
 * A store states `payTo: <its wallet>`. Under an escrow hold the transfer goes
 * to an escrow that names that wallet as receiver, so the official exact scheme
 * would refuse it: the destination is not `payTo`. A merchant that opts in lets
 * this facilitator settle such a payment as a payment to the store, after it
 * checked on chain that the escrow pays the store on release.
 *
 * The merchant then holds a funded escrow, not the money: it is paid when the
 * payer's owner releases, and it is not paid if the escrow is resolved against
 * it. Who may release and who resolves a dispute is in the escrow itself;
 * `receiverOf` is where a merchant refuses an escrow whose terms it does not take.
 */
import { Account, Address, hash, Operation, rpc, scValToNative, TransactionBuilder } from "@stellar/stellar-sdk";
import type { GateResult } from "./gate.ts";

export interface EscrowHoldOptions {
  /**
   * The address the escrow pays on release, read from the chain. Returns
   * undefined when the contract is not an escrow this merchant accepts.
   */
  receiverOf: (escrow: string) => Promise<string | undefined>;
}

export type HoldResolution =
  | { ok: true; payTo: string; held: boolean }
  | { ok: false; code: "KYP_ESCROW_NOT_ACCEPTED" | "KYP_ESCROW_RECEIVER_MISMATCH"; message: string };

/**
 * Decides which `payTo` the official scheme checks the transfer against.
 * `gate` is the accepted result of the KYP gate for this payment.
 */
export async function resolvePayTo(
  gate: Extract<GateResult, { ok: true }>,
  payTo: string,
  holds: EscrowHoldOptions | undefined,
): Promise<HoldResolution> {
  // The store asked to be paid where the transfer goes: nothing to map.
  if (gate.destination === payTo) return { ok: true, payTo, held: false };
  // Otherwise only one case is acceptable: an escrow hold in favor of this store.
  if (gate.decision !== "hold" || gate.payee !== payTo) return { ok: true, payTo, held: false };
  if (!holds) {
    return {
      ok: false,
      code: "KYP_ESCROW_NOT_ACCEPTED",
      message: "the payment is held in escrow and this facilitator does not settle held payments for the store",
    };
  }
  let receiver: string | undefined;
  try {
    receiver = await holds.receiverOf(gate.destination);
  } catch {
    receiver = undefined;
  }
  if (receiver !== payTo) {
    return {
      ok: false,
      code: "KYP_ESCROW_RECEIVER_MISMATCH",
      message: "the escrow of this hold does not name the store as its receiver",
    };
  }
  return { ok: true, payTo: gate.destination, held: true };
}

const NULL_ACCOUNT = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

export interface TrustlessWorkReaderOptions {
  rpcUrl: string;
  networkPassphrase: string;
  /**
   * Hex hashes of the escrow contract code the merchant accepts. Without it any
   * contract that answers `get_escrow` is taken at its word: set it in production.
   */
  wasmHashes?: readonly string[];
}

/**
 * `receiverOf` for Trustless Work single release escrows: reads `get_escrow`
 * by simulation and returns `roles.receiver`. Read only, no key.
 */
export function trustlessWorkReceiver(options: TrustlessWorkReaderOptions): EscrowHoldOptions["receiverOf"] {
  const server = new rpc.Server(options.rpcUrl, { allowHttp: options.rpcUrl.startsWith("http://") });
  return async (escrow) => {
    if (options.wasmHashes) {
      const wasm = await server.getContractWasmByContractId(escrow).catch(() => undefined);
      if (!wasm) return undefined;
      const digest = Buffer.from(hash(Buffer.from(wasm))).toString("hex");
      if (!options.wasmHashes.includes(digest)) return undefined;
    }
    const tx = new TransactionBuilder(new Account(NULL_ACCOUNT, "0"), {
      fee: "100",
      networkPassphrase: options.networkPassphrase,
    })
      .addOperation(Operation.invokeContractFunction({ contract: escrow, function: "get_escrow", args: [] }))
      .setTimeout(30)
      .build();
    const sim = await server.simulateTransaction(tx);
    if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) return undefined;
    const state = scValToNative(sim.result.retval) as { roles?: { receiver?: unknown } } | null;
    const receiver = state?.roles?.receiver;
    if (typeof receiver === "string") return receiver;
    if (receiver instanceof Address) return receiver.toString();
    return undefined;
  };
}
