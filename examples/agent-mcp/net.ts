/**
 * Shared by the processes of this demo. The chain helpers and the probe's
 * state come from the agent-store example; this file adds the ports, the
 * attacker's wallet and the evaluator's policy. Testnet only.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Asset, BASE_FEE, Horizon, Keypair, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { loadState, NETWORK, PASSPHRASE, USDC_ISSUER, USDC_SAC } from "../agent-store/net.ts";

export * from "../agent-store/net.ts";

export const PORTS = { facilitator: 4031, plainFacilitator: 4032, store: 4033, rogueStore: 4034, evaluator: 4035 } as const;
export const LOCAL = {
  facilitator: `http://localhost:${PORTS.facilitator}`,
  plainFacilitator: `http://localhost:${PORTS.plainFacilitator}`,
  store: `http://localhost:${PORTS.store}`,
  rogueStore: `http://localhost:${PORTS.rogueStore}`,
  evaluator: `http://127.0.0.1:${PORTS.evaluator}/mcp`,
} as const;

export const here = (file: string): string => fileURLToPath(new URL(file, import.meta.url));
export const USDC_ASSET_ID = `${NETWORK}/sep41:${USDC_SAC}`;
export const caip = (address: string): string => `${NETWORK}:${address}`;

/** Base64 of the evaluator's public key: what relying parties trust. */
export const evaluatorKey = (): string => Buffer.from(Keypair.fromSecret(loadState().evaluator).rawPublicKey()).toString("base64");

/** The policy the owner gives the evaluator: one store, USDC, 5 per payment, a person above 2. */
export function policyText(): string {
  const state = loadState();
  return JSON.stringify(
    {
      payers: [caip(state.account)],
      rails: [{ protocol: "x402", network: NETWORK }],
      assets: [{ asset: USDC_ASSET_ID, decimals: 7, cap: "50000000", reviewAbove: "20000000" }],
      payees: [caip(Keypair.fromSecret(state.payee).publicKey())],
    },
    null,
    2,
  );
}

const ATTACKER_FILE = here("./.state.attacker.json");

/**
 * The attacker's wallet: a throwaway testnet account that can receive USDC,
 * so that nothing but KYP stands between it and the money. Created once.
 */
export async function attackerWallet(): Promise<Keypair> {
  if (existsSync(ATTACKER_FILE)) return Keypair.fromSecret((JSON.parse(readFileSync(ATTACKER_FILE, "utf8")) as { secret: string }).secret);
  const attacker = Keypair.random();
  const funded = await fetch(`https://friendbot.stellar.org/?addr=${attacker.publicKey()}`);
  if (!funded.ok) throw new Error(`friendbot answered ${funded.status} for the attacker's wallet`);
  const horizon = new Horizon.Server("https://horizon-testnet.stellar.org");
  const tx = new TransactionBuilder(await horizon.loadAccount(attacker.publicKey()), { fee: BASE_FEE, networkPassphrase: PASSPHRASE })
    .addOperation(Operation.changeTrust({ asset: new Asset("USDC", USDC_ISSUER) }))
    .setTimeout(60)
    .build();
  tx.sign(attacker);
  await horizon.submitTransaction(tx);
  writeFileSync(ATTACKER_FILE, JSON.stringify({ secret: attacker.secret() }), { mode: 0o600 });
  return attacker;
}
