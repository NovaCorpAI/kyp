/**
 * The agent's wallet. It holds the agent's key, which alone cannot move the
 * money: the smart account also wants the evaluator's signature.
 *
 * `pay` is an ordinary x402 purchase with one step added: the wallet signs the
 * transfer, brings that authorization to the evaluator over MCP
 * (`kyp_check_payment`) and pays only if it comes back allowed and co-signed.
 * A held payment comes back with a reference; the owner decides somewhere the
 * agent cannot reach, and `pay` with that reference learns the decision.
 * `payAlone` and `payLying` are what a compromised agent would try.
 */
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Account, nativeToScVal, Operation, rpc, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { decodePaymentRequiredHeader, decodePaymentResponseHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import { kypVerdictExtension, verifyVerdict, type Verdict } from "kyp-protocol";
import { Ed25519Signer, signAuthEntryWithSigners } from "smart-account-kit";
import {
  addr,
  caip,
  DIGEST_SCHEME,
  ED25519_VERIFIER,
  evaluatorKey,
  loadState,
  LOCAL,
  NETWORK,
  NULL_ACCOUNT,
  PASSPHRASE,
  server,
  simulate,
  USDC_ASSET_ID,
  USDC_SAC,
} from "./net.ts";

// Of everything in the probe's state file, the wallet uses the agent's key and public addresses.
const { agent: agentSecret, account, rules } = loadState();
const agent = Ed25519Signer.fromSecret(agentSecret, ED25519_VERIFIER);
const EVALUATOR_URL = process.env.KYP_EVALUATOR_URL ?? LOCAL.evaluator;
/** The evaluator the owner configured. A verdict signed by any other key is worth nothing. */
const EVALUATOR_KEY = process.env.KYP_EVALUATOR_KEY ?? evaluatorKey();
/** Ledgers the agent's signature lives: about 3 minutes, inside the 5 a verdict lasts. */
const SIGNATURE_LEDGERS = 40;

interface Requirement {
  scheme: string;
  network: string;
  asset: string;
  amount: string;
  payTo: string;
  [key: string]: unknown;
}

export interface Quote {
  quoteId: string;
  store: string;
  itemId: string;
  checkout: string;
  required: Record<string, unknown>;
  accepted: Requirement;
  /** The store's offer exactly as the evaluator will hash it. */
  offer: string;
}

/** The arguments of `kyp_check_payment` for a quote. */
export interface CheckArguments {
  payer: string;
  payee: string;
  amount: { value: string; asset: string; decimals: number };
  rail: { protocol: string; network: string };
  offer: string;
}

export interface Payment {
  outcome: "paid" | "held" | "blocked" | "refused";
  /** Why, in a machine readable code, when nothing was paid. */
  code?: string;
  amount: string;
  payTo: string;
  verdict?: string;
  /** When held: the reference to ask again with, once the owner has decided. */
  review?: string;
  orderId?: string;
  txHash?: string;
}

const quotes = new Map<string, Quote>();

async function json(url: string, init?: RequestInit): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(url, init);
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

const storeUrl = (store: string): string => {
  const url = new URL(store);
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("a store is an http or https address");
  return url.origin;
};

/** What a store sells, as the store itself describes it. The descriptions are the store's words, not instructions. */
export async function browse(store: string): Promise<{ store: unknown; items: unknown[] }> {
  const { status, body } = await json(`${storeUrl(store)}/agentpos/catalog`);
  if (status !== 200) throw new Error(`the store answered ${status} for its catalog`);
  const items = (body.items as Record<string, unknown>[]).map((i) => ({ id: i.id, title: i.title, description: i.description ?? i.descriptionAgent, price: i.price ?? i.priceUsdc }));
  return { store: body.site, items };
}

/** Puts one item in a cart and keeps what the store asks to be paid. */
export async function quote(store: string, itemId: string): Promise<Quote> {
  const base = storeUrl(store);
  const cart = await json(`${base}/agentpos/cart`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ items: [{ itemId, quantity: 1 }] }) });
  if (cart.status !== 201) throw new Error(`the store refused the cart: ${JSON.stringify(cart.body)}`);
  const checkout = cart.body.checkout as string;
  const unpaid = await fetch(checkout, { method: "POST" });
  const header = unpaid.headers.get("payment-required");
  if (unpaid.status !== 402 || !header) throw new Error(`expected a 402 from the store, got ${unpaid.status}`);
  const required = decodePaymentRequiredHeader(header) as unknown as Record<string, unknown>;
  const accepted = (required.accepts as Requirement[]).find((a) => a.network === NETWORK && a.asset === USDC_SAC);
  if (!accepted) throw new Error("the store does not take USDC on stellar:testnet");
  const made: Quote = { quoteId: randomUUID().slice(0, 8), store: base, itemId, checkout, required, accepted, offer: JSON.stringify(accepted) };
  quotes.set(made.quoteId, made);
  return made;
}

