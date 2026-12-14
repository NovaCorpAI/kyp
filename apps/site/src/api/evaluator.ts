/**
 * The hosted demo's evaluator: the owner's side of KYP, in a function the
 * agent does not run. It holds the evaluator key, the second signature every
 * payment of the agent needs on chain.
 *
 *   { op: "intent",  payer, offer, reviewer?, salt? }                 allow, hold (with the escrow to pay into) or block
 *   { op: "verdict", payer, offer, entry, expiration, ruleId, hold? } the signed verdict and the co-signed authorization
 *   { op: "close",   verdict }                                        after the owner released: the allow that supersedes the hold
 *   { op: "refund",  verdict }                                        after the owner disputed: the escrow pays the account back
 *
 * Stateless: every call evaluates again instead of trusting an earlier one.
 *
 * Policy of this demo: USDC only, to the demo store only, 5 USDC per payment
 * at most, and anything above 2 USDC waits in a Trustless Work escrow until
 * the owner approves it. The escrow pays the store on release and nobody
 * else; this evaluator can only send a disputed payment back to its payer.
 */
import { randomBytes } from "node:crypto";
import { Address, Keypair, scValToNative, StrKey, xdr } from "@stellar/stellar-sdk";
import { computeEntryAuthDigest, Ed25519Signer, signAuthEntryWithSigners } from "smart-account-kit";
import { newVerdictId, sha256Hex, signVerdict, verifyVerdict, type Check, type Verdict, type VerdictBody } from "../../../../packages/kyp/src/index.ts";
import {
  ask,
  contractFrom,
  DIGEST_SCHEME,
  ED25519_VERIFIER,
  endpoint,
  EVALUATOR,
  EVALUATOR_KEY,
  NETWORK,
  ownKey,
  PASSPHRASE,
  readEscrow,
  Refusal,
  REVIEW_ABOVE,
  signInspected,
  STORE,
  UNITS_PER_USDC,
  USDC_ASSET,
  USDC_SAC,
  type Body,
} from "./shared.ts";

