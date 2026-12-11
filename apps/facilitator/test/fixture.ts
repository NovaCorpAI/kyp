/**
 * Builds, offline, the payment payload a KYP payer sends: a transfer from a
 * smart account, signed by the agent and by the evaluator, plus the verdict
 * bound to that authorization. Every key is random; nothing touches a network.
 */
import {
  Account,
  Address,
  Keypair,
  nativeToScVal,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { kypVerdictExtension, newVerdictId, sha256Hex, signVerdict, type Verdict, type VerdictBody } from "kyp-protocol";
import { computeEntryAuthDigest, Ed25519Signer, signAuthEntryWithSigners } from "smart-account-kit";

export const NETWORK = "stellar:testnet";
export const PASSPHRASE = Networks.TESTNET;
const SCHEME = "preimage-v1";
const NULL_ACCOUNT = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

const randomContract = () => StrKey.encodeContract(Buffer.from(Keypair.random().rawPublicKey()));

export interface Parties {
  agent: Keypair;
  evaluator: Keypair;
  evaluatorKey: string;
  account: string;
  payee: string;
  token: string;
  verifier: string;
}

export function parties(): Parties {
  const evaluator = Keypair.random();
  return {
    agent: Keypair.random(),
    evaluator,
    evaluatorKey: Buffer.from(evaluator.rawPublicKey()).toString("base64"),
    account: randomContract(),
    payee: Keypair.random().publicKey(),
    token: randomContract(),
    verifier: randomContract(),
  };
}

export interface PaymentShape {
  amount?: bigint;
  ruleId?: number;
  expiration?: number;
  functionName?: string;
  /** Address the authorization entry is issued for. Defaults to the payer. */
  credentialsAddress?: string;
  subInvocations?: xdr.SorobanAuthorizedInvocation[];
  operations?: number;
}

function invocation(p: Parties, shape: PaymentShape): xdr.SorobanAuthorizedInvocation {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: Address.fromString(p.token).toScAddress(),
        functionName: shape.functionName ?? "transfer",
        args: [
          Address.fromString(p.account).toScVal(),
          Address.fromString(p.payee).toScVal(),
          nativeToScVal(shape.amount ?? 10_000_000n, { type: "i128" }),
        ],
      }),
    ),
    subInvocations: shape.subInvocations ?? [],
  });
}

/** The unsigned authorization entry of the transfer, as a simulation would return it. */
export function unsignedEntry(p: Parties, shape: PaymentShape = {}): xdr.SorobanAuthorizationEntry {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: Address.fromString(shape.credentialsAddress ?? p.account).toScAddress(),
        nonce: xdr.Int64.fromString("7"),
        signatureExpirationLedger: 0,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: invocation(p, shape),
  });
}

export interface BuiltPayment {
  entryB64: string;
  expiration: number;
  ruleId: number;
  amount: bigint;
  transaction: string;
}

/** Signs the transfer with the agent and the evaluator and wraps it in a transaction. */
export async function buildPayment(p: Parties, shape: PaymentShape = {}): Promise<BuiltPayment> {
  const expiration = shape.expiration ?? 1_000_000;
  const ruleId = shape.ruleId ?? 1;
  const signers = [
    Ed25519Signer.fromSecret(p.agent.secret(), p.verifier),
    Ed25519Signer.fromSecret(p.evaluator.secret(), p.verifier),
  ];
  const entryB64 = await signAuthEntryWithSigners(unsignedEntry(p, shape).toXDR("base64"), signers, {
    networkPassphrase: PASSPHRASE,
    authDigestScheme: SCHEME,
    contextRuleIds: [ruleId],
    expiration,
  });
  const entry = xdr.SorobanAuthorizationEntry.fromXDR(entryB64, "base64");
  const fn = entry.rootInvocation.function;
  if (fn.type !== "sorobanAuthorizedFunctionTypeContractFn") throw new Error("unexpected fixture");
  const builder = new TransactionBuilder(new Account(NULL_ACCOUNT, "0"), { fee: "100", networkPassphrase: PASSPHRASE });
  for (let i = 0; i < (shape.operations ?? 1); i++) {
    builder.addOperation(
      Operation.invokeContractFunction({
        contract: p.token,
        function: fn.contractFn.functionName.toString(),
        args: fn.contractFn.args,
        auth: [entry],
      }),
    );
  }
  return {
    entryB64,
    expiration,
    ruleId,
    amount: shape.amount ?? 10_000_000n,
    transaction: builder.setTimeout(300).build().toXDR(),
  };
}

export interface VerdictShape {
  /** Replaces fields of the verdict body before it is signed. */
  body?: Partial<VerdictBody>;
  /** Binds the verdict to another expiration ledger, so to another authorization. */
  boundExpiration?: number;
  signer?: Keypair;
  now?: number;
}

/** The verdict an evaluator issues for a built payment. */
export async function issueVerdict(p: Parties, payment: BuiltPayment, shape: VerdictShape = {}): Promise<Verdict> {
  const signer = shape.signer ?? p.evaluator;
  const { authDigest } = computeEntryAuthDigest(
    PASSPHRASE,
    payment.entryB64,
    shape.boundExpiration ?? payment.expiration,
    [payment.ruleId],
    SCHEME,
  );
  const now = shape.now ?? Date.now();
  return signVerdict(
    {
      v: "kyp-verdict-0",
      id: newVerdictId(),
      issuedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 5 * 60_000).toISOString(),
      decision: "allow",
      level: 0,
      checks: [{ type: "policy.limits", result: "pass" }],
      evaluator: {
        id: "https://evaluator.example",
        alg: "ed25519",
        key: Buffer.from(signer.rawPublicKey()).toString("base64"),
      },
      payer: `${NETWORK}:${p.account}`,
      payee: { account: `${NETWORK}:${p.payee}` },
      amount: { value: String(payment.amount), asset: `${NETWORK}/sep41:${p.token}`, decimals: 7 },
      rail: { protocol: "x402", network: NETWORK },
      policyHash: await sha256Hex("fixture policy"),
      binding: { type: "stellar-auth", payloadHash: authDigest.toString("hex") },
      ...shape.body,
    },
    signer.rawSecretKey(),
  );
}

/** The x402 payment payload: the transaction and, when given, the verdict. */
export function payload(transaction: string, verdict?: Verdict): Record<string, unknown> {
  return {
    x402Version: 2,
    accepted: { scheme: "exact", network: NETWORK },
    payload: { transaction },
    ...(verdict && { extensions: { kyp: kypVerdictExtension(verdict) } }),
  };
}
