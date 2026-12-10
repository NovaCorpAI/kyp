/** Version tag of the verdict format this package implements. */
export const KYP_VERDICT_VERSION = "kyp-verdict-0";

export type Decision = "allow" | "hold" | "block";
export type Level = 0 | 1 | 2;
export type CheckResult = "pass" | "flag" | "fail";

/** One check the evaluator ran (spec 4.3). `code` is required unless `result` is `pass`. */
export interface Check {
  type: string;
  result: CheckResult;
  code?: string;
}

/** The evaluator that signed the verdict (spec 4.5). `key` is base64 of the 32 byte public key. */
export interface Evaluator {
  id: string;
  alg: "ed25519";
  key: string;
}

export interface Payee {
  /** CAIP-10 account, or `<rail>:sha256:<hex>` on fiat rails. */
  account: string;
  domain?: string;
}

/** Integer amount in minor units (spec 4.7). Never a float. */
export interface Amount {
  /** Decimal string of a non negative integer. */
  value: string;
  /** CAIP-19 asset id, or `iso4217:CODE`. */
  asset: string;
  /** Decimals of the asset on that network. */
  decimals: number;
}

export interface Rail {
  protocol: string;
  network: string;
}

export interface Hold {
  route: "human" | "escrow";
  ref: string;
  /** Required when `route` is `escrow`: the only account the funds may move to. */
  account?: string;
}

/** Rail specific binding of a verdict to one exact transaction (spec 7). */
export interface Binding {
  type: string;
  payloadHash: string;
}

/** The signed part of a verdict (spec 4.1). */
export interface VerdictBody {
  v: typeof KYP_VERDICT_VERSION;
  id: string;
  issuedAt: string;
  expiresAt: string;
  decision: Decision;
  level: Level;
  checks: Check[];
  evaluator: Evaluator;
  payer: string;
  payee: Payee;
  amount: Amount;
  rail: Rail;
  policyHash: string;
  offerHash?: string;
  mandateRef?: string;
  binding?: Binding;
  hold?: Hold;
  supersedes?: string;
}

/** A verdict as it travels: body, its hash and the evaluator's signature (spec 4). */
export interface Verdict {
  body: VerdictBody;
  /** Lowercase hex SHA-256 of the canonical body. */
  hash: string;
  /** Base64 Ed25519 signature over `"kyp-verdict-0" + LF + hash`. */
  signature: string;
}

/** The payment a relying party is actually being asked to accept. */
export interface PresentedPayment {
  payer: string;
  /** The account the funds would move to. */
  payee: string;
  amount: Amount;
  rail: Rail;
}
