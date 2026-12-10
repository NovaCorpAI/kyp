/**
 * KYP (Know Your Payment): issue and verify signed pre-payment verdicts.
 * Specification: https://github.com/NovaCorpAI/kyp/blob/main/spec/kyp-v0.md
 */
export * from "./types.ts";
export { kypError, KypIssueError, type KypError, type KypErrorCode } from "./errors.ts";
export { canonicalize } from "./canonical.ts";
export { hashBody, sha256Hex, signingPayload, publicKeyFromSeed } from "./crypto.ts";
export { validateBody, validateVerdict, isVerdict } from "./validate.ts";
export {
  verifyVerdict,
  MAX_CLOCK_SKEW_SECONDS,
  type VerifyOptions,
  type VerifyResult,
} from "./verify.ts";
export { signVerdict, newVerdictId } from "./issue.ts";
export {
  KYP_EXTENSION_KEY,
  kypRequirementExtension,
  kypVerdictExtension,
  readKypRequirement,
  readKypVerdict,
  type KypRequirement,
  type X402Extension,
} from "./x402.ts";