const POLICY = {
  text: "hosted demo policy: USDC only, to the demo store only, cap 5 USDC per payment, owner review in escrow above 2 USDC",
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

/** What the evaluator signs so a later, stateless call can recognize an escrow it deployed. */
const ticketText = (payer: string, escrow: string, amount: bigint, ref: string): Buffer =>
  Buffer.from(`kyp-demo-hold:${payer}:${escrow}:${amount}:${ref}`);

/** Asks the escrow function to build a step, signs it after inspection, and submits it. */
async function escrowStep(origin: string, evaluator: Keypair, request: Body, expectContract?: string): Promise<Body> {
  const built = await ask(origin, "escrow", { op: "build", ...request });
  if (built.status !== 200) throw new Refusal(String(built.body.code ?? "ESCROW_UNAVAILABLE"), String(built.body.message ?? "the escrow could not be prepared"), String(built.body.hint ?? "try again"), built.status);
  const signedXdr = signInspected(String(built.body.unsignedXdr), evaluator, expectContract);
  const sent = await ask(origin, "escrow", { op: "send", signedXdr });
  if (sent.status !== 200) throw new Refusal(String(sent.body.code ?? "ESCROW_UNAVAILABLE"), String(sent.body.message ?? "the escrow transaction was not accepted"), String(sent.body.hint ?? "try again"), sent.status);
  return sent.body;
}

/**
 * Opens the escrow of a held payment. The reviewer is not taken on the agent's
 * word: it must be the key that deployed the paying account, which the
 * account's own address proves.
 */
async function openEscrow(origin: string, evaluator: Keypair, payer: string, offer: Offer, body: Body): Promise<Body> {
  const { reviewer, salt } = body;
  if (typeof reviewer !== "string" || !StrKey.isValidEd25519PublicKey(reviewer) || typeof salt !== "string" || !/^[0-9a-f]{64}$/.test(salt)) {
    throw new Refusal("REVIEWER_REQUIRED", "this payment needs the owner's review and no reviewer was named", "send the reviewer key and the account's salt", 409);
  }
  if (contractFrom(reviewer, salt) !== payer) {
    throw new Refusal("REVIEWER_NOT_OWNER", "the reviewer is not the key that created this account", "review from the browser that created the account", 403);
  }
  if (offer.amount % UNITS_PER_USDC !== 0n) throw new Refusal("OFFER_UNSUPPORTED", "held payments are whole USDC in this demo", "choose another item");
  const ref = `kyp-${randomBytes(6).toString("hex")}`;
  const sent = await escrowStep(origin, evaluator, { step: "deploy", payer, reviewer, amount: Number(offer.amount / UNITS_PER_USDC), ref });
  const escrow = sent.contractId;
  if (typeof escrow !== "string" || !StrKey.isValidContract(escrow)) throw new Refusal("ESCROW_UNAVAILABLE", "the escrow was not created", "try again", 502);
  console.log(JSON.stringify({ process: "evaluator", event: "escrow.opened", escrow, ref }));
  return {
    decision: "hold",
    destination: escrow,
    hold: { escrow, ref, ticket: Buffer.from(evaluator.sign(ticketText(payer, escrow, offer.amount, ref))).toString("base64") },
  };
}

/** Checks a hold verdict this evaluator signed, whenever it was issued, and reads its escrow. */
async function ownHold(input: unknown): Promise<{ verdict: Verdict; payer: string; escrow: string }> {
  const verdict = input as Verdict;
  const body = verdict?.body;
  const refuse = (): never => {
    throw new Refusal("HOLD_VERDICT_INVALID", "send the hold verdict this evaluator signed", "use the verdict the agent returned", 400);
  };
  if (!body || body.decision !== "hold" || body.hold?.route !== "escrow" || !body.hold.account) return refuse();
  const checked = await verifyVerdict(verdict, {
    trustedKeys: [EVALUATOR_KEY],
    payment: { payer: body.payer, payee: body.hold.account, amount: body.amount, rail: body.rail },
    now: new Date(body.issuedAt), // the signature is what matters here, not whether it could still be paid
  });
  if (!checked.ok) return refuse();
  const prefix = `${NETWORK}:`;
  return { verdict, payer: body.payer.slice(prefix.length), escrow: body.hold.account.slice(prefix.length) };
}

/** The verdict that resolves a hold (spec 4.2): `allow` after a release, `block` after a refund. */
async function resolution(seed: Uint8Array, held: Verdict, decision: "allow" | "block"): Promise<Verdict> {
  const now = Date.now();
  return signVerdict(
    {
      v: "kyp-verdict-0",
      id: newVerdictId(),
      issuedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 5 * 60_000).toISOString(),
      decision,
      level: 0,
      checks: [
        { type: "policy.limits", result: "pass" },
        decision === "allow" ? { type: "human.approval", result: "pass" } : { type: "human.approval", result: "fail", code: "OWNER_REJECTED" },
      ],
      evaluator: held.body.evaluator,
      payer: held.body.payer,
      payee: held.body.payee,
      amount: held.body.amount,
      rail: held.body.rail,
      policyHash: await sha256Hex(POLICY.text),
      supersedes: held.hash,
    },
    seed,
  );
}

