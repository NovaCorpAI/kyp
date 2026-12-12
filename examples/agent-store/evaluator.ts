/**
 * The evaluator: the owner's side of KYP, in a process the agent does not run.
 *
 * It holds the evaluator key (the second signature every payment of the agent
 * needs on chain) and the owner's escrow keys. The agent can only ask:
 *
 *   POST /intent   what the store asked for; answers allow, hold or block
 *   POST /verdict  the transfer the agent signed; answers the signed verdict
 *                  and the co-signed authorization, or refuses
 *
 * The owner decides held payments on the page at `/`.
 *
 * Policy of this demo: USDC only, 5 USDC per payment at most, and anything
 * from 2 USDC up waits for the owner in a Trustless Work escrow.
 */
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Address, Keypair, scValToNative, StrKey, xdr } from "@stellar/stellar-sdk";
import { newVerdictId, sha256Hex, signVerdict, type Check, type Verdict, type VerdictBody } from "kyp-protocol";
import { computeEntryAuthDigest, Ed25519Signer, signAuthEntryWithSigners } from "smart-account-kit";
import { inspectingSigner } from "../testnet-probe/escrow-signer.ts";
import { TRUSTLESS_WORK_URLS, trustlessWork } from "../testnet-probe/trustlesswork.ts";
import {
  DIGEST_SCHEME,
  ED25519_VERIFIER,
  formatUsdc,
  loadState,
  NETWORK,
  PASSPHRASE,
  PORTS,
  UNITS_PER_USDC,
  USDC_ISSUER,
  USDC_SAC,
  usdcBalance,
} from "./net.ts";

const POLICY = {
  text: "demo policy: USDC only, cap 5 USDC per payment, owner review from 2 USDC",
  capUnits: 5n * UNITS_PER_USDC,
  reviewFromUnits: 2n * UNITS_PER_USDC,
};

const state = loadState();
const evaluator = Keypair.fromSecret(state.evaluator);
const evaluatorKey = Buffer.from(evaluator.rawPublicKey()).toString("base64");

class Refusal extends Error {
  readonly code: string;
  readonly hint: string;
  readonly status: number;
  constructor(code: string, message: string, hint: string, status = 400) {
    super(message);
    this.code = code;
    this.hint = hint;
    this.status = status;
  }
}

interface Offer {
  payTo: string;
  amount: bigint;
  /** The exact text the store's requirement was hashed from. */
  text: string;
}

interface Intent {
  id: string;
  payer: string;
  offer: Offer;
  decision: "allow" | "hold";
  /** Where the agent may send the funds: the store, or the escrow of a hold. */
  destination: string;
  ref?: string;
  used: boolean;
}

interface HeldPayment {
  ref: string;
  escrow: string;
  payer: string;
  payee: string;
  amount: bigint;
  verdictHash: string;
  status: "awaiting-owner" | "released" | "refunded";
  closingVerdict?: string;
}

const intents = new Map<string, Intent>();
const holds = new Map<string, HeldPayment>();
const event = (name: string, detail: Record<string, unknown>): void =>
  console.log(JSON.stringify({ process: "evaluator", event: name, ...detail }));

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
  intent: Pick<Intent, "payer" | "offer">,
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
      evaluator: { id: "https://evaluator.example", alg: "ed25519", key: evaluatorKey },
      payer: `${NETWORK}:${intent.payer}`,
      payee: { account: `${NETWORK}:${intent.offer.payTo}` },
      amount: { value: String(intent.offer.amount), asset: `${NETWORK}/sep41:${USDC_SAC}`, decimals: 7 },
      rail: { protocol: "x402", network: NETWORK },
      policyHash: await sha256Hex(POLICY.text),
      offerHash: await sha256Hex(intent.offer.text),
      ...extra,
    },
    evaluator.rawSecretKey(),
  );
}

function escrowApi(expectContract?: string) {
  const apiKey = process.env.KYP_TRUSTLESSWORK_API_KEY;
  if (!apiKey) {
    throw new Refusal("ESCROW_UNAVAILABLE", "held payments need KYP_TRUSTLESSWORK_API_KEY", "set the Trustless Work testnet key", 503);
  }
  if (!state.approver || !state.resolver) {
    throw new Refusal("ESCROW_UNAVAILABLE", "the owner's escrow keys are missing", "run `node probe.ts hold --own` once in examples/testnet-probe", 503);
  }
  return trustlessWork({
    baseUrl: process.env.KYP_TRUSTLESSWORK_URL ?? TRUSTLESS_WORK_URLS[NETWORK],
    apiKey,
    sign: inspectingSigner([Keypair.fromSecret(state.approver), Keypair.fromSecret(state.resolver)], PASSPHRASE, expectContract),
  });
}

