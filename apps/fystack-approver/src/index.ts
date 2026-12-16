/**
 * Approval callback server for a Fystack cosigner. The wallet's key shares
 * sign a Stellar payment only when a valid KYP verdict covers it.
 */
export { createApprover, type Approver, type ApproverConfig, type CosignerRequest, type Decision, type PresentResult } from "./approver.ts";
export { createHandler, type ServerKeys } from "./server.ts";
export { readPayment, assetId, TransactionError, STELLAR_DECIMALS, type StellarNetwork, type TransactionErrorCode } from "./stellar.ts";
