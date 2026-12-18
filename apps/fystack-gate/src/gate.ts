/**
 * The decision of the gate, without HTTP: given a verdict, either ask the
 * Fystack wallet for exactly the payment the verdict describes, or refuse.
 *
 * The caller sends nothing but the verdict. Payee and amount are read from
 * its signed body, so an agent cannot ask for a different payment than the
 * one the evaluator allowed. Default deny: whatever does not verify is refused.
 */
import { validateVerdict, verifyVerdict, type PresentedPayment, type Verdict } from "kyp-protocol";
import { FystackError, type Withdrawal } from "./fystack.ts";

/** The two Fystack calls the gate makes, bound to its credential. */
export interface WalletClient {
  request(input: { walletId: string; assetId: string; amount: string; recipient: string; idempotency: string }): Promise<Withdrawal>;
  status(walletId: string, id: string): Promise<Withdrawal>;
}

export interface GateConfig {
  /** Base64 public keys of the evaluators whose verdicts count. Configured, never taken from a verdict. */
  trustedKeys: readonly string[];
  /** CAIP-2 network of the wallet, for example `stellar:testnet`. */
  network: string;
  /** The wallet's own address on that network. */
  payer: string;
  /** Fystack's id of the wallet. */
  walletId: string;
  /** Assets the wallet may pay, by KYP asset id, with Fystack's id of the same asset. */
  assets: Readonly<Record<string, { fystackId: string; decimals: number }>>;
  /** `rail.protocol` a verdict must carry. Defaults to `stellar`. */
  railProtocol?: string;
  wallet: WalletClient;
  now?: () => Date;
  log?: (event: Record<string, unknown>) => void;
}

export interface GateError {
  code: string;
  message: string;
  hint: string;
}

export type GateResult<T> = { ok: true; value: T } | { ok: false; status: number; error: GateError; retryAfter?: number };

export interface Paid {
  /** Hash of the verdict that authorized the payment. */
  verdict: string;
  withdrawal: Withdrawal;
}

export interface Gate {
  /** Pays what `verdict` allows. The same verdict always leads to the same single withdrawal. */
  pay(verdict: unknown): Promise<GateResult<Paid>>;
  /** Reads a withdrawal of this wallet. */
  status(id: string): Promise<GateResult<Withdrawal>>;
}

const STELLAR_ACCOUNT = /^G[A-Z2-7]{55}$/;
const WITHDRAWAL_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const MAX_REMEMBERED = 10_000;

const refuse = (status: number, code: string, message: string, hint: string, retryAfter?: number): { ok: false; status: number; error: GateError; retryAfter?: number } => ({
  ok: false,
  status,
  error: { code, message, hint },
  ...(retryAfter !== undefined && { retryAfter }),
});

const fromFystack = (error: unknown): ReturnType<typeof refuse> => {
  if (!(error instanceof FystackError)) throw error;
  if (error.code === "FYSTACK_RATE_LIMITED") return refuse(429, error.code, error.message, error.hint, error.retryAfter ?? 30);
  return refuse(error.code === "FYSTACK_DENIED" ? 403 : 502, error.code, error.message, error.hint);
};

/** `units` of the smallest unit as the decimal string Fystack takes. Exact: no float is involved. */
export function toDecimal(units: bigint, decimals: number): string {
  const text = units.toString().padStart(decimals + 1, "0");
  const whole = text.slice(0, text.length - decimals);
  const fraction = decimals === 0 ? "" : text.slice(-decimals).replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole;
}

