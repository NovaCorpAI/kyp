/**
 * The hosted demo's evaluator: the owner's side of KYP, in a function the
 * agent does not run. It holds the evaluator key, the second signature every
 * payment of the agent needs on chain.
 *
 *   { op: "intent",  payer, offer }                            allow or block
 *   { op: "verdict", payer, offer, entry, expiration, ruleId } the signed verdict and the co-signed authorization
 *
 * Stateless: the second call evaluates the offer again instead of trusting the first.
 *
 * Policy of this demo: USDC only, to the demo store only, 5 USDC per payment
 * at most. Held payments (owner review in escrow) run in examples/agent-store,
 * not here.
 */
import { Address, scValToNative, StrKey, xdr } from "@stellar/stellar-sdk";
import { computeEntryAuthDigest, Ed25519Signer, signAuthEntryWithSigners } from "smart-account-kit";
import { newVerdictId, sha256Hex, signVerdict, type Check, type Verdict, type VerdictBody } from "../../../../packages/kyp/src/index.ts";
import {
  DIGEST_SCHEME,
  ED25519_VERIFIER,
  endpoint,
  EVALUATOR,
  EVALUATOR_KEY,
  NETWORK,
  ownKey,
  PASSPHRASE,
  Refusal,
  STORE,
  UNITS_PER_USDC,
  USDC_ASSET,
  USDC_SAC,
  type Body,
} from "./shared.ts";

const POLICY = {
  text: "hosted demo policy: USDC only, to the demo store only, cap 5 USDC per payment",
  capUnits: 5n * UNITS_PER_USDC,
};

interface Offer {
  payTo: string;
  amount: bigint;
  /** The exact text the store's requirement was hashed from. */
  text: string;
}

function parseOffer(text: unknown): Offer {
  if (typeof text !== "string") throw new Refusal("OFFER_INVALID", "offer must be the store's requirement as text", "send the accepted requirement, serialized");
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new Refusal("OFFER_INVALID", "offer is not JSON", "send the accepted requirement, serialized");
  }
  const { scheme, network, asset, amount, payTo } = parsed;
  if (scheme !== "exact" || network !== NETWORK) {
    throw new Refusal("OFFER_UNSUPPORTED", "only the exact scheme on stellar:testnet is evaluated here", "pay on stellar:testnet");
  }
  if (asset !== USDC_SAC) throw new Refusal("OFFER_UNSUPPORTED", "the policy allows USDC only", "choose the USDC requirement");
  if (typeof amount !== "string" || !/^[1-9]\d*$/.test(amount)) {
    throw new Refusal("OFFER_INVALID", "amount must be a positive integer string", "amounts are integers in the token's smallest unit");
  }
  if (typeof payTo !== "string" || !StrKey.isValidEd25519PublicKey(payTo)) {
    throw new Refusal("OFFER_INVALID", "payTo must be a Stellar account", "the store must state a G... address");
  }
  return { payTo, amount: BigInt(amount), text };
}

async function issue(
  seed: Uint8Array,
  payer: string,
  offer: Offer,
  decision: VerdictBody["decision"],
  checks: Check[],
  extra: Partial<VerdictBody> = {},
): Promise<Verdict> {
  const now = Date.now();
  return signVerdict(
    {
      v: "kyp-verdict-0",
      id: newVerdictId(),
      issuedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 5 * 60_000).toISOString(),
      decision,
      level: 0,
      checks,
      evaluator: { id: "https://kyp.agentposhq.com/api/evaluator", alg: "ed25519", key: EVALUATOR_KEY },
      payer: `${NETWORK}:${payer}`,
      payee: { account: `${NETWORK}:${offer.payTo}` },
      amount: { value: String(offer.amount), asset: USDC_ASSET, decimals: 7 },
      rail: { protocol: "x402", network: NETWORK },
      policyHash: await sha256Hex(POLICY.text),
      offerHash: await sha256Hex(offer.text),
      ...extra,
    },
    seed,
  );
}

