/**
 * The buying agent. It holds one key, which alone cannot move the money: the
 * smart account also wants the evaluator's signature, and the evaluator signs
 * only what its policy accepts.
 *
 * `buy` is an ordinary x402 purchase at an AgentPOS store with one extra step
 * before paying: ask the evaluator. `payAlone` is what a compromised agent
 * would try: pay without asking.
 */
import { Account, Keypair, nativeToScVal, Operation, rpc, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  encodePaymentSignatureHeader,
} from "@x402/core/http";
import { kypVerdictExtension, verifyVerdict, type Verdict } from "kyp-protocol";
import { Ed25519Signer, signAuthEntryWithSigners } from "smart-account-kit";
import {
  addr,
  DIGEST_SCHEME,
  ED25519_VERIFIER,
  loadState,
  NETWORK,
  NULL_ACCOUNT,
  PASSPHRASE,
  server,
  simulate,
  URLS,
  USDC_SAC,
} from "./net.ts";

// Of everything in the probe's state file, the agent uses its own key and public addresses.
const { agent: agentSecret, account, rules } = loadState();
const agent = Ed25519Signer.fromSecret(agentSecret, ED25519_VERIFIER);

interface Requirement {
  scheme: string;
  network: string;
  asset: string;
  amount: string;
  payTo: string;
  [key: string]: unknown;
}

export interface Purchase {
  outcome: "paid" | "held" | "blocked" | "refused";
  /** Why, in a machine readable code, when the purchase did not go through. */
  code?: string;
  amount?: string;
  orderId?: string;
  txHash?: string;
  verdict?: Verdict;
  hold?: { ref: string; escrow: string };
}

export type Narrate = (step: string, detail?: string) => void;

async function json(url: string, init?: RequestInit): Promise<{ status: number; headers: Headers; body: Record<string, unknown> }> {
  const res = await fetch(url, init);
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, headers: res.headers, body };
}

