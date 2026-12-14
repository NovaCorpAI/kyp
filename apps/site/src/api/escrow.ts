/**
 * The hosted demo's door to Trustless Work, the escrow that holds a payment
 * while its owner reviews it. It holds the escrow API key and no signing key:
 * it asks the API to build a transaction, hands it back unsigned, and submits
 * what the owner of that step signed. It cannot move anything by itself.
 *
 *   { op: "build", step: "deploy",  payer, reviewer, amount, ref }  an escrow that pays the demo store, signed by the evaluator
 *   { op: "build", step: "report" | "approve" | "release" | "dispute", escrow, signer, evidence? }  the reviewer's steps
 *   { op: "build", step: "resolve", escrow, payer, amount }         the refund, signed by the evaluator
 *   { op: "send",  signedXdr }                                      submits a signed escrow transaction
 *
 * The roles of every escrow built here are fixed: the reviewer approves and
 * releases, the store receives, and the evaluator can only resolve a dispute.
 */
import { StrKey, TransactionBuilder } from "@stellar/stellar-sdk";
import { endpoint, EVALUATOR, PASSPHRASE, Refusal, STORE, type Body } from "./shared.ts";

const API = "https://dev.api.trustlesswork.com";
const USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";

async function call(method: "GET" | "POST", path: string, body?: Body): Promise<Body> {
  const apiKey = process.env.KYP_TRUSTLESSWORK_API_KEY;
  if (!apiKey) throw new Refusal("DEMO_NOT_CONFIGURED", "KYP_TRUSTLESSWORK_API_KEY is not set", "the host has not loaded the escrow API key yet", 503);
  let res: Response;
  try {
    res = await fetch(`${API}${path}`, {
      method,
      headers: { "content-type": "application/json", "x-api-key": apiKey },
      ...(body && { body: JSON.stringify(body) }),
    });
  } catch {
    throw new Refusal("ESCROW_UNAVAILABLE", "could not reach Trustless Work", "try again later", 502);
  }
  const text = await res.text();
  let json: unknown;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = undefined;
  }
  if (res.status === 401) throw new Refusal("DEMO_NOT_CONFIGURED", "Trustless Work rejected the API key", "load a testnet key from the Trustless Work dApp", 503);
  if (res.status === 429) throw new Refusal("RATE_LIMITED", "the escrow API is busy", "wait 60 seconds and try again", 429, 60);
  if (!res.ok) {
    const detail = (json as { message?: unknown } | undefined)?.message;
    const message = Array.isArray(detail) ? detail.join("; ") : typeof detail === "string" ? detail : text.slice(0, 200);
    throw new Refusal(res.status >= 500 ? "ESCROW_UNAVAILABLE" : "ESCROW_REJECTED", `Trustless Work: ${message}`, "check the escrow's state", res.status >= 500 ? 502 : 409);
  }
  if (typeof json !== "object" || json === null) throw new Refusal("ESCROW_UNAVAILABLE", "Trustless Work answered something unexpected", "try again later", 502);
  return json as Body;
}

const contract = (value: unknown, name: string): string => {
  if (typeof value !== "string" || !StrKey.isValidContract(value)) throw new Refusal("ESCROW_REQUEST_INVALID", `${name} must be a contract address`, "send a C... address");
  return value;
};
const key = (value: unknown, name: string): string => {
  if (typeof value !== "string" || !StrKey.isValidEd25519PublicKey(value)) throw new Refusal("ESCROW_REQUEST_INVALID", `${name} must be a Stellar account`, "send a G... address");
  return value;
};
/** Whole USDC, as the escrow API takes amounts. */
const whole = (value: unknown): number => {
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > 5) {
    throw new Refusal("ESCROW_REQUEST_INVALID", "amount must be 1 to 5 whole USDC", "this demo holds small payments only");
  }
  return value as number;
};

