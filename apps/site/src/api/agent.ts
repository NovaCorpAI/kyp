/**
 * The hosted demo's buying agent. It holds one key, which alone cannot move
 * the visitor's money: the smart account also wants the evaluator's
 * signature, and the evaluator signs only what its policy accepts.
 *
 *   { account, ruleId, action: "coffee" | "grinder" | "machine", reviewer?, salt? }  buys an item, asking the evaluator first
 *   { account, ruleId, action: "alone" }                                             what a compromised agent would try: pay without asking
 *
 * `reviewer` and `salt` come from the owner's browser and go to the evaluator
 * as they are: they name who reviews a held payment, and the evaluator checks them.
 */
import { nativeToScVal, Operation, StrKey, xdr } from "@stellar/stellar-sdk";
import { Ed25519Signer, signAuthEntryWithSigners } from "smart-account-kit";
import { verifyVerdict, type Verdict } from "../../../../packages/kyp/src/index.ts";
import {
  addr,
  AGENT,
  ask,
  CATALOG,
  contractErrors,
  DIGEST_SCHEME,
  ED25519_VERIFIER,
  endpoint,
  NETWORK,
  ownKey,
  PASSPHRASE,
  Refusal,
  server,
  simulate,
  STORE,
  USDC_ASSET,
  USDC_SAC,
  usdcBalance,
  type Body,
} from "./shared.ts";

const transfer = (from: string, to: string, units: bigint, auth?: xdr.SorobanAuthorizationEntry[]): xdr.Operation =>
  Operation.invokeContractFunction({
    contract: USDC_SAC,
    function: "transfer",
    args: [addr(from), addr(to), nativeToScVal(units, { type: "i128" })],
    ...(auth && { auth }),
  });

const brief = (verdict: unknown): Body | undefined => {
  const v = verdict as Verdict | undefined;
  return v?.hash ? { hash: v.hash, decision: v.body.decision } : undefined;
};

/** The agent's own signature over the transfer, under the owner's rule. */
async function signAlone(account: string, to: string, units: bigint, ruleId: number): Promise<{ entry: string; expiration: number }> {
  let unsigned: xdr.SorobanAuthorizationEntry | undefined;
  try {
    unsigned = (await simulate(transfer(account, to, units))).result?.auth?.[0];
  } catch (error) {
    throw new Refusal("ACCOUNT_UNREADABLE", `the transfer cannot be prepared: ${contractErrors((error as Error).message)}`, "check the account exists and holds enough USDC", 409);
  }
  if (!unsigned) throw new Refusal("ACCOUNT_UNREADABLE", "simulation returned no authorization entry", "check the account address", 409);
  const expiration = (await server.getLatestLedger()).sequence + 60;
  const agent = Ed25519Signer.fromSecret(ownKey("KYP_DEMO_AGENT_SECRET", AGENT).secret(), ED25519_VERIFIER);
  const entry = await signAuthEntryWithSigners(unsigned.toXDR("base64"), [agent], {
    networkPassphrase: PASSPHRASE,
    authDigestScheme: DIGEST_SCHEME,
    contextRuleIds: [ruleId],
    expiration,
  });
  return { entry, expiration };
}