const post = (url: string, body: unknown) =>
  json(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

/** Puts one item in a cart and returns what the store asks to be paid. */
async function quote(itemId: string): Promise<{ checkout: string; required: Record<string, unknown>; accepted: Requirement }> {
  const cart = await post(`${URLS.store}/agentpos/cart`, { items: [{ itemId, quantity: 1 }] });
  if (cart.status !== 201) throw new Error(`the store refused the cart: ${JSON.stringify(cart.body)}`);
  const checkout = cart.body.checkout as string;
  const unpaid = await fetch(checkout, { method: "POST" });
  const header = unpaid.headers.get("payment-required");
  if (unpaid.status !== 402 || !header) throw new Error(`expected a 402 from the store, got ${unpaid.status}`);
  const required = decodePaymentRequiredHeader(header) as unknown as Record<string, unknown>;
  const accepted = (required.accepts as Requirement[]).find((a) => a.network === NETWORK && a.asset === USDC_SAC);
  if (!accepted) throw new Error("the store does not take USDC on stellar:testnet");
  return { checkout, required, accepted };
}

const transfer = (destination: string, amount: string, auth?: xdr.SorobanAuthorizationEntry[]): xdr.Operation =>
  Operation.invokeContractFunction({
    contract: USDC_SAC,
    function: "transfer",
    args: [addr(account), addr(destination), nativeToScVal(BigInt(amount), { type: "i128" })],
    ...(auth && { auth }),
  });

function envelope(op: xdr.Operation, sim: rpc.Api.SimulateTransactionSuccessResponse): string {
  const tx = new TransactionBuilder(new Account(NULL_ACCOUNT, "0"), { fee: "100", networkPassphrase: PASSPHRASE })
    .addOperation(op)
    .setTimeout(300)
    .build();
  return rpc.assembleTransaction(tx, sim).build().toXDR();
}

/** Sends the payment to the store's checkout, as any x402 client does. */
async function present(
  checkout: string,
  required: Record<string, unknown>,
  accepted: Requirement,
  transaction: string,
  verdict?: Verdict,
): Promise<{ status: number; orderId?: string; txHash?: string; reason?: string }> {
  const payload = {
    x402Version: 2,
    resource: required.resource,
    accepted,
    payload: { transaction },
    ...(verdict && { extensions: { kyp: kypVerdictExtension(verdict) } }),
  };
  const res = await fetch(checkout, { method: "POST", headers: { "PAYMENT-SIGNATURE": encodePaymentSignatureHeader(payload as never) } });
  const body = (await res.json().catch(() => ({}))) as { orderId?: string; error?: unknown };
  const settled = res.headers.get("payment-response");
  const again = res.headers.get("payment-required");
  return {
    status: res.status,
    ...(body.orderId && { orderId: body.orderId }),
    ...(settled && { txHash: decodePaymentResponseHeader(settled).transaction }),
    ...(again && { reason: String((decodePaymentRequiredHeader(again) as { error?: unknown }).error ?? "") }),
    ...(!again && res.status >= 400 && { reason: JSON.stringify(body.error ?? body) }),
  };
}

/** Buys one item: quote, ask the evaluator, sign, pay. */
export async function buy(itemId: string, say: Narrate = () => {}): Promise<Purchase> {
  const { checkout, required, accepted } = await quote(itemId);
  const offer = JSON.stringify(accepted);
  say("store asks", `${accepted.amount} units of USDC to ${accepted.payTo}`);

  const intent = await post(`${URLS.evaluator}/intent`, { payer: account, offer });
  if (intent.status !== 200) return { outcome: "refused", code: String(intent.body.code), amount: accepted.amount };
  if (intent.body.decision === "block") {
    return { outcome: "blocked", code: String(intent.body.code), amount: accepted.amount, verdict: intent.body.verdict as Verdict };
  }
  const destination = intent.body.destination as string;
  const held = intent.body.decision === "hold";
  say("evaluator", held ? `hold: pay into escrow ${destination}` : "allow");

  // The agent signs the transfer; the evaluator reviews that exact authorization and co-signs.
  const sim = await simulate(transfer(destination, accepted.amount));
  const unsigned = sim.result?.auth?.[0];
  if (!unsigned) throw new Error("simulation returned no authorization entry");
  const expiration = (await server.getLatestLedger()).sequence + 60;
  const mine = await signAuthEntryWithSigners(unsigned.toXDR("base64"), [agent], {
    networkPassphrase: PASSPHRASE,
    authDigestScheme: DIGEST_SCHEME,
    contextRuleIds: [rules.usdc],
    expiration,
  });
  const reviewed = await post(`${URLS.evaluator}/verdict`, { intent: intent.body.intent, entry: mine, expiration, ruleId: rules.usdc });
  if (reviewed.status !== 200) return { outcome: "refused", code: String(reviewed.body.code), amount: accepted.amount };
  const verdict = reviewed.body.verdict as Verdict;
  if (reviewed.body.decision === "block") return { outcome: "blocked", code: String(reviewed.body.code), amount: accepted.amount, verdict };

  // The agent checks the verdict it was handed before relying on it (spec 6).
  const checked = await verifyVerdict(verdict, {
    trustedKeys: [verdict.body.evaluator.key],
    payment: { payer: `${NETWORK}:${account}`, payee: `${NETWORK}:${destination}`, amount: verdict.body.amount, rail: verdict.body.rail },
    offer,
  });
  if (!checked.ok) return { outcome: "refused", code: checked.error.code, amount: accepted.amount };
  say("verdict", `${verdict.body.decision} ${verdict.hash}`);

  const signed = xdr.SorobanAuthorizationEntry.fromXDR(reviewed.body.entry as string, "base64");
  const op = transfer(destination, accepted.amount, [signed]);
  const enforced = await simulate(op); // runs the account's check, the KYP policy and the price oracle
  const result = await present(checkout, required, accepted, envelope(op, enforced), verdict);
  if (result.status !== 200) return { outcome: "refused", code: result.reason ?? `HTTP_${result.status}`, amount: accepted.amount, verdict };
  return {
    outcome: held ? "held" : "paid",
    amount: accepted.amount,
    verdict,
    ...(result.orderId && { orderId: result.orderId }),
    ...(result.txHash && { txHash: result.txHash }),
    ...(held && { hold: { ref: intent.body.ref as string, escrow: destination } }),
  };
}

/**
 * A compromised agent skips the evaluator: it signs alone and sends the
 * payment to the store. Returns what the network and the store answered.
 */
export async function payAlone(itemId: string): Promise<{ network: string; store: { status: number; reason?: string } }> {
  const { checkout, required, accepted } = await quote(itemId);
  const sim = await simulate(transfer(accepted.payTo, accepted.amount));
  const expiration = (await server.getLatestLedger()).sequence + 60;
  const mine = await signAuthEntryWithSigners(sim.result!.auth![0]!.toXDR("base64"), [agent], {
    networkPassphrase: PASSPHRASE,
    authDigestScheme: DIGEST_SCHEME,
    contextRuleIds: [rules.usdc],
    expiration,
  });
  const signed = xdr.SorobanAuthorizationEntry.fromXDR(mine, "base64");
  const op = transfer(accepted.payTo, accepted.amount, [signed]);
  let network = "accepted";
  try {
    await simulate(op);
  } catch (error) {
    const codes = [...new Set((error as Error).message.match(/Error\(Contract, #\d+\)/g) ?? [])];
    network = codes.length > 0 ? `rejected, ${codes.join(" ")}` : "rejected";
  }
  // Sent anyway, built from the unsigned simulation, as a dishonest client would.
  const store = await present(checkout, required, accepted, envelope(op, sim));
  return { network, store: { status: store.status, ...(store.reason && { reason: store.reason }) } };
}

export const agentAccount = account;
export const agentKey = Keypair.fromSecret(agentSecret).publicKey();
