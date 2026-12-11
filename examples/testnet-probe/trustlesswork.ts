/**
 * Minimal client for the Trustless Work escrow API (V1, single release).
 *
 * Trustless Work never holds keys: every write endpoint returns an unsigned
 * transaction, the role that owns the step signs it locally, and the signed
 * transaction goes back through `/helper/send-transaction`. This client keeps
 * that shape: `sign` is a callback, so no secret ever enters this module.
 *
 * Reference: https://docs.trustlesswork.com (V1 is the only version on mainnet).
 */

export const TRUSTLESS_WORK_URLS = {
  "stellar:testnet": "https://dev.api.trustlesswork.com",
  "stellar:pubnet": "https://api.trustlesswork.com",
} as const;

export type TrustlessWorkErrorCode =
  | "TW_UNAUTHORIZED"
  | "TW_RATE_LIMITED"
  | "TW_REJECTED"
  | "TW_UNAVAILABLE"
  | "TW_UNEXPECTED_RESPONSE";

export class TrustlessWorkError extends Error {
  readonly code: TrustlessWorkErrorCode;
  readonly hint: string | undefined;
  readonly status: number | undefined;
  constructor(code: TrustlessWorkErrorCode, message: string, hint?: string, status?: number) {
    super(message);
    this.name = "TrustlessWorkError";
    this.code = code;
    this.hint = hint;
    this.status = status;
  }
}

export interface EscrowRoles {
  approver: string;
  serviceProvider: string;
  platformAddress: string;
  releaseSigner: string;
  disputeResolver: string;
  receiver: string;
}

export interface DeployEscrow {
  signer: string;
  engagementId: string;
  title: string;
  description: string;
  roles: EscrowRoles;
  /** Whole token units, as the API expects them. Never a fraction here. */
  amount: number;
  /** Percent kept by the platform address at release. */
  platformFee: number;
  milestones: { description: string }[];
  trustline: { address: string; symbol: string };
}

export interface TrustlessWorkOptions {
  baseUrl: string;
  apiKey: string;
  /** Signs a base64 transaction envelope with the key of `signer`. */
  sign: (unsignedXdr: string, signer: string) => string | Promise<string>;
  fetch?: typeof fetch;
}

type Json = Record<string, unknown>;

export function trustlessWork(options: TrustlessWorkOptions) {
  const doFetch = options.fetch ?? fetch;
  const base = options.baseUrl.replace(/\/+$/, "");

  async function call(method: "GET" | "POST", path: string, body?: Json): Promise<Json> {
    let res: Response;
    try {
      res = await doFetch(`${base}${path}`, {
        method,
        headers: { "content-type": "application/json", "x-api-key": options.apiKey },
        ...(body && { body: JSON.stringify(body) }),
      });
    } catch (error) {
      throw new TrustlessWorkError("TW_UNAVAILABLE", `could not reach Trustless Work: ${(error as Error).message}`, "retry later");
    }
    const text = await res.text();
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = undefined;
    }
    if (res.status === 401) {
      throw new TrustlessWorkError("TW_UNAUTHORIZED", "Trustless Work rejected the API key", "generate a key for this network in the Trustless Work dApp", 401);
    }
    if (res.status === 429) {
      throw new TrustlessWorkError("TW_RATE_LIMITED", "Trustless Work rate limit reached", "wait a minute: the limit is 50 requests per 60 seconds", 429);
    }
    if (!res.ok) {
      const detail = (json as { message?: unknown } | undefined)?.message;
      const message = Array.isArray(detail) ? detail.join("; ") : typeof detail === "string" ? detail : text.slice(0, 200);
      throw new TrustlessWorkError(res.status >= 500 ? "TW_UNAVAILABLE" : "TW_REJECTED", `${method} ${path}: ${message}`, undefined, res.status);
    }
    if (json === undefined || json === null || typeof json !== "object") {
      throw new TrustlessWorkError("TW_UNEXPECTED_RESPONSE", `${method} ${path} did not return a JSON object`);
    }
    return json as Json;
  }

  /** Build, sign locally, submit. Returns what `/helper/send-transaction` answers. */
  async function write(method: "POST", path: string, body: Json, signer: string): Promise<Json> {
    const built = await call(method, path, body);
    const unsigned = built.unsignedTransaction;
    if (typeof unsigned !== "string") {
      throw new TrustlessWorkError("TW_UNEXPECTED_RESPONSE", `${path} returned no unsignedTransaction`);
    }
    const signedXdr = await options.sign(unsigned, signer);
    const sent = await call("POST", "/helper/send-transaction", { signedXdr });
    if (sent.status !== undefined && sent.status !== "SUCCESS") {
      throw new TrustlessWorkError("TW_REJECTED", `${path}: the transaction was not accepted (${String(sent.message ?? sent.status)})`);
    }
    return sent;
  }

  return {
    /** Deploys and initializes an escrow contract. Returns its contract id. */
    async deploy(escrow: DeployEscrow): Promise<string> {
      const sent = await write("POST", "/deployer/single-release", escrow as unknown as Json, escrow.signer);
      if (typeof sent.contractId !== "string") {
        throw new TrustlessWorkError("TW_UNEXPECTED_RESPONSE", "the deploy answer carries no contractId");
      }
      return sent.contractId;
    },
    /** The service provider reports the milestone, with evidence. */
    changeMilestoneStatus(contractId: string, serviceProvider: string, newStatus: string, newEvidence: string): Promise<Json> {
      return write(
        "POST",
        "/escrow/single-release/change-milestone-status",
        { contractId, milestoneIndex: "0", newStatus, newEvidence, serviceProvider },
        serviceProvider,
      );
    },
    approveMilestone(contractId: string, approver: string): Promise<Json> {
      return write("POST", "/escrow/single-release/approve-milestone", { contractId, milestoneIndex: "0", approver }, approver);
    },
    /** Pays the receiver. Protocol and platform fees are deducted here. */
    releaseFunds(contractId: string, releaseSigner: string): Promise<Json> {
      return write("POST", "/escrow/single-release/release-funds", { contractId, releaseSigner }, releaseSigner);
    },
    dispute(contractId: string, signer: string): Promise<Json> {
      return write("POST", "/escrow/single-release/dispute-escrow", { contractId, signer }, signer);
    },
    resolveDispute(contractId: string, disputeResolver: string, distributions: { address: string; amount: number }[]): Promise<Json> {
      return write("POST", "/escrow/single-release/resolve-dispute", { contractId, disputeResolver, distributions }, disputeResolver);
    },
    /** The escrow as the contract stores it (not the indexer copy). */
    async get(contractId: string): Promise<Json | undefined> {
      const query = `contractIds=${encodeURIComponent(contractId)}&validateOnChain=true`;
      const found = (await call("GET", `/helper/get-escrow-by-contract-ids?${query}`)) as unknown;
      return Array.isArray(found) ? (found[0] as Json | undefined) : (found as Json);
    },
  };
}
