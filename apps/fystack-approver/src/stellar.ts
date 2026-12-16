/**
 * Reads the one payment inside a Stellar transaction and proves that the
 * bytes the wallet is about to sign are that transaction. Nothing here trusts
 * the description Fystack sends along: the transaction is decoded and hashed
 * again.
 */
import { FeeBumpTransaction, Networks, TransactionBuilder } from "@stellar/stellar-sdk";
import type { PresentedPayment } from "kyp-protocol";

export type StellarNetwork = "stellar:testnet" | "stellar:pubnet";

export type TransactionErrorCode =
  | "TRANSACTION_UNREADABLE"
  | "TRANSACTION_NOT_SIGNED_BYTES"
  | "TRANSACTION_UNSUPPORTED";

/** Why a transaction cannot be matched to a payment. Always a rejection. */
export class TransactionError extends Error {
  readonly code: TransactionErrorCode;
  readonly hint: string;
  constructor(code: TransactionErrorCode, message: string, hint: string) {
    super(message);
    this.name = "TransactionError";
    this.code = code;
    this.hint = hint;
  }
}

const PASSPHRASE: Record<StellarNetwork, string> = {
  "stellar:testnet": Networks.TESTNET,
  "stellar:pubnet": Networks.PUBLIC,
};

/** Every classic Stellar asset has 7 decimals. */
export const STELLAR_DECIMALS = 7;

/** Accepts the envelope as base64 (Stellar's usual form) or as hex, with or without `0x`. */
function envelopeBase64(raw: string): string {
  const text = raw.trim();
  const hex = text.startsWith("0x") ? text.slice(2) : text;
  if (hex.length > 0 && hex.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(hex)) {
    return Buffer.from(hex, "hex").toString("base64");
  }
  return text;
}

/** `"1.5000000"` to `"15000000"`, exactly. The SDK always prints 7 decimals. */
function minorUnits(amount: string): string {
  const match = /^(\d+)\.(\d{7})$/.exec(amount);
  if (!match) {
    throw new TransactionError("TRANSACTION_UNREADABLE", `unexpected amount format ${amount}`, "report this: the SDK should print 7 decimals");
  }
  return BigInt(`${match[1]}${match[2]}`).toString();
}

/** CAIP-19 id of a classic asset: `slip44:148` for XLM, `asset:CODE-ISSUER` otherwise. */
export function assetId(network: StellarNetwork, code: string, issuer: string | undefined): string {
  return issuer === undefined ? `${network}/slip44:148` : `${network}/asset:${code}-${issuer}`;
}

/**
 * Returns the payment a transaction makes, after checking that `signingInput`
 * is that transaction's hash (or the payload the hash is taken from).
 * Only a transaction with exactly one classic payment operation is accepted.
 */
export function readPayment(raw: string, signingInput: Uint8Array, network: StellarNetwork, protocol: string): PresentedPayment {
  let transaction;
  try {
    transaction = TransactionBuilder.fromXDR(envelopeBase64(raw), PASSPHRASE[network]);
  } catch (error) {
    throw new TransactionError("TRANSACTION_UNREADABLE", `the transaction does not decode: ${(error as Error).message}`, "send a Stellar transaction envelope as base64 or hex");
  }
  if (transaction instanceof FeeBumpTransaction) {
    throw new TransactionError("TRANSACTION_UNSUPPORTED", "fee bump transactions are not accepted", "send the payment as a plain transaction");
  }
  const signed = Buffer.from(signingInput);
  if (!signed.equals(Buffer.from(transaction.hash())) && !signed.equals(Buffer.from(transaction.signatureBase()))) {
    throw new TransactionError(
      "TRANSACTION_NOT_SIGNED_BYTES",
      "the bytes to sign are not this transaction on this network",
      "the described transaction and the signing input differ: nothing is approved",
    );
  }
  const [operation, ...rest] = transaction.operations;
  if (!operation || rest.length > 0 || operation.type !== "payment") {
    throw new TransactionError("TRANSACTION_UNSUPPORTED", "only a transaction with exactly one payment operation is accepted", "send one classic payment per transaction");
  }
  const issuer = operation.asset.isNative() ? undefined : operation.asset.getIssuer();
  return {
    payer: `${network}:${operation.source ?? transaction.source}`,
    payee: `${network}:${operation.destination}`,
    amount: {
      value: minorUnits(operation.amount),
      asset: assetId(network, operation.asset.getCode(), issuer),
      decimals: STELLAR_DECIMALS,
    },
    rail: { protocol, network },
  };
}
