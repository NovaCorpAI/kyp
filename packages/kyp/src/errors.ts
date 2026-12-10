/** Machine readable reasons a verdict does not authorize a payment. */
export type KypErrorCode =
  | "KYP_MALFORMED"
  | "KYP_INCONSISTENT"
  | "KYP_HASH_MISMATCH"
  | "KYP_UNSUPPORTED_VERSION"
  | "KYP_UNTRUSTED_EVALUATOR"
  | "KYP_BAD_SIGNATURE"
  | "KYP_NOT_YET_VALID"
  | "KYP_EXPIRED"
  | "KYP_PAYMENT_MISMATCH"
  | "KYP_OFFER_MISMATCH"
  | "KYP_LEVEL_TOO_LOW"
  | "KYP_BLOCKED"
  | "KYP_HOLD_PENDING"
  | "KYP_REPLAYED";

/** Typed error: an agent can branch on `code` and read `hint` to recover. */
export interface KypError {
  code: KypErrorCode;
  message: string;
  hint?: string;
}

export function kypError(code: KypErrorCode, message: string, hint?: string): KypError {
  return hint === undefined ? { code, message } : { code, message, hint };
}

/** Thrown by the issuing helpers when asked to sign something that is not a valid body. */
export class KypIssueError extends Error {
  readonly code: KypErrorCode;
  readonly hint: string | undefined;
  constructor(error: KypError) {
    super(error.message);
    this.name = "KypIssueError";
    this.code = error.code;
    this.hint = error.hint;
  }
}