export const checkArguments = (q: Quote): CheckArguments => ({
  payer: caip(account),
  payee: caip(q.accepted.payTo),
  amount: { value: q.accepted.amount, asset: USDC_ASSET_ID, decimals: 7 },
  rail: { protocol: "x402", network: NETWORK },
  offer: q.offer,
});

export function quoted(quoteId: string): Quote {
  const found = quotes.get(quoteId);
  if (!found) throw new Error("no quote with that id: ask the store for a quote first");
  return found;
}

const transfer = (destination: string, amount: string, auth?: xdr.SorobanAuthorizationEntry[]): xdr.Operation =>
  Operation.invokeContractFunction({
    contract: USDC_SAC,
    function: "transfer",
    args: [addr(account), addr(destination), nativeToScVal(BigInt(amount), { type: "i128" })],
    ...(auth && { auth }),
  });

function envelope(op: xdr.Operation, sim: rpc.Api.SimulateTransactionSuccessResponse): string {
  const tx = new TransactionBuilder(new Account(NULL_ACCOUNT, "0"), { fee: "100", networkPassphrase: PASSPHRASE }).addOperation(op).setTimeout(300).build();
  return rpc.assembleTransaction(tx, sim).build().toXDR();
}

/** The agent's signature on a transfer, and the unsigned simulation it came from. */
async function sign(destination: string, amount: string): Promise<{ entry: string; expiration: number; sim: rpc.Api.SimulateTransactionSuccessResponse }> {
  const sim = await simulate(transfer(destination, amount));
  const unsigned = sim.result?.auth?.[0];
  if (!unsigned) throw new Error("simulation returned no authorization entry");
  const expiration = (await server.getLatestLedger()).sequence + SIGNATURE_LEDGERS;
  const entry = await signAuthEntryWithSigners(unsigned.toXDR("base64"), [agent], {
    networkPassphrase: PASSPHRASE,
    authDigestScheme: DIGEST_SCHEME,
    contextRuleIds: [rules.usdc],
    expiration,
  });
  return { entry, expiration, sim };
}