/** The policy, applied to what the store asked for. Returns the failing check, if any. */
function violation(offer: Offer): { code: string; checks: Check[] } | undefined {
  if (offer.payTo !== STORE) {
    return {
      code: "PAYEE_NOT_ALLOWED",
      checks: [
        { type: "policy.limits", result: "fail", code: "PAYEE_NOT_ALLOWED" },
        { type: "offer.match", result: "pass" },
      ],
    };
  }
  if (offer.amount > POLICY.capUnits) {
    return {
      code: "ABOVE_PAYMENT_CAP",
      checks: [
        { type: "policy.limits", result: "fail", code: "ABOVE_PAYMENT_CAP" },
        { type: "offer.match", result: "pass" },
      ],
    };
  }
  return undefined;
}

export default endpoint("evaluator", 60, async (body: Body): Promise<Body> => {
  const evaluator = ownKey("KYP_DEMO_EVALUATOR_SECRET", EVALUATOR);
  const seed = evaluator.rawSecretKey();
  const { payer, op } = body;
  if (typeof payer !== "string" || !StrKey.isValidContract(payer)) {
    throw new Refusal("PAYER_INVALID", "payer must be a smart account", "send the C... address of the paying account");
  }
  const offer = parseOffer(body.offer);
  const broken = violation(offer);
  if (broken) {
    const verdict = await issue(seed, payer, offer, "block", broken.checks);
    return { decision: "block", code: broken.code, verdict };
  }
  if (op === "intent") return { decision: "allow", destination: offer.payTo };
  if (op !== "verdict") throw new Refusal("OP_UNKNOWN", "op must be intent or verdict", "see evaluator.ts");

  const { entry, expiration, ruleId } = body;
  if (typeof entry !== "string" || !Number.isInteger(expiration) || !Number.isInteger(ruleId) || (ruleId as number) < 0) {
    throw new Refusal("ENTRY_INVALID", "send entry, expiration and the rule id", "sign the authorization under the payment rule");
  }
  let args: unknown[];
  let token: string;
  try {
    const invocation = xdr.SorobanAuthorizationEntry.fromXDR(entry, "base64").rootInvocation;
    const fn = invocation.function;
    if (fn.type !== "sorobanAuthorizedFunctionTypeContractFn" || invocation.subInvocations.length !== 0) throw new Error();
    if (fn.contractFn.functionName.toString() !== "transfer") throw new Error();
    args = fn.contractFn.args.map((a) => scValToNative(a) as unknown);
    token = Address.fromScAddress(fn.contractFn.contractAddress).toString();
  } catch {
    throw new Refusal("ENTRY_INVALID", "the entry is not a plain token transfer", "authorize transfer(from, to, amount) and nothing else");
  }
  const [from, to, amount] = args;
  if (!(token === USDC_SAC && from === payer && to === offer.payTo && amount === offer.amount)) {
    // The agent signed something other than what the store asked for.
    const blocked = await issue(seed, payer, offer, "block", [
      { type: "policy.limits", result: "pass" },
      { type: "offer.match", result: "fail", code: "TRANSFER_DIFFERS_FROM_OFFER" },
    ]);
    return { decision: "block", code: "TRANSFER_DIFFERS_FROM_OFFER", verdict: blocked };
  }

  const { authDigest } = computeEntryAuthDigest(PASSPHRASE, entry, expiration as number, [ruleId as number], DIGEST_SCHEME);
  const verdict = await issue(
    seed,
    payer,
    offer,
    "allow",
    [
      { type: "policy.limits", result: "pass" },
      { type: "offer.match", result: "pass" },
    ],
    { binding: { type: "stellar-auth", payloadHash: authDigest.toString("hex") } },
  );
  const cosigned = await signAuthEntryWithSigners(entry, [Ed25519Signer.fromSecret(evaluator.secret(), ED25519_VERIFIER)], {
    networkPassphrase: PASSPHRASE,
    authDigestScheme: DIGEST_SCHEME,
    contextRuleIds: [ruleId as number],
    expiration: expiration as number,
  });
  console.log(JSON.stringify({ process: "evaluator", event: "verdict", decision: "allow", verdict: verdict.hash }));
  return { decision: "allow", verdict, entry: cosigned };
});
