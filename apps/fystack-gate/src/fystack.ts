/**
 * The part of Fystack's hosted API the gate uses: ask a wallet to pay, and
 * read what became of it.
 *
 * Requests are signed with an Ed25519 key whose public half is registered on
 * the API key (Fystack's "client key pair"). The private half stays in a file
 * on this machine and is never sent.
 */
import { createHash, createPrivateKey, sign, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";

export const SANDBOX_URL = "https://api.enterprise-sandbox.fystack.io";

export class FystackError extends Error {
  readonly code: string;
  readonly hint: string;
  /** Seconds to wait before retrying. Set only when Fystack rate limited the call. */
  readonly retryAfter?: number;
  constructor(code: string, message: string, hint: string, retryAfter?: number) {
    super(message);
    this.name = "FystackError";
    this.code = code;
    this.hint = hint;
    if (retryAfter !== undefined) this.retryAfter = retryAfter;
  }
}

export interface FystackConfig {
  /** The API key's identifier. Not enough to act: every request also needs the signature. */
  apiKey: string;
  privateKey: KeyObject;
  baseUrl?: string;
}

export interface Withdrawal {
  id: string;
  status: string;
  /** True when a Fystack policy let it skip the people who approve payments. */
  autoApproved: boolean;
  txHash?: string;
}

/** Reads the configuration from the environment. Throws `FystackError` when something is missing. */
export function configFromEnv(env: NodeJS.ProcessEnv = process.env): FystackConfig {
  const apiKey = env.FYSTACK_API_KEY_SANDBOX?.trim();
  const file = env.FYSTACK_PRIVATE_KEY_FILE?.trim();
  if (!apiKey || !file) {
    throw new FystackError("CONFIG_MISSING", "FYSTACK_API_KEY_SANDBOX and FYSTACK_PRIVATE_KEY_FILE are required", "see the README");
  }
  try {
    return { apiKey, privateKey: createPrivateKey(readFileSync(file)) };
  } catch {
    throw new FystackError("KEY_UNREADABLE", "the private key file could not be read", "it must be an Ed25519 private key in PEM");
  }
}

async function call(config: FystackConfig, method: "GET" | "POST", path: string, body = "", headers: Record<string, string> = {}): Promise<unknown> {
  const timestamp = Math.floor(Date.now() / 1000).toString();
  // Fystack verifies these exact bytes: the body is serialized once and sent as signed.
  const canonical = `method=${method}&path=${path}&timestamp=${timestamp}&body=${body}`;
  const response = await fetch((config.baseUrl ?? SANDBOX_URL) + path, {
    method,
    headers: {
      "ACCESS-API-KEY": config.apiKey,
      "ACCESS-TIMESTAMP": timestamp,
      "ACCESS-SIGN": sign(null, Buffer.from(canonical), config.privateKey).toString("base64"),
      ...(body && { "Content-Type": "application/json" }),
      ...headers,
    },
    ...(body && { body }),
  });
  const text = await response.text();
  let parsed: { success?: boolean; message?: string; data?: unknown } = {};
  try {
    parsed = JSON.parse(text) as typeof parsed;
  } catch {
    // Left empty: reported below with the status.
  }
  if (!response.ok || parsed.success !== true) {
    const seconds = Number(response.headers.get("Retry-After"));
    const retry = Number.isInteger(seconds) && seconds > 0 ? seconds : 30;
    throw new FystackError(
      response.status === 403 ? "FYSTACK_DENIED" : response.status === 429 ? "FYSTACK_RATE_LIMITED" : "FYSTACK_REFUSED",
      `Fystack answered ${response.status}: ${parsed.message ?? text.slice(0, 200)}`,
      response.status === 429 ? `retry after ${retry} seconds with the same idempotency key` : "see the message; a 403 is a Fystack policy denying the payment",
      response.status === 429 ? retry : undefined,
    );
  }
  return parsed.data;
}

const withdrawal = (data: unknown, autoApproved = false): Withdrawal => {
  const w = data as { id: string; status: string; transaction?: { tx_hash?: string; hash?: string } | null };
  const txHash = w.transaction?.tx_hash ?? w.transaction?.hash;
  return { id: w.id, status: w.status, autoApproved, ...(txHash && { txHash }) };
};

/** A UUID derived from `seed`: the same payment always carries the same idempotency key. */
export function idempotencyKey(seed: string): string {
  const h = createHash("sha256").update(seed).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * Asks the wallet to pay. `amount` is a decimal string, as Fystack takes it.
 * One `idempotency` value never pays twice, so a retry after a timeout is safe.
 */
export async function requestWithdrawal(
  config: FystackConfig,
  input: { walletId: string; assetId: string; amount: string; recipient: string; idempotency: string },
): Promise<Withdrawal> {
  const body = JSON.stringify({ asset_id: input.assetId, amount: input.amount, recipient_address: input.recipient });
  const data = (await call(config, "POST", `/api/v1/wallets/${input.walletId}/request-withdrawal`, body, {
    "X-Idempotency-Key": idempotencyKey(input.idempotency),
  })) as { auto_approved?: boolean; approval_bypassed_by_policy?: boolean; withdrawal: unknown };
  return withdrawal(data.withdrawal, data.auto_approved === true || data.approval_bypassed_by_policy === true);
}

export async function withdrawalStatus(config: FystackConfig, walletId: string, id: string): Promise<Withdrawal> {
  return withdrawal(await call(config, "GET", `/api/v1/wallets/${walletId}/withdrawals/${id}`));
}