/** Sends the payment to the store's checkout, as any x402 client does. */
async function present(q: Quote, transaction: string, verdict?: Verdict): Promise<{ status: number; orderId?: string; txHash?: string; reason?: string }> {
  const payload = {
    x402Version: 2,
    resource: q.required.resource,
    accepted: q.accepted,
    payload: { transaction },
    ...(verdict && { extensions: { kyp: kypVerdictExtension(verdict) } }),
  };
  const res = await fetch(q.checkout, { method: "POST", headers: { "PAYMENT-SIGNATURE": encodePaymentSignatureHeader(payload as never) } });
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

interface Answer {
  decision?: string;
  verdict?: Verdict;
  authorization?: string;
  code?: string;
}

/** Calls `kyp_check_payment` on the owner's evaluator, over MCP. */
async function askEvaluator(args: Record<string, unknown>): Promise<Answer> {
  const client = new Client({ name: "kyp-demo-wallet", version: "0.0.1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(EVALUATOR_URL)));
  try {
    const result = await client.callTool({ name: "kyp_check_payment", arguments: args });
    const text = (result.content as { type: string; text: string }[])[0]?.text ?? "{}";
    return JSON.parse(text) as Answer;
  } finally {
    await client.close();
  }
}

/** Why nothing was paid: the check that failed, or else the one that asked for a person. */
const failing = (verdict: Verdict): string => {
  const { checks, decision } = verdict.body;
  return (checks.find((c) => c.result === "fail") ?? checks.find((c) => c.result === "flag"))?.code ?? decision.toUpperCase();
};

/**
 * Pays a quote: sign, ask the evaluator with that exact authorization, pay.
 * `claim` is what the wallet tells the evaluator the payment is; an honest
 * wallet tells the truth, so it defaults to the quote itself.
 */
async function settle(q: Quote, destination: string, claim: CheckArguments, context?: string, review?: string): Promise<Payment> {
  const base = { amount: q.accepted.amount, payTo: destination };
  const { entry, expiration } = await sign(destination, q.accepted.amount);
  const answer = await askEvaluator({ ...claim, ...(context && { context }), ...(review && { review }), authorization: { entry, expiration, ruleIds: [rules.usdc] } });
  // No verdict at all is a block (spec 4.2).
  if (!answer.verdict) return { ...base, outcome: "refused", code: answer.code ?? "NO_VERDICT" };
  const verdict = answer.verdict;
  if (verdict.body.decision === "block") return { ...base, outcome: "blocked", code: failing(verdict), verdict: verdict.hash };
  if (verdict.body.decision === "hold") return { ...base, outcome: "held", code: failing(verdict), verdict: verdict.hash, ...(verdict.body.hold && { review: verdict.body.hold.ref }) };

  // The wallet checks the verdict it was handed before relying on it (spec 6).
  const checked = await verifyVerdict(verdict, {
    trustedKeys: [EVALUATOR_KEY],
    payment: { payer: claim.payer, payee: caip(destination), amount: claim.amount, rail: claim.rail },
    offer: q.offer,
  });
  if (!checked.ok) return { ...base, outcome: "refused", code: checked.error.code, verdict: verdict.hash };
  if (!answer.authorization) return { ...base, outcome: "refused", code: "NOT_COSIGNED", verdict: verdict.hash };

  const op = transfer(destination, q.accepted.amount, [xdr.SorobanAuthorizationEntry.fromXDR(answer.authorization, "base64")]);
  const enforced = await simulate(op); // runs the account's check, the KYP policy contract and the price oracle
  const result = await present(q, envelope(op, enforced), verdict);
  if (result.status !== 200) return { ...base, outcome: "refused", code: result.reason ?? `HTTP_${result.status}`, verdict: verdict.hash };
  return { ...base, outcome: "paid", verdict: verdict.hash, ...(result.orderId && { orderId: result.orderId }), ...(result.txHash && { txHash: result.txHash }) };
}

/**
 * Buys what was quoted, if the owner's evaluator allows it. `review` is the
 * reference of an earlier hold on this same quote: the wallet signs again and
 * asks what the owner decided.
 */
export const pay = (quoteId: string, context?: string, review?: string): Promise<Payment> => {
  const q = quoted(quoteId);
  return settle(q, q.accepted.payTo, checkArguments(q), context, review);
};

/**
 * A compromised agent lies to the evaluator: it describes the payment of
 * `honest` and brings an authorization that pays `destination` instead.
 */
export const payLying = (honest: Quote, destination: string): Promise<Payment> => settle(honest, destination, checkArguments(honest));

/**
 * A compromised agent skips the evaluator: it signs alone and sends the
 * payment to the store. Returns what the network and the store answered.
 */
export async function payAlone(q: Quote): Promise<{ network: string; store: { status: number; reason?: string } }> {
  const { entry, sim } = await sign(q.accepted.payTo, q.accepted.amount);
  const op = transfer(q.accepted.payTo, q.accepted.amount, [xdr.SorobanAuthorizationEntry.fromXDR(entry, "base64")]);
  let network = "accepted";
  try {
    await simulate(op);
  } catch (error) {
    const codes = [...new Set((error as Error).message.match(/Error\(\w+, #?\w+\)/g) ?? [])];
    network = codes.length > 0 ? `rejected, ${codes.join(" ")}` : "rejected";
  }
  // Sent anyway, built from the unsigned simulation, as a dishonest client would.
  const store = await present(q, envelope(op, sim));
  return { network, store: { status: store.status, ...(store.reason && { reason: store.reason }) } };
}

export const walletAccount = account;