/** Phase 1: the agent says what the store asked for, before anything is signed. */
async function intent(body: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (body.payer !== state.account) {
    throw new Refusal("PAYER_UNKNOWN", "this evaluator serves one smart account", "send the payer this evaluator co-signs for", 403);
  }
  const offer = parseOffer(body.offer);
  const base = { payer: state.account, offer };

  if (offer.amount > POLICY.capUnits) {
    const verdict = await issue(base, "block", [
      { type: "policy.limits", result: "fail", code: "ABOVE_PAYMENT_CAP" },
      { type: "offer.match", result: "pass" },
    ]);
    event("blocked", { amount: formatUsdc(offer.amount), payee: offer.payTo, verdict: verdict.hash });
    return { decision: "block", code: "ABOVE_PAYMENT_CAP", verdict };
  }

  const id = randomBytes(8).toString("hex");
  if (offer.amount < POLICY.reviewFromUnits) {
    intents.set(id, { id, ...base, decision: "allow", destination: offer.payTo, used: false });
    return { decision: "allow", intent: id, destination: offer.payTo };
  }

  // Owner review: the money may only go to an escrow that pays this store on release.
  if (offer.amount % UNITS_PER_USDC !== 0n) {
    throw new Refusal("HOLD_UNSUPPORTED_AMOUNT", "the escrow API takes whole token amounts", "held payments must be whole USDC in this demo", 422);
  }
  const approver = Keypair.fromSecret(state.approver ?? "").publicKey();
  const ref = `kyp-${randomBytes(6).toString("hex")}`;
  const escrow = await escrowApi().deploy({
    signer: approver,
    engagementId: ref,
    title: "KYP held payment",
    description: "Agent payment held by a KYP verdict until its owner approves it",
    roles: {
      approver,
      serviceProvider: approver,
      platformAddress: approver,
      releaseSigner: approver,
      disputeResolver: Keypair.fromSecret(state.resolver!).publicKey(),
      receiver: offer.payTo,
    },
    amount: Number(offer.amount / UNITS_PER_USDC),
    platformFee: 0,
    milestones: [{ description: "Owner approves the held payment" }],
    trustline: { address: USDC_ISSUER, symbol: "USDC" },
  });
  if (!StrKey.isValidContract(escrow)) throw new Refusal("ESCROW_UNAVAILABLE", "the escrow API returned no contract", "retry", 502);
  intents.set(id, { id, ...base, decision: "hold", destination: escrow, ref, used: false });
  event("escrow.deployed", { ref, escrow, receiver: offer.payTo });
  return { decision: "hold", code: "ABOVE_REVIEW_THRESHOLD", intent: id, destination: escrow, ref };
}