export default endpoint("agent", 10, async (body: Body, origin: string): Promise<Body> => {
  const { account, ruleId, action } = body;
  if (typeof account !== "string" || !StrKey.isValidContract(account)) {
    throw new Refusal("ACCOUNT_INVALID", "account must be a smart account", "send its C... address");
  }
  if (!Number.isInteger(ruleId) || (ruleId as number) < 0) throw new Refusal("RULE_INVALID", "ruleId must be the agent's rule", "send the rule id the owner created");
  const rule = ruleId as number;
  ownKey("KYP_DEMO_AGENT_SECRET", AGENT); // fail early, before anything is lent

  const item = action === "alone" ? "coffee" : String(action);
  const price = CATALOG[item];
  if (price === undefined) throw new Refusal("ACTION_UNKNOWN", "action must be coffee, grinder, machine or alone", "see agent.ts");
  const amount = String(price);
  const offer = JSON.stringify({ scheme: "exact", network: NETWORK, asset: USDC_SAC, amount, payTo: STORE, item });
  const result = async (fields: Body): Promise<Body> => ({ item, amount, ...fields, balance: String(await usdcBalance(account)) });

  if (action === "alone") {
    // A compromised agent skips the evaluator: it signs alone and goes straight to the store.
    const funded = await ask(origin, "store", { op: "fund", account, amount });
    const mine = await signAlone(account, STORE, price, rule);
    const op = transfer(account, STORE, price, [xdr.SorobanAuthorizationEntry.fromXDR(mine.entry, "base64")]);
    let network = "accepted";
    try {
      await simulate(op);
    } catch (error) {
      network = contractErrors((error as Error).message);
    }
    const store = await ask(origin, "store", { op: "pay", from: account, offer, entry: mine.entry });
    return result({
      outcome: network === "accepted" && store.status === 200 ? "paid" : "rejected",
      network,
      store: String(store.body.code ?? store.status),
      funded: String(funded.body.funded ?? "0"),
    });
  }

  const intent = await ask(origin, "evaluator", { op: "intent", payer: account, offer, reviewer: body.reviewer, salt: body.salt });
  if (intent.status !== 200) return result({ outcome: "refused", code: String(intent.body.code) });
  if (intent.body.decision === "block") {
    return result({ outcome: "blocked", code: String(intent.body.code), verdict: brief(intent.body.verdict) });
  }

  const funded = await ask(origin, "store", { op: "fund", account, amount });
  if (funded.status !== 200) return result({ outcome: "refused", code: String(funded.body.code) });
  const lent = String(funded.body.funded ?? "0");

  // Under a hold the evaluator names an escrow, and the money may go there and nowhere else.
  const held = intent.body.decision === "hold";
  const destination = held ? String(intent.body.destination) : STORE;
  if (!StrKey.isValidContract(destination) && destination !== STORE) return result({ outcome: "refused", code: "DESTINATION_INVALID", funded: lent });

  // The agent signs the transfer; the evaluator reviews that exact authorization and co-signs.
  const mine = await signAlone(account, destination, price, rule);
  const reviewed = await ask(origin, "evaluator", {
    op: "verdict",
    payer: account,
    offer,
    entry: mine.entry,
    expiration: mine.expiration,
    ruleId: rule,
    ...(held && { hold: intent.body.hold }),
  });
  if (reviewed.status !== 200) return result({ outcome: "refused", code: String(reviewed.body.code), funded: lent });
  const verdict = reviewed.body.verdict as Verdict;
  if (reviewed.body.decision === "block") return result({ outcome: "blocked", code: String(reviewed.body.code), verdict: brief(verdict), funded: lent });

  // The agent checks the verdict it was handed before relying on it (spec 6).
  const checked = await verifyVerdict(verdict, {
    trustedKeys: [verdict.body.evaluator.key],
    payment: {
      payer: `${NETWORK}:${account}`,
      payee: `${NETWORK}:${destination}`,
      amount: { value: amount, asset: USDC_ASSET, decimals: 7 },
      rail: verdict.body.rail,
    },
    offer,
  });
  if (!checked.ok) return result({ outcome: "refused", code: checked.error.code, funded: lent });

  const paid = await ask(origin, "store", { op: "pay", from: account, offer, entry: reviewed.body.entry, verdict });
  if (paid.status !== 200) {
    return result({ outcome: "refused", code: String(paid.body.code), detail: String(paid.body.message ?? ""), verdict: brief(verdict), funded: lent });
  }
  if (paid.body.held === true) {
    // The whole verdict goes back to the owner: it is what the evaluator needs to close or refund the hold.
    return result({ outcome: "held", txHash: String(paid.body.txHash), orderId: String(paid.body.orderId), escrow: destination, verdict: brief(verdict), holdVerdict: verdict, funded: lent });
  }
  return result({ outcome: "paid", txHash: String(paid.body.txHash), orderId: String(paid.body.orderId), verdict: brief(verdict), funded: lent });
});
