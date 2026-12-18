/**
 * Runs the gate on 127.0.0.1:8090.
 *
 * Environment:
 *   FYSTACK_API_KEY_SANDBOX    the Fystack API key identifier
 *   FYSTACK_PRIVATE_KEY_FILE   Ed25519 private key (PEM) that signs the requests to Fystack
 *   KYP_GATE_WALLET_ID         Fystack's id of the wallet
 *   KYP_GATE_WALLET_ADDRESS    the wallet's address on the network
 *   KYP_GATE_ASSETS            JSON: { "<KYP asset id>": { "fystackId": "<uuid>", "decimals": 7 } }
 *   KYP_TRUSTED_EVALUATORS     comma separated base64 public keys of the evaluators that count
 *   KYP_GATE_NETWORK           stellar:testnet (default) or stellar:pubnet
 *   KYP_GATE_RAIL              rail.protocol verdicts must carry (default stellar)
 *   KYP_GATE_HOST, KYP_GATE_PORT
 *
 * Run it where the agent cannot read its environment or the key file: whoever
 * holds the Fystack credential can ask the wallet for any payment.
 */
import { createServer } from "node:http";
import { configFromEnv, FystackError, requestWithdrawal, withdrawalStatus, type FystackConfig } from "./fystack.ts";
import { createGate, type GateConfig } from "./gate.ts";
import { createHandler } from "./server.ts";

const fail = (code: string, message: string, hint: string): never => {
  console.error(JSON.stringify({ code, message, hint }));
  process.exit(1);
};

let fystack: FystackConfig;
try {
  fystack = configFromEnv();
} catch (error) {
  if (!(error instanceof FystackError)) throw error;
  fail(error.code, error.message, error.hint);
}

const walletId = process.env.KYP_GATE_WALLET_ID?.trim();
const payer = process.env.KYP_GATE_WALLET_ADDRESS?.trim();
const trusted = (process.env.KYP_TRUSTED_EVALUATORS ?? "").split(",").map((key) => key.trim()).filter(Boolean);
if (!walletId || !payer || trusted.length === 0) {
  fail("CONFIG_MISSING", "set KYP_GATE_WALLET_ID, KYP_GATE_WALLET_ADDRESS and KYP_TRUSTED_EVALUATORS", "see the README");
}
const network = process.env.KYP_GATE_NETWORK ?? "stellar:testnet";
if (network !== "stellar:testnet" && network !== "stellar:pubnet") fail("NETWORK_INVALID", `unknown network ${network}`, "use stellar:testnet or stellar:pubnet");

let assets: GateConfig["assets"] = {};
try {
  assets = JSON.parse(process.env.KYP_GATE_ASSETS ?? "") as GateConfig["assets"];
  const entries = Object.values(assets);
  if (entries.length === 0 || entries.some((a) => typeof a?.fystackId !== "string" || !Number.isInteger(a.decimals) || a.decimals < 0)) throw new Error("shape");
} catch {
  fail("ASSETS_INVALID", "KYP_GATE_ASSETS is not a JSON map of assets", '{ "stellar:testnet/slip44:148": { "fystackId": "<uuid>", "decimals": 7 } }');
}

const gate = createGate({
  trustedKeys: trusted,
  network,
  payer: payer!,
  walletId: walletId!,
  assets,
  ...(process.env.KYP_GATE_RAIL !== undefined && { railProtocol: process.env.KYP_GATE_RAIL }),
  wallet: {
    request: (input) => requestWithdrawal(fystack, input),
    status: (wallet, id) => withdrawalStatus(fystack, wallet, id),
  },
  log: (event) => console.error(JSON.stringify(event)),
});
const handler = createHandler(gate);
const host = process.env.KYP_GATE_HOST ?? "127.0.0.1";
const port = Number(process.env.KYP_GATE_PORT ?? 8090);
createServer((req, res) => {
  handler(req, res).catch((error: unknown) => {
    console.error(JSON.stringify({ process: "fystack-gate", event: "error", message: (error as Error).message }));
    if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ code: "INTERNAL", message: "the gate failed", hint: "retry with the same verdict: it cannot pay twice" }));
  });
}).listen(port, host, () => {
  console.error(JSON.stringify({ process: "fystack-gate", event: "listening", host, port, network, evaluators: trusted.length, assets: Object.keys(assets).length }));
});