async function build(body: Body): Promise<Body> {
  const { step } = body;
  let built: Body;
  if (step === "deploy") {
    const payer = contract(body.payer, "payer");
    const reviewer = key(body.reviewer, "reviewer");
    if (typeof body.ref !== "string" || !/^kyp-[0-9a-f]{12}$/.test(body.ref)) throw new Refusal("ESCROW_REQUEST_INVALID", "ref must be kyp- and 12 hex digits", "see escrow.ts");
    built = await call("POST", "/deployer/single-release", {
      signer: EVALUATOR,
      engagementId: body.ref,
      title: "KYP held payment",
      description: `Agent payment from ${payer}, held by a KYP verdict until its owner approves it`,
      roles: {
        approver: reviewer,
        serviceProvider: reviewer,
        releaseSigner: reviewer,
        platformAddress: STORE,
        disputeResolver: EVALUATOR,
        receiver: STORE,
      },
      amount: whole(body.amount),
      platformFee: 0,
      milestones: [{ description: "Owner approves the held payment" }],
      trustline: { address: USDC_ISSUER, symbol: "USDC" },
    });
  } else if (step === "resolve") {
    const contractId = contract(body.escrow, "escrow");
    built = await call("POST", "/escrow/single-release/resolve-dispute", {
      contractId,
      disputeResolver: EVALUATOR,
      distributions: [{ address: contract(body.payer, "payer"), amount: whole(body.amount) }],
    });
  } else {
    const contractId = contract(body.escrow, "escrow");
    const signer = key(body.signer, "signer");
    if (step === "report") {
      if (typeof body.evidence !== "string" || !/^kyp-verdict:[0-9a-f]{64}$/.test(body.evidence)) {
        throw new Refusal("ESCROW_REQUEST_INVALID", "evidence must name the hold verdict", "send kyp-verdict:<hash>");
      }
      built = await call("POST", "/escrow/single-release/change-milestone-status", {
        contractId,
        milestoneIndex: "0",
        newStatus: "approved",
        newEvidence: body.evidence,
        serviceProvider: signer,
      });
    } else if (step === "approve") {
      built = await call("POST", "/escrow/single-release/approve-milestone", { contractId, milestoneIndex: "0", approver: signer });
    } else if (step === "release") {
      built = await call("POST", "/escrow/single-release/release-funds", { contractId, releaseSigner: signer });
    } else if (step === "dispute") {
      built = await call("POST", "/escrow/single-release/dispute-escrow", { contractId, signer });
    } else {
      throw new Refusal("ESCROW_REQUEST_INVALID", "unknown step", "see escrow.ts");
    }
  }
  if (typeof built.unsignedTransaction !== "string") throw new Refusal("ESCROW_UNAVAILABLE", "Trustless Work returned no transaction", "try again later", 502);
  return { unsignedXdr: built.unsignedTransaction };
}

export default endpoint("escrow", 60, async (body: Body): Promise<Body> => {
  if (body.op === "build") return build(body);
  if (body.op !== "send") throw new Refusal("OP_UNKNOWN", "op must be build or send", "see escrow.ts");
  const { signedXdr } = body;
  if (typeof signedXdr !== "string" || signedXdr.length > 40_000) throw new Refusal("ESCROW_REQUEST_INVALID", "signedXdr must be a signed transaction", "sign what build returned");
  // This door relays escrow calls only: one contract call per transaction.
  try {
    const tx = TransactionBuilder.fromXDR(signedXdr, PASSPHRASE);
    if ("innerTransaction" in tx || tx.operations.length !== 1 || tx.operations[0]?.type !== "invokeHostFunction") throw new Error();
  } catch {
    throw new Refusal("ESCROW_REQUEST_INVALID", "not an escrow transaction", "sign what build returned");
  }
  const sent = await call("POST", "/helper/send-transaction", { signedXdr });
  if (sent.status !== undefined && sent.status !== "SUCCESS") {
    throw new Refusal("ESCROW_REJECTED", `the network did not accept the escrow transaction (${String(sent.message ?? sent.status).slice(0, 200)})`, "check the escrow's state", 409);
  }
  console.log(JSON.stringify({ process: "escrow", event: "sent", contractId: typeof sent.contractId === "string" ? sent.contractId : undefined }));
  return { status: "SUCCESS", ...(typeof sent.contractId === "string" && { contractId: sent.contractId }) };
});