export function createGate(config: GateConfig): Gate {
  const now = config.now ?? (() => new Date());
  const railProtocol = config.railProtocol ?? "stellar";
  /** Verdict id and evaluator key, to the hash of the verdict that used it. */
  const used = new Map<string, string>();
  /** Verdict hash to its payment, so a repeat gets the same answer and never a second withdrawal. */
  const payments = new Map<string, Promise<GateResult<Paid>>>();

  const remember = <V>(map: Map<string, V>, key: string, value: V): void => {
    if (map.size >= MAX_REMEMBERED) map.delete(map.keys().next().value as string);
    map.set(key, value);
  };

  const payOnce = async (verdict: Verdict): Promise<GateResult<Paid>> => {
    const { body } = verdict;
    const asset = config.assets[body.amount.asset];
    if (!asset || asset.decimals !== body.amount.decimals) {
      return refuse(422, "ASSET_NOT_CONFIGURED", `this wallet does not pay ${body.amount.asset} with ${body.amount.decimals} decimals`, "ask for a verdict in an asset the gate lists");
    }
    // Payer and rail are the gate's own; payee and amount are the verdict's. The verifier compares both sides.
    const destination = body.decision === "hold" ? (body.hold?.account ?? body.payee.account) : body.payee.account;
    const payment: PresentedPayment = {
      payer: `${config.network}:${config.payer}`,
      payee: destination,
      amount: body.amount,
      rail: { protocol: railProtocol, network: config.network },
    };
    const checked = await verifyVerdict(verdict, {
      trustedKeys: config.trustedKeys,
      payment,
      now: now(),
      hasSettled: (id, key) => {
        const by = used.get(`${key}:${id}`);
        return by !== undefined && by !== verdict.hash;
      },
    });
    if (!checked.ok) {
      config.log?.({ process: "fystack-gate", event: "refuse", verdict: verdict.hash, code: checked.error.code });
      return refuse(422, checked.error.code, checked.error.message, checked.error.hint ?? "ask the evaluator for a new verdict for this exact payment");
    }
    if (checked.decision !== "allow") {
      return refuse(422, "KYP_HOLD_ESCROW_UNSUPPORTED", "the verdict routes the payment to an escrow", "this gate pays only on allow");
    }
    const prefix = `${config.network}:`;
    const recipient = checked.destination.startsWith(prefix) ? checked.destination.slice(prefix.length) : "";
    if (!STELLAR_ACCOUNT.test(recipient)) {
      return refuse(422, "PAYEE_UNSUPPORTED", "the payee is not a Stellar account on this wallet's network", `the payee must be ${prefix}G...`);
    }
    remember(used, `${body.evaluator.key}:${body.id}`, verdict.hash);
    try {
      const withdrawal = await config.wallet.request({
        walletId: config.walletId,
        assetId: asset.fystackId,
        amount: toDecimal(BigInt(body.amount.value), asset.decimals),
        recipient,
        // One verdict, one payment: Fystack itself refuses to pay twice for the same key.
        idempotency: verdict.hash,
      });
      config.log?.({ process: "fystack-gate", event: "pay", verdict: verdict.hash, withdrawal: withdrawal.id, status: withdrawal.status });
      return { ok: true, value: { verdict: verdict.hash, withdrawal } };
    } catch (error) {
      const refusal = fromFystack(error);
      config.log?.({ process: "fystack-gate", event: "fystack_error", verdict: verdict.hash, code: refusal.error.code });
      return refusal;
    }
  };

  return {
    async pay(input) {
      const malformed = validateVerdict(input);
      if (malformed) return refuse(422, malformed.code, malformed.message, malformed.hint ?? "send the verdict exactly as the evaluator returned it");
      const verdict = input as Verdict;
      const earlier = payments.get(verdict.hash);
      if (earlier) return earlier;
      const attempt = payOnce(verdict);
      remember(payments, verdict.hash, attempt);
      const result = await attempt.catch((error: unknown) => {
        payments.delete(verdict.hash);
        throw error;
      });
      // A refusal is not kept: the same verdict may be presented again (a retry after a 429, a clock that caught up).
      if (!result.ok) payments.delete(verdict.hash);
      return result;
    },

    async status(id) {
      if (!WITHDRAWAL_ID.test(id)) return refuse(400, "WITHDRAWAL_ID_INVALID", "the withdrawal id is not a UUID", "use the id the gate returned from POST /pay");
      try {
        return { ok: true, value: await config.wallet.status(config.walletId, id) };
      } catch (error) {
        return fromFystack(error);
      }
    },
  };
}
