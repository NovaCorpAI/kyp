/**
 * Payment gate in front of a Fystack wallet. It holds the Fystack credential,
 * and asks the wallet to pay only what a valid KYP verdict allows.
 */
export { createGate, toDecimal, type Gate, type GateConfig, type GateError, type GateResult, type Paid, type WalletClient } from "./gate.ts";
export { createHandler } from "./server.ts";
export { configFromEnv, FystackError, idempotencyKey, requestWithdrawal, withdrawalStatus, SANDBOX_URL, type FystackConfig, type Withdrawal } from "./fystack.ts";