/** Phase 2: the agent brings the transfer it signed. It is co-signed only if it is that payment. */
async function verdict(body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const found = typeof body.intent === "string" ? intents.get(body.intent) : undefined;
  if (!found || found.used) throw new Refusal("INTENT_UNKNOWN", "no open intent with that id", "call /intent first", 404);
  const { entry, expiration, ruleId } = body;
  if (typeof entry !== "string" || !Number.isInteger(expiration) || ruleId !== state.rules.usdc) {
    throw new Refusal("ENTRY_INVALID", "send entry, expiration and the USDC rule id", "sign the authorization under the payment rule");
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
  const matches = token === USDC_SAC && from === found.payer && to === found.destination && amount === found.offer.amount;
  if (!matches) {
    // The agent signed something other than what the store asked for.
    const blocked = await issue(found, "block", [
      { type: "policy.limits", result: "pass" },
      { type: "offer.match", result: "fail", code: "TRANSFER_DIFFERS_FROM_OFFER" },
    ]);
    event("blocked", { reason: "TRANSFER_DIFFERS_FROM_OFFER", verdict: blocked.hash });
    return { decision: "block", code: "TRANSFER_DIFFERS_FROM_OFFER", verdict: blocked };
  }

  const { authDigest } = computeEntryAuthDigest(PASSPHRASE, entry, expiration as number, [ruleId as number], DIGEST_SCHEME);
  const binding = { type: "stellar-auth" as const, payloadHash: authDigest.toString("hex") };
  const signed =
    found.decision === "allow"
      ? await issue(found, "allow", [{ type: "policy.limits", result: "pass" }, { type: "offer.match", result: "pass" }], { binding })
      : await issue(
          found,
          "hold",
          [
            { type: "policy.limits", result: "flag", code: "ABOVE_REVIEW_THRESHOLD" },
            { type: "offer.match", result: "pass" },
          ],
          { binding, hold: { route: "escrow", ref: found.ref!, account: `${NETWORK}:${found.destination}` } },
        );
  const cosigned = await signAuthEntryWithSigners(entry, [Ed25519Signer.fromSecret(evaluator.secret(), ED25519_VERIFIER)], {
    networkPassphrase: PASSPHRASE,
    authDigestScheme: DIGEST_SCHEME,
    contextRuleIds: [ruleId as number],
    expiration: expiration as number,
  });
  found.used = true;
  if (found.decision === "hold") {
    holds.set(found.ref!, {
      ref: found.ref!,
      escrow: found.destination,
      payer: found.payer,
      payee: found.offer.payTo,
      amount: found.offer.amount,
      verdictHash: signed.hash,
      status: "awaiting-owner",
    });
  }
  event("verdict", { decision: found.decision, amount: formatUsdc(found.offer.amount), verdict: signed.hash });
  return { decision: found.decision, verdict: signed, entry: cosigned };
}

function heldPayment(ref: string): HeldPayment {
  const held = holds.get(ref);
  if (!held) throw new Refusal("HOLD_UNKNOWN", "no held payment with that reference", "list them at /holds", 404);
  if (held.status !== "awaiting-owner") throw new Refusal("HOLD_CLOSED", `this payment was already ${held.status}`, "nothing to do", 409);
  return held;
}

/** The owner approves: the escrow pays the store and an allow verdict supersedes the hold (spec 4.2). */
async function approve(ref: string): Promise<Record<string, unknown>> {
  const held = heldPayment(ref);
  if ((await usdcBalance(held.escrow)) < held.amount) {
    throw new Refusal("HOLD_NOT_FUNDED", "the escrow has not received the payment", "the agent has not paid yet", 409);
  }
  const approver = Keypair.fromSecret(state.approver!).publicKey();
  const before = await usdcBalance(held.payee);
  const api = escrowApi(held.escrow);
  await api.changeMilestoneStatus(held.escrow, approver, "approved", `kyp-verdict:${held.verdictHash}`);
  await api.approveMilestone(held.escrow, approver);
  await api.releaseFunds(held.escrow, approver);
  const received = (await usdcBalance(held.payee)) - before;
  const closing = await signVerdict(
    {
      v: "kyp-verdict-0",
      id: newVerdictId(),
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
      decision: "allow",
      level: 0,
      checks: [
        { type: "policy.limits", result: "pass" },
        { type: "human.approval", result: "pass" },
      ],
      evaluator: { id: "https://evaluator.example", alg: "ed25519", key: evaluatorKey },
      payer: `${NETWORK}:${held.payer}`,
      payee: { account: `${NETWORK}:${held.payee}` },
      amount: { value: String(held.amount), asset: `${NETWORK}/sep41:${USDC_SAC}`, decimals: 7 },
      rail: { protocol: "x402", network: NETWORK },
      policyHash: await sha256Hex(POLICY.text),
      supersedes: held.verdictHash,
    },
    evaluator.rawSecretKey(),
  );
  held.status = "released";
  held.closingVerdict = closing.hash;
  event("released", { ref, receivedByStore: formatUsdc(received), supersedes: held.verdictHash, verdict: closing.hash });
  return { status: "released", receivedByStore: String(received), verdict: closing };
}

/** The owner rejects: a dispute is opened and the resolver sends the funds back to the account. */
async function reject(ref: string): Promise<Record<string, unknown>> {
  const held = heldPayment(ref);
  const approver = Keypair.fromSecret(state.approver!).publicKey();
  const resolver = Keypair.fromSecret(state.resolver!).publicKey();
  const before = await usdcBalance(held.payer);
  const api = escrowApi(held.escrow);
  await api.dispute(held.escrow, approver);
  await api.resolveDispute(held.escrow, resolver, [{ address: held.payer, amount: Number(held.amount / UNITS_PER_USDC) }]);
  const returned = (await usdcBalance(held.payer)) - before;
  held.status = "refunded";
  event("refunded", { ref, returnedToAccount: formatUsdc(returned) });
  return { status: "refunded", returnedToAccount: String(returned) };
}

const view = (h: HeldPayment) => ({ ...h, amount: String(h.amount), amountUsdc: formatUsdc(h.amount) });

const OWNER_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>KYP owner approvals</title>
<style>
  body{font:16px/1.5 system-ui,sans-serif;margin:0;background:#f6f5f1;color:#1c1b19}
  main{max-width:640px;margin:48px auto;padding:0 20px}
  h1{font-size:22px;margin:0 0 4px} .sub{color:#6b6860;margin:0 0 28px}
  .card{background:#fff;border:1px solid #e3e0d8;border-radius:12px;padding:20px;margin-bottom:16px}
  .amount{font-size:30px;font-weight:650;font-variant-numeric:tabular-nums}
  dl{display:grid;grid-template-columns:110px 1fr;gap:4px 12px;margin:14px 0;font-size:14px}
  dt{color:#6b6860} dd{margin:0;font-family:ui-monospace,monospace;overflow-wrap:anywhere}
  button{font:inherit;font-weight:600;border-radius:8px;padding:10px 18px;border:1px solid #1c1b19;cursor:pointer}
  .approve{background:#1c1b19;color:#fff;margin-right:8px} .reject{background:#fff}
  button:disabled{opacity:.5;cursor:wait}
  .status{font-weight:600} .released{color:#1f7a45} .refunded{color:#a23b2c} .empty{color:#6b6860}
</style></head><body><main>
<h1>Payments waiting for you</h1>
<p class="sub">Your agent wanted to pay these. The money is in escrow until you decide.</p>
<div id="list"></div>
<script>
const list = document.getElementById("list");
const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};
async function load() {
  const { holds } = await (await fetch("/holds")).json();
  list.replaceChildren();
  if (!holds.length) list.append(el("p", "empty", "Nothing is waiting."));
  for (const h of holds) {
    const card = el("div", "card");
    card.append(el("div", "amount", h.amountUsdc + " USDC"));
    const facts = el("dl");
    for (const [k, v] of [["To", h.payee], ["Escrow", h.escrow], ["Verdict", h.verdictHash], ["Reference", h.ref]]) {
      facts.append(el("dt", "", k), el("dd", "", v));
    }
    card.append(facts);
    if (h.status === "awaiting-owner") {
      for (const [action, label] of [["approve", "Approve"], ["reject", "Reject"]]) {
        const button = el("button", action, label);
        button.onclick = async () => {
          card.querySelectorAll("button").forEach((b) => (b.disabled = true));
          await fetch("/holds/" + encodeURIComponent(h.ref) + "/" + action, { method: "POST" });
          load();
        };
        card.append(button);
      }
    } else {
      const released = h.status === "released";
      card.append(el("span", "status " + (released ? "released" : "refunded"), released ? "Approved: the store was paid" : "Rejected: the money came back"));
    }
    list.append(card);
  }
}
load(); setInterval(() => { if (!document.querySelector("button:disabled")) load(); }, 3000);
</script></main></body></html>`;

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 100_000) throw new Refusal("BODY_TOO_LARGE", "request body too large", "send less", 413);
  }
  try {
    const parsed = JSON.parse(raw || "{}") as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // falls through
  }
  throw new Refusal("BODY_INVALID", "the body must be a JSON object", "send JSON");
}

const send = (res: ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
};

// Bound to localhost: the owner page has no login in this demo.
createServer(async (req, res) => {
  const path = new URL(req.url ?? "/", "http://localhost").pathname;
  try {
    if (req.method === "GET" && path === "/") return void res.writeHead(200, { "content-type": "text/html" }).end(OWNER_PAGE);
    if (req.method === "GET" && path === "/health") return send(res, 200, { ok: true, evaluatorKey, policy: POLICY.text });
    if (req.method === "GET" && path === "/holds") return send(res, 200, { holds: [...holds.values()].map(view) });
    if (req.method === "POST" && path === "/intent") return send(res, 200, await intent(await readJson(req)));
    if (req.method === "POST" && path === "/verdict") return send(res, 200, await verdict(await readJson(req)));
    const action = /^\/holds\/([\w-]+)\/(approve|reject)$/.exec(path);
    if (req.method === "POST" && action) {
      return send(res, 200, await (action[2] === "approve" ? approve(action[1]!) : reject(action[1]!)));
    }
    send(res, 404, { code: "NOT_FOUND", message: "no such route", hint: "see evaluator.ts" });
  } catch (error) {
    if (error instanceof Refusal) return send(res, error.status, { code: error.code, message: error.message, hint: error.hint });
    const message = (error as Error).message.split("\n")[0] ?? "error";
    event("error", { message });
    send(res, 500, { code: "EVALUATOR_ERROR", message, hint: "see the evaluator log" });
  }
}).listen(PORTS.evaluator, "127.0.0.1", () => event("listening", { port: PORTS.evaluator, policy: POLICY.text }));
