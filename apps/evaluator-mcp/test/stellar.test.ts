import { Address, Keypair, nativeToScVal, Networks, scValToNative, xdr } from "@stellar/stellar-sdk";
import { publicKeyFromSeed, verifyVerdict } from "kyp-protocol";
import { computeEntryAuthDigest, Ed25519Signer, signAuthEntryWithSigners } from "smart-account-kit";
import { beforeAll, describe, expect, it } from "vitest";
import { CheckError, evaluatePayment, type EvaluatorConfig } from "../src/check.ts";
import { parsePolicy } from "../src/policy.ts";
import { decide, memoryReviews } from "../src/reviews.ts";

const VERIFIER = "CAAVTMCBXEIBPR64EAASKFXERVPYFZA2JYP5A3BG6PESWEFUJX5IHKN4";
const TOKEN = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const ACCOUNT = "CBKNBZEI5VNJAJNARNRXI7RX6GKBGSF7NWLZTXBKAGDYAHCC27PH7OSL";
const STORE = "GDQ6OAYCKEAFLFKGWI45PC4Q6HPNFCZBZLIZYTELC3BHQ3WSB6RQEMJT";
const STRANGER = Keypair.random().publicKey();
const USDC = `stellar:testnet/sep41:${TOKEN}`;
const rail = { protocol: "x402", network: "stellar:testnet" };
const policyText = JSON.stringify({
  payers: [`stellar:testnet:${ACCOUNT}`],
  rails: [rail],
  assets: [{ asset: USDC, decimals: 7, cap: "50000000", reviewAbove: "20000000" }],
  payees: [`stellar:testnet:${STORE}`],
});
const LATEST = 1000;
const RULE = 2;
const agent = Ed25519Signer.fromSecret(Keypair.random().secret(), VERIFIER);

let config: EvaluatorConfig;
let seed: Uint8Array;

beforeAll(async () => {
  seed = crypto.getRandomValues(new Uint8Array(32));
  config = {
    policy: parsePolicy(policyText),
    policyText,
    seed,
    key: await publicKeyFromSeed(seed),
    id: "https://evaluator.test",
    stellar: { ed25519Verifier: VERIFIER, latestLedger: async () => LATEST },
  };
});

/** The authorization of `token.transfer(from, to, amount)`, signed by the agent as a smart account signer. */
async function authorization(amount: string, over: { to?: string; from?: string; token?: string; fn?: string; expiration?: number; nested?: boolean } = {}) {
  const call = (name: string, subInvocations: xdr.SorobanAuthorizedInvocation[] = []): xdr.SorobanAuthorizedInvocation =>
    new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: new Address(over.token ?? TOKEN).toScAddress(),
          functionName: name,
          args: [new Address(over.from ?? ACCOUNT).toScVal(), new Address(over.to ?? STORE).toScVal(), nativeToScVal(BigInt(amount), { type: "i128" })],
        }),
      ),
      subInvocations,
    });
  const root = call(over.fn ?? "transfer", over.nested ? [call("transfer")] : []);
  const unsigned = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: new Address(ACCOUNT).toScAddress(),
        nonce: xdr.Int64.fromString("42"),
        signatureExpirationLedger: 0,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: root,
  });
  const expiration = over.expiration ?? LATEST + 30;
  const entry = await signAuthEntryWithSigners(unsigned.toXDR("base64"), [agent], {
    networkPassphrase: Networks.TESTNET,
    authDigestScheme: "preimage-v1",
    contextRuleIds: [RULE],
    expiration,
  });
  return { entry, expiration, ruleIds: [RULE] };
}

const ask = (value: string, auth: unknown, over: Record<string, unknown> = {}) => ({
  payer: `stellar:testnet:${ACCOUNT}`,
  payee: `stellar:testnet:${STORE}`,
  amount: { value, asset: USDC, decimals: 7 },
  rail,
  authorization: auth,
  ...over,
});

const signers = (entry: string): number => {
  const credentials = xdr.SorobanAuthorizationEntry.fromXDR(entry, "base64").credentials;
  if (credentials.type !== "sorobanCredentialsAddress") throw new Error("unexpected credentials");
  const signature = scValToNative(credentials.value.signature) as { signers: Map<unknown, unknown> | Record<string, unknown> };
  return signature.signers instanceof Map ? signature.signers.size : Object.keys(signature.signers).length;
};