export default endpoint("evaluator", 60, async (body: Body, origin: string): Promise<Body> => {
  const evaluator = ownKey("KYP_DEMO_EVALUATOR_SECRET", EVALUATOR);
  const seed = evaluator.rawSecretKey();
  const { payer, op } = body;

  if (op === "close" || op === "refund") {
    const held = await ownHold(body.verdict);
    const escrow = await readEscrow(held.escrow);
    if (!escrow) throw new Refusal("ESCROW_UNREADABLE", "the escrow could not be read", "try again", 502);
    if (op === "close") {
      if (!escrow.released) throw new Refusal("HOLD_NOT_RELEASED", "the owner has not released this payment", "approve and release it first", 409);
      const verdict = await resolution(seed, held.verdict, "allow");
      console.log(JSON.stringify({ process: "evaluator", event: "hold.released", verdict: verdict.hash, supersedes: held.verdict.hash }));
      return { decision: "allow", verdict };
    }
    if (escrow.released) throw new Refusal("HOLD_ALREADY_RELEASED", "this payment was already released to the store", "nothing to refund", 409);
    if (!escrow.resolved) {
      // Only the reviewer can open a dispute, and a dispute is the only thing that lets this key act.
      if (!escrow.disputed) throw new Refusal("HOLD_NOT_DISPUTED", "the owner has not rejected this payment", "dispute it first", 409);
      await escrowStep(origin, evaluator, { step: "resolve", escrow: held.escrow, payer: held.payer, amount: Number(escrow.amount / UNITS_PER_USDC) }, held.escrow);
    }
    const verdict = await resolution(seed, held.verdict, "block");
    console.log(JSON.stringify({ process: "evaluator", event: "hold.refunded", verdict: verdict.hash, supersedes: held.verdict.hash }));
    return { decision: "block", code: "OWNER_REJECTED", refunded: String(escrow.amount), verdict };
  }

  if (typeof payer !== "string" || !StrKey.isValidContract(payer)) {
    throw new Refusal("PAYER_INVALID", "payer must be a smart account", "send the C... address of the paying account");
  }
  const offer = parseOffer(body.offer);
  const broken = violation(offer);
  if (broken) {
    const verdict = await issue(seed, payer, offer, "block", broken.checks);
    return { decision: "block", code: broken.code, verdict };
  }
  const review = offer.amount > REVIEW_ABOVE;
  if (op === "intent") return review ? openEscrow(origin, evaluator, payer, offer, body) : { decision: "allow", destination: offer.payTo };
  if (op !== "verdict") throw new Refusal("OP_UNKNOWN", "op must be intent, verdict, close or refund", "see evaluator.ts");

  // Under review the only destination this evaluator co-signs is an escrow it opened for this payment.
  let destination = offer.payTo;
  let hold: { escrow: string; ref: string } | undefined;
  if (review) {
    const given = body.hold as { escrow?: unknown; ref?: unknown; ticket?: unknown } | undefined;
    const known =
      typeof given?.escrow === "string" &&
      typeof given.ref === "string" &&
      typeof given.ticket === "string" &&
      evaluator.verify(ticketText(payer, given.escrow, offer.amount, given.ref), Buffer.from(given.ticket, "base64"));
    if (!known) throw new Refusal("HOLD_REQUIRED", "this payment needs the owner's review", "ask for the intent first and pay into the escrow it names", 409);
    hold = { escrow: given!.escrow as string, ref: given!.ref as string };
    destination = hold.escrow;
  }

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
  if (!(token === USDC_SAC && from === payer && to === destination && amount === offer.amount)) {
    // The agent signed something other than what the store asked for.
    const blocked = await issue(seed, payer, offer, "block", [
      { type: "policy.limits", result: "pass" },
      { type: "offer.match", result: "fail", code: "TRANSFER_DIFFERS_FROM_OFFER" },
    ]);
    return { decision: "block", code: "TRANSFER_DIFFERS_FROM_OFFER", verdict: blocked };
  }

  const { authDigest } = computeEntryAuthDigest(PASSPHRASE, entry, expiration as number, [ruleId as number], DIGEST_SCHEME);
  const decision = hold ? "hold" : "allow";
  const verdict = await issue(
    seed,
    payer,
    offer,
    decision,
    [
      hold ? { type: "policy.limits", result: "flag", code: "ABOVE_REVIEW_THRESHOLD" } : { type: "policy.limits", result: "pass" },
      { type: "offer.match", result: "pass" },
    ],
    {
      binding: { type: "stellar-auth", payloadHash: authDigest.toString("hex") },
      ...(hold && { hold: { route: "escrow" as const, ref: hold.ref, account: `${NETWORK}:${hold.escrow}` } }),
    },
  );
  const cosigned = await signAuthEntryWithSigners(entry, [Ed25519Signer.fromSecret(evaluator.secret(), ED25519_VERIFIER)], {
    networkPassphrase: PASSPHRASE,
    authDigestScheme: DIGEST_SCHEME,
    contextRuleIds: [ruleId as number],
    expiration: expiration as number,
  });
  console.log(JSON.stringify({ process: "evaluator", event: "verdict", decision, verdict: verdict.hash }));
  return { decision, verdict, entry: cosigned };
});
