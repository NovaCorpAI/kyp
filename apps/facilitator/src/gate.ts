/**
 * The KYP gate of an x402 facilitator on Stellar (spec 7.2 and 7.3).
 *
 * Before the facilitator verifies or settles a payment, the gate requires a
 * KYP verdict in `extensions.kyp`, runs the spec's section 6 checks on it
 * against the transfer found in the transaction itself, and requires the
 * verdict to be bound to that exact transfer: its `binding.payloadHash` must
 * be the auth digest of the payer's authorization entry.
 *
 * The gate reads the payment from the transaction, never from what the client
 * says about it. Signatures and funds are still checked by the official x402
 * scheme and by the network.
 */
import { Address, scValToNative, TransactionBuilder, type xdr } from "@stellar/stellar-sdk";
import { readKypVerdict, verifyVerdict, type Level } from "kyp-protocol";
import { computeEntryAuthDigest, type AuthDigestScheme } from "smart-account-kit";

/** Codes the gate adds to the ones of spec 6.1. */
export type GateCode =
  | "KYP_VERDICT_MISSING"
  | "KYP_UNSUPPORTED_TRANSACTION"
  | "KYP_BINDING_MISMATCH";

export type GateResult =
  | {
      ok: true;
      verdictId: string;
      evaluatorKey: string;
      decision: "allow" | "hold";
      /** Who the verdict says is being paid (address, no network prefix). */
      payee: string;
      /** Where the transfer in the transaction sends the funds: the payee, or the escrow of a hold. */
      destination: string;
    }
  | { ok: false; code: string; message: string };

export interface GateOptions {
  /** Base64 public keys of the evaluators this facilitator trusts. */
  trustedKeys: readonly string[];
  /** Stellar network passphrase the transactions are built for. */
  networkPassphrase: string;
  /** Lowest conformance level accepted. Defaults to 0. */
  minLevel?: Level;
  /** Decimals of the payment tokens. Stellar Asset Contracts use 7. */
  decimals?: number;
  /** Auth digest scheme of the payer's account contract. */
  authDigestScheme?: AuthDigestScheme;
  /** Returns true when a verdict id has already settled. */
  hasSettled?: (id: string, evaluatorKey: string) => boolean | Promise<boolean>;
  now?: () => Date;
}

interface Transfer {
  entry: xdr.SorobanAuthorizationEntry;
  expiration: number;
  ruleIds: number[];
  asset: string;
  payer: string;
  payee: string;
  amount: bigint;
}

const reject = (code: string, message: string): GateResult => ({ ok: false, code, message });

/** Finds the single token transfer a smart account authorizes in the transaction. */
function readTransfer(transactionXdr: string, networkPassphrase: string): Transfer | string {
  const tx = TransactionBuilder.fromXDR(transactionXdr, networkPassphrase);
  if ("innerTransaction" in tx) return "fee bump transactions are not accepted";
  if (tx.operations.length !== 1) return "the transaction must hold exactly one operation";
  const op = tx.operations[0]!;
  if (op.type !== "invokeHostFunction") return "the operation must be a contract call";

  const entries = (op.auth ?? []).filter(
    (e) => e.credentials.type === "sorobanCredentialsAddress" || e.credentials.type === "sorobanCredentialsAddressV2",
  );
  if (entries.length !== 1) return "the transaction must hold exactly one address authorization entry";
  const entry = entries[0]!;
  const credentials = entry.credentials;
  if (credentials.type !== "sorobanCredentialsAddress" && credentials.type !== "sorobanCredentialsAddressV2") {
    return "unsupported credentials";
  }

  const root = entry.rootInvocation;
  if (root.subInvocations.length !== 0) return "nested authorizations are not accepted";
  const fn = root.function;
  if (fn.type !== "sorobanAuthorizedFunctionTypeContractFn") return "the authorization must be for a contract call";
  const call = fn.contractFn;
  if (call.functionName.toString() !== "transfer" || call.args.length !== 3) {
    return "the authorization must be for transfer(from, to, amount)";
  }
  const [from, to, amount] = call.args.map((a) => scValToNative(a) as unknown);
  if (typeof from !== "string" || typeof to !== "string" || typeof amount !== "bigint") {
    return "transfer arguments have unexpected types";
  }
  if (Address.fromScAddress(credentials.value.address).toString() !== from) {
    return "the authorization is not from the payer";
  }

  const signature = scValToNative(credentials.value.signature) as { context_rule_ids?: unknown } | null;
  const ruleIds = signature?.context_rule_ids;
  if (!Array.isArray(ruleIds) || !ruleIds.every((id): id is number => typeof id === "number")) {
    return "the authorization carries no smart account context rule ids";
  }

  return {
    entry,
    expiration: credentials.value.signatureExpirationLedger,
    ruleIds,
    asset: Address.fromScAddress(call.contractAddress).toString(),
    payer: from,
    payee: to,
    amount,
  };
}

/**
 * Builds the gate. `network` is the CAIP-2 id of the payment requirements
 * (`stellar:testnet`, `stellar:pubnet`).
 */
export function kypGate(options: GateOptions) {
  const scheme = options.authDigestScheme ?? "preimage-v1";
  const decimals = options.decimals ?? 7;

  return async (paymentPayload: unknown, network: string): Promise<GateResult> => {
    const verdict = readKypVerdict(paymentPayload);
    if (verdict === undefined) {
      return reject("KYP_VERDICT_MISSING", "this facilitator settles only payments that carry a KYP verdict");
    }

    const transactionXdr = (paymentPayload as { payload?: { transaction?: unknown } }).payload?.transaction;
    if (typeof transactionXdr !== "string") {
      return reject("KYP_UNSUPPORTED_TRANSACTION", "the payment payload holds no transaction");
    }
    let transfer: Transfer | string;
    try {
      transfer = readTransfer(transactionXdr, options.networkPassphrase);
    } catch {
      transfer = "the transaction could not be decoded";
    }
    if (typeof transfer === "string") return reject("KYP_UNSUPPORTED_TRANSACTION", transfer);

    const checked = await verifyVerdict(verdict, {
      trustedKeys: options.trustedKeys,
      payment: {
        payer: `${network}:${transfer.payer}`,
        payee: `${network}:${transfer.payee}`,
        amount: { value: String(transfer.amount), asset: `${network}/sep41:${transfer.asset}`, decimals },
        rail: { protocol: "x402", network },
      },
      ...(options.minLevel !== undefined && { minLevel: options.minLevel }),
      ...(options.hasSettled && { hasSettled: options.hasSettled }),
      ...(options.now && { now: options.now() }),
    });
    if (!checked.ok) return reject(checked.error.code, checked.error.message);

    const { binding } = checked.verdict.body;
    const { authDigest } = computeEntryAuthDigest(
      options.networkPassphrase,
      transfer.entry.toXDR("base64"),
      transfer.expiration,
      transfer.ruleIds,
      scheme,
    );
    if (binding?.type !== "stellar-auth" || binding.payloadHash !== authDigest.toString("hex")) {
      return reject("KYP_BINDING_MISMATCH", "the verdict is not bound to the authorization of this transfer");
    }

    return {
      ok: true,
      verdictId: checked.verdict.body.id,
      evaluatorKey: checked.verdict.body.evaluator.key,
      decision: checked.decision,
      payee: checked.verdict.body.payee.account.slice(network.length + 1),
      destination: transfer.payee,
    };
  };
}