describe("Stellar authorization", () => {
  it("an allowed payment comes back bound to the authorization and signed by the evaluator", async () => {
    const auth = await authorization("10000000");
    const { verdict, authorization: cosigned } = await evaluatePayment(ask("10000000", auth), config);
    expect(verdict.body.decision).toBe("allow");
    const { authDigest } = computeEntryAuthDigest(Networks.TESTNET, auth.entry, auth.expiration, [RULE], "preimage-v1");
    expect(verdict.body.binding).toEqual({ type: "stellar-auth", payloadHash: authDigest.toString("hex") });
    expect(verdict.body.checks).toContainEqual({ type: "authorization.match", result: "pass" });
    expect(signers(auth.entry)).toBe(1);
    expect(signers(cosigned!)).toBe(2);
    // Both signatures are over the same digest: the one the verdict is bound to.
    const again = computeEntryAuthDigest(Networks.TESTNET, cosigned!, auth.expiration, [RULE], "preimage-v1");
    expect(again.authDigest.toString("hex")).toBe(authDigest.toString("hex"));
    const payment = { payer: `stellar:testnet:${ACCOUNT}`, payee: `stellar:testnet:${STORE}`, amount: { value: "10000000", asset: USDC, decimals: 7 }, rail };
    expect((await verifyVerdict(verdict, { trustedKeys: [config.key], payment })).ok).toBe(true);
  });

  it("the evaluator's signature is by the key that signs its verdicts", async () => {
    const auth = await authorization("10000000");
    const { authorization: cosigned } = await evaluatePayment(ask("10000000", auth), config);
    const raw = Buffer.from(Keypair.fromRawEd25519Seed(Buffer.from(seed)).rawPublicKey());
    expect(raw.toString("base64")).toBe(config.key);
    expect(Buffer.from(cosigned!, "base64").includes(raw)).toBe(true);
  });

  it.each([
    ["another amount", "10000000", { }, "20000000"],
    ["another destination", "10000000", { to: STRANGER }, undefined],
    ["another token", "10000000", { token: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC" }, undefined],
    ["another payer in the call", "10000000", { from: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC" }, undefined],
  ])("blocks and does not sign an authorization for %s", async (_name, asked, over, signedAmount) => {
    const auth = await authorization(signedAmount ?? asked, over);
    const { verdict, authorization: cosigned } = await evaluatePayment(ask(asked, auth), config);
    expect(verdict.body.decision).toBe("block");
    expect(verdict.body.checks).toContainEqual({ type: "authorization.match", result: "fail", code: "AUTHORIZATION_DIFFERS_FROM_PAYMENT" });
    expect(verdict.body.binding).toBeUndefined();
    expect(cosigned).toBeUndefined();
  });

  it("blocks an authorization that is not a plain transfer", async () => {
    for (const over of [{ fn: "approve" }, { nested: true }]) {
      const { verdict, authorization: cosigned } = await evaluatePayment(ask("10000000", await authorization("10000000", over)), config);
      expect(verdict.body.checks).toContainEqual({ type: "authorization.match", result: "fail", code: "AUTHORIZATION_NOT_A_TRANSFER" });
      expect(cosigned).toBeUndefined();
    }
    const { verdict } = await evaluatePayment(ask("10000000", { entry: "AAAA", expiration: LATEST + 30, ruleIds: [RULE] }), config);
    expect(verdict.body.checks).toContainEqual({ type: "authorization.match", result: "fail", code: "AUTHORIZATION_UNREADABLE" });
  });

  it("signs nothing that outlives the verdict, and nothing already expired", async () => {
    // 5 minutes of verdict are 60 ledgers.
    expect((await evaluatePayment(ask("10000000", await authorization("10000000", { expiration: LATEST + 60 })), config)).authorization).toBeDefined();
    const late = await evaluatePayment(ask("10000000", await authorization("10000000", { expiration: LATEST + 61 })), config);
    expect(late.verdict.body).toMatchObject({ decision: "block" });
    expect(late.verdict.body.checks).toContainEqual({ type: "authorization.match", result: "fail", code: "AUTHORIZATION_OUTLIVES_VERDICT" });
    expect(late.authorization).toBeUndefined();
    const old = await evaluatePayment(ask("10000000", await authorization("10000000", { expiration: LATEST })), config);
    expect(old.verdict.body.checks).toContainEqual({ type: "authorization.match", result: "fail", code: "AUTHORIZATION_EXPIRED" });
    expect(old.authorization).toBeUndefined();
  });

  it("a held payment and a blocked one get no signature and no binding", async () => {
    for (const [value, decision] of [["30000000", "hold"], ["80000000", "block"]] as const) {
      const { verdict, authorization: cosigned } = await evaluatePayment(ask(value, await authorization(value)), config);
      expect(verdict.body.decision).toBe(decision);
      expect(verdict.body.binding).toBeUndefined();
      expect(cosigned).toBeUndefined();
    }
  });

  it("a held payment the owner approved comes back bound, co-signed and superseding the hold", async () => {
    const reviews = memoryReviews();
    const held = await evaluatePayment(ask("30000000", await authorization("30000000")), { ...config, reviews });
    expect(held.verdict.body.decision).toBe("hold");
    decide(reviews, held.verdict.body.hold!.ref, "approved");
    // The agent signs again: the first signature may have expired while the owner decided.
    const auth = await authorization("30000000", { expiration: LATEST + 20 });
    const { verdict, authorization: cosigned } = await evaluatePayment(ask("30000000", auth, { review: held.verdict.body.hold!.ref }), { ...config, reviews });
    expect(verdict.body).toMatchObject({ decision: "allow", supersedes: held.verdict.hash, binding: { type: "stellar-auth" } });
    expect(signers(cosigned!)).toBe(2);
    // An approval does not excuse an authorization that pays someone else.
    const other = await evaluatePayment(ask("30000000", await authorization("30000000", { to: STRANGER }), { review: held.verdict.body.hold!.ref }), { ...config, reviews });
    expect(other.verdict.body.decision).toBe("block");
    expect(other.authorization).toBeUndefined();
  });

  it("a payee outside the allow list is blocked even when the authorization matches it", async () => {
    const auth = await authorization("10000000", { to: STRANGER });
    const { verdict, authorization: cosigned } = await evaluatePayment(ask("10000000", auth, { payee: `stellar:testnet:${STRANGER}` }), config);
    expect(verdict.body).toMatchObject({ decision: "block" });
    expect(verdict.body.checks).toContainEqual({ type: "policy.payee", result: "fail", code: "PAYEE_NOT_ALLOWED" });
    expect(cosigned).toBeUndefined();
  });

  it("refuses an authorization when it is not set up to co-sign, and a malformed one", async () => {
    const { stellar: _off, ...plain } = config;
    await expect(evaluatePayment(ask("10000000", await authorization("10000000")), plain)).rejects.toMatchObject({ code: "AUTHORIZATION_UNSUPPORTED" });
    await expect(evaluatePayment(ask("10000000", { entry: "AAAA" }), config)).rejects.toBeInstanceOf(CheckError);
  });
});
