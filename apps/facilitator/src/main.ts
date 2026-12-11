/**
 * Runs the KYP facilitator as a service: `node src/main.ts`.
 * Configuration comes from the environment, see `.env.example`.
 */
import { Networks } from "@stellar/stellar-sdk";
import type { Level } from "kyp-protocol";
import { createFacilitatorServer, createKypFacilitator, memoryStore, sqliteStore } from "./index.ts";

function fail(message: string): never {
  console.error(JSON.stringify({ code: "KYP_CONFIG_INVALID", message }));
  process.exit(1);
}

const env = process.env;
const network = env.KYP_NETWORK ?? "stellar:testnet";
if (network !== "stellar:testnet" && network !== "stellar:pubnet") {
  fail("KYP_NETWORK must be stellar:testnet or stellar:pubnet");
}
if (network === "stellar:pubnet" && env.KYP_ALLOW_MAINNET !== "yes") {
  fail("mainnet needs KYP_ALLOW_MAINNET=yes: this software is unaudited");
}
if (network === "stellar:pubnet" && !env.KYP_RPC_URL) {
  fail("mainnet needs KYP_RPC_URL: there is no public default Soroban RPC");
}

const feePayerSecret = env.KYP_FEE_PAYER_SECRET;
if (!feePayerSecret) fail("KYP_FEE_PAYER_SECRET is required: the account that pays network fees");

const trustedKeys = (env.KYP_TRUSTED_KEYS ?? "")
  .split(",")
  .map((key) => key.trim())
  .filter((key) => key !== "");
if (trustedKeys.length === 0) fail("KYP_TRUSTED_KEYS is required: comma separated base64 evaluator keys");

const minLevel = Number(env.KYP_MIN_LEVEL ?? "0");
if (minLevel !== 0 && minLevel !== 1 && minLevel !== 2) fail("KYP_MIN_LEVEL must be 0, 1 or 2");

const maxFee = env.KYP_MAX_FEE_STROOPS === undefined ? undefined : Number(env.KYP_MAX_FEE_STROOPS);
if (maxFee !== undefined && (!Number.isSafeInteger(maxFee) || maxFee <= 0)) {
  fail("KYP_MAX_FEE_STROOPS must be a positive integer");
}

const port = Number(env.PORT ?? "4021");
if (!Number.isInteger(port) || port < 0 || port > 65535) fail("PORT must be a port number");

const facilitator = createKypFacilitator({
  network,
  networkPassphrase: network === "stellar:pubnet" ? Networks.PUBLIC : Networks.TESTNET,
  feePayerSecret,
  trustedKeys,
  minLevel: minLevel as Level,
  store: env.KYP_STORE_PATH ? sqliteStore(env.KYP_STORE_PATH) : memoryStore(),
  ...(maxFee !== undefined && { maxTransactionFeeStroops: maxFee }),
  ...(env.KYP_RPC_URL && { rpcUrl: env.KYP_RPC_URL }),
});

createFacilitatorServer(facilitator, {
  ...(env.KYP_API_TOKEN && { token: env.KYP_API_TOKEN }),
}).listen(port, () => {
  console.log(
    JSON.stringify({
      event: "listening",
      port,
      network,
      trustedEvaluators: trustedKeys.length,
      store: env.KYP_STORE_PATH ? "sqlite" : "memory",
      auth: env.KYP_API_TOKEN ? "bearer" : "none",
    }),
  );
});
