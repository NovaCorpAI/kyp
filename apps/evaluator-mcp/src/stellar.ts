/**
 * Stellar smart accounts (spec 7.2). The agent brings the authorization it
 * signed for the payment. The evaluator checks that it authorizes exactly the
 * payment being evaluated, binds the verdict to it and, on `allow`, adds its
 * own signature. The account's payment rule wants both signatures, so a
 * payment the evaluator did not allow cannot settle, whatever the agent does.
 *
 * Signing and digests come from `@stellar/stellar-sdk` and `smart-account-kit`.
 */
import { Address, Keypair, Networks, scValToNative, xdr } from "@stellar/stellar-sdk";
import type { Binding, Check } from "kyp-protocol";
import { computeEntryAuthDigest, Ed25519Signer, signAuthEntryWithSigners, type AuthDigestScheme } from "smart-account-kit";
import type { PaymentRequest } from "./policy.ts";

export interface StellarConfig {
  /** Contract that verifies Ed25519 signatures for the smart accounts this evaluator signs for. */
  ed25519Verifier: string;
  /** Latest closed ledger of the network. The evaluator signs nothing that outlives its verdict. */
  latestLedger: (network: string) => Promise<number>;
  authDigestScheme?: AuthDigestScheme;
}

/** The authorization entry the agent signed, and what it signed it under. */
export interface Authorization {
  /** Base64 XDR of the `SorobanAuthorizationEntry`, already signed by the agent. */
  entry: string;
  /** Ledger the signatures expire at. */
  expiration: number;
  /** Context rules of the smart account the payment is made under. */
  ruleIds: number[];
}

const PASSPHRASES: Record<string, string> = { "stellar:testnet": Networks.TESTNET, "stellar:pubnet": Networks.PUBLIC };
/** Ledgers close about every 5 seconds. */
const SECONDS_PER_LEDGER = 5;
// CAIP ids end in the reference the network itself uses: the account, the token contract.
const tail = (id: string): string => id.slice(id.lastIndexOf(":") + 1);
const fail = (code: string): Check => ({ type: "authorization.match", result: "fail", code });

/**
 * `authorization.match`: the entry authorizes this payment and nothing else,
 * and its signatures do not outlive the verdict.
 */
export async function reviewAuthorization(asked: PaymentRequest, auth: Authorization, config: StellarConfig, ttlMinutes: number): Promise<Check> {
  if (!PASSPHRASES[asked.rail.network]) return fail("AUTHORIZATION_NETWORK_UNSUPPORTED");
  let token: string;
  let signer: string;
  let args: unknown[];
  try {
    const entry = xdr.SorobanAuthorizationEntry.fromXDR(auth.entry, "base64");
    const credentials = entry.credentials;
    const invocation = entry.rootInvocation;
    const fn = invocation.function;
    if (credentials.type !== "sorobanCredentialsAddress" && credentials.type !== "sorobanCredentialsAddressV2") {
      return fail("AUTHORIZATION_NOT_A_TRANSFER");
    }
    if (fn.type !== "sorobanAuthorizedFunctionTypeContractFn" || invocation.subInvocations.length !== 0) {
      return fail("AUTHORIZATION_NOT_A_TRANSFER");
    }
    const call = fn.contractFn;
    if (call.functionName.toString() !== "transfer" || call.args.length !== 3) return fail("AUTHORIZATION_NOT_A_TRANSFER");
    token = Address.fromScAddress(call.contractAddress).toString();
    signer = Address.fromScAddress(credentials.value.address).toString();
    args = call.args.map((a) => scValToNative(a) as unknown);
  } catch {
    return fail("AUTHORIZATION_UNREADABLE");
  }
  const [from, to, amount] = args;
  const same =
    token === tail(asked.amount.asset) &&
    signer === tail(asked.payer) &&
    from === tail(asked.payer) &&
    to === tail(asked.payee) &&
    amount === BigInt(asked.amount.value);
  if (!same) return fail("AUTHORIZATION_DIFFERS_FROM_PAYMENT");

  const latest = await config.latestLedger(asked.rail.network);
  const longest = latest + Math.ceil((ttlMinutes * 60) / SECONDS_PER_LEDGER);
  if (auth.expiration <= latest) return fail("AUTHORIZATION_EXPIRED");
  if (auth.expiration > longest) return fail("AUTHORIZATION_OUTLIVES_VERDICT");
  return { type: "authorization.match", result: "pass" };
}

/** The verdict's binding to that authorization: the digest the account's signers sign. */
export function bindingOf(asked: PaymentRequest, auth: Authorization, config: StellarConfig): Binding {
  const { authDigest } = computeEntryAuthDigest(
    PASSPHRASES[asked.rail.network]!,
    auth.entry,
    auth.expiration,
    auth.ruleIds,
    config.authDigestScheme ?? "preimage-v1",
  );
  return { type: "stellar-auth", payloadHash: authDigest.toString("hex") };
}

/** Adds the evaluator's signature to the entry. Call it only for a payment that was allowed. */
export async function cosign(asked: PaymentRequest, auth: Authorization, config: StellarConfig, seed: Uint8Array): Promise<string> {
  const evaluator = Ed25519Signer.fromSecret(Keypair.fromRawEd25519Seed(Buffer.from(seed)).secret(), config.ed25519Verifier);
  return signAuthEntryWithSigners(auth.entry, [evaluator], {
    networkPassphrase: PASSPHRASES[asked.rail.network]!,
    authDigestScheme: config.authDigestScheme ?? "preimage-v1",
    contextRuleIds: auth.ruleIds,
    expiration: auth.expiration,
  });
}
