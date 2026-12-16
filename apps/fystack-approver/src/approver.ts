/**
 * The decision behind the callback, without HTTP or JWTs: keeps the verdicts
 * an agent presented and answers each cosigner request with approve or
 * reject. Default deny: whatever cannot be verified is rejected.
 */
import { validateVerdict, verifyVerdict, type PresentedPayment, type Verdict } from "kyp-protocol";
import { readPayment, TransactionError, type StellarNetwork } from "./stellar.ts";

export interface ApproverConfig {
  /** Base64 public keys of the evaluators whose verdicts count. */
  trustedKeys: readonly string[];
  /** The one Stellar network this server approves payments on. */
  network: StellarNetwork;
  /** `rail.protocol` a verdict must carry for these payments. Defaults to `stellar`. */
  railProtocol?: string;
  /** Approve wallet creation. Off by default. */
  allowKeygen?: boolean;
  /** Approve a change of the signing committee. Off by default. */
  allowReshare?: boolean;
  /** How many presented verdicts are kept. Defaults to 1000. */
  maxVerdicts?: number;
  now?: () => Date;
  log?: (event: Record<string, unknown>) => void;
}

/** The claims of a cosigner request this server reads. */
export interface CosignerRequest {
  request_id: string;
  operation: string;
  protocol?: string;
  key_id?: string;
  signing_input?: string;
  signing_context?: { tx?: { raw?: unknown } };
}

export type Decision = { action: "approve" } | { action: "pong" } | { action: "reject"; reason: string };

export type PresentResult = { ok: true; verdict: string } | { ok: false; error: { code: string; message: string; hint: string } };

const reject = (code: string, detail: string): Decision => ({ action: "reject", reason: `${code}: ${detail}`.slice(0, 1024) });

export interface Approver {
  /** Stores a verdict so a later signing request can be matched to it. */
  present(input: unknown): PresentResult;
  /** Answers one cosigner request. The same `request_id` always gets the same answer. */
  decide(request: CosignerRequest): Promise<Decision>;
}

export function createApprover(config: ApproverConfig): Approver {
  const verdicts = new Map<string, Verdict>();
  const decided = new Map<string, Decision>();
  /** Verdict id and evaluator key, to the request that used it. */
  const used = new Map<string, string>();
  const now = config.now ?? (() => new Date());
  const railProtocol = config.railProtocol ?? "stellar";
  const maxVerdicts = config.maxVerdicts ?? 1000;

  const dropExpired = (): void => {
    const time = now().getTime();
    for (const [hash, verdict] of verdicts) {
      if (Date.parse(verdict.body.expiresAt) <= time) verdicts.delete(hash);
    }
  };

  const sign = async (request: CosignerRequest): Promise<Decision> => {
    if (request.protocol !== "EdDSA") return reject("PROTOCOL_UNSUPPORTED", "Stellar payments are signed with EdDSA");
    const raw = request.signing_context?.tx?.raw;
    if (typeof request.signing_input !== "string" || typeof raw !== "string") {
      return reject("TRANSACTION_NOT_PROVIDED", "the request carries no transaction to check the signing input against");
    }
    let payment: PresentedPayment;
    try {
      payment = readPayment(raw, Buffer.from(request.signing_input, "base64"), config.network, railProtocol);
    } catch (error) {
      if (error instanceof TransactionError) return reject(error.code, error.message);
      throw error;
    }
    dropExpired();
    // Verdicts that speak about this payer and this amount; the verifier decides the rest.
    const candidates = [...verdicts.values()].filter(
      (v) => v.body.payer === payment.payer && v.body.amount.asset === payment.amount.asset && BigInt(v.body.amount.value) === BigInt(payment.amount.value),
    );
    let refusal: Decision | undefined;
    for (const verdict of candidates) {
      const result = await verifyVerdict(verdict, {
        trustedKeys: config.trustedKeys,
        payment,
        now: now(),
        hasSettled: (id, key) => {
          const by = used.get(`${key}:${id}`);
          return by !== undefined && by !== request.request_id;
        },
      });
      if (result.ok) {
        used.set(`${verdict.body.evaluator.key}:${verdict.body.id}`, request.request_id);
        config.log?.({ process: "fystack-approver", event: "approve", request: request.request_id, verdict: verdict.hash, decision: result.decision });
        return { action: "approve" };
      }
      refusal ??= reject(result.error.code, result.error.message);
    }
    return refusal ?? reject("VERDICT_MISSING", "no presented verdict covers this payer, asset and amount");
  };

  return {
    present(input) {
      const malformed = validateVerdict(input);
      if (malformed) return { ok: false, error: { code: malformed.code, message: malformed.message, hint: malformed.hint ?? "send the verdict exactly as the evaluator returned it" } };
      const verdict = input as Verdict;
      if (!config.trustedKeys.includes(verdict.body.evaluator.key)) {
        return { ok: false, error: { code: "KYP_UNTRUSTED_EVALUATOR", message: "the evaluator key is not in the trusted list", hint: "ask the evaluator this wallet's owner configured" } };
      }
      dropExpired();
      if (!verdicts.has(verdict.hash) && verdicts.size >= maxVerdicts) {
        return { ok: false, error: { code: "VERDICT_STORE_FULL", message: "too many verdicts are waiting", hint: "retry after some of them expire" } };
      }
      verdicts.set(verdict.hash, verdict);
      return { ok: true, verdict: verdict.hash };
    },

    async decide(request) {
      if (request.operation === "PING") return { action: "pong" };
      const earlier = decided.get(request.request_id);
      if (earlier) return earlier;
      let decision: Decision;
      if (request.operation === "SIGN") decision = await sign(request);
      else if (request.operation === "KEYGEN") decision = config.allowKeygen ? { action: "approve" } : reject("KEYGEN_NOT_ALLOWED", "wallet creation is turned off on this server");
      else if (request.operation === "RESHARE") decision = config.allowReshare ? { action: "approve" } : reject("RESHARE_NOT_ALLOWED", "committee changes are turned off on this server");
      else decision = reject("OPERATION_UNKNOWN", `unknown operation ${String(request.operation)}`);
      if (decision.action === "reject") {
        config.log?.({ process: "fystack-approver", event: "reject", request: request.request_id, operation: request.operation, reason: decision.reason });
      }
      if (decided.size >= 10_000) decided.delete(decided.keys().next().value as string);
      decided.set(request.request_id, decision);
      return decision;
    },
  };
}
