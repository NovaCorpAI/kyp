/**
 * Shared by the processes of the demo: testnet constants, the keys and
 * addresses the testnet probe created, and read only chain helpers.
 * Testnet only: the demo refuses to start on anything else.
 */
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Account, Address, Networks, Operation, rpc, scValToNative, TransactionBuilder, xdr } from "@stellar/stellar-sdk";

export const NETWORK = "stellar:testnet";
export const PASSPHRASE = Networks.TESTNET;
export const RPC_URL = "https://soroban-testnet.stellar.org";
export const ED25519_VERIFIER = "CAAVTMCBXEIBPR64EAASKFXERVPYFZA2JYP5A3BG6PESWEFUJX5IHKN4";
export const USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
export const USDC_SAC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
export const DIGEST_SCHEME = "preimage-v1";
export const NULL_ACCOUNT = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
/** Smallest units per USDC: Stellar Asset Contracts use 7 decimals. */
export const UNITS_PER_USDC = 10_000_000n;

export const PORTS = { facilitator: 4021, evaluator: 4022, store: 4023 } as const;
export const URLS = {
  facilitator: `http://localhost:${PORTS.facilitator}`,
  evaluator: `http://127.0.0.1:${PORTS.evaluator}`,
  store: `http://localhost:${PORTS.store}`,
} as const;

/** What `examples/testnet-probe` left in its ignored state file. */
export interface ProbeState {
  operator: string;
  agent: string;
  evaluator: string;
  payee: string;
  account: string;
  rules: { usdc: number };
  approver?: string;
  resolver?: string;
}

// KYP_STATE_FILE picks another deployment of the probe, as it does for the probe itself.
const STATE_PATH = fileURLToPath(new URL(process.env.KYP_STATE_FILE ?? "./.state.json", new URL("../testnet-probe/", import.meta.url)));
const OWNER_STATE_PATH = fileURLToPath(new URL("../owner-passkey/.state.passkey.json", import.meta.url));

export function loadState(): ProbeState {
  if (!existsSync(STATE_PATH)) {
    throw new Error("no testnet deployment found: run `node probe.ts setup` in examples/testnet-probe first");
  }
  const state = JSON.parse(readFileSync(STATE_PATH, "utf8")) as Partial<ProbeState>;
  for (const key of ["operator", "agent", "evaluator", "payee", "account"] as const) {
    if (!state[key]) throw new Error(`the probe state has no ${key}: run \`node probe.ts setup\` first`);
  }
  if (state.rules?.usdc === undefined) throw new Error("the probe state has no USDC rule: run `node probe.ts setup` first");
  if (process.env.KYP_OWNER === "passkey") {
    // Pay from the account whose owner key is a passkey (examples/owner-passkey).
    // The agent, the evaluator and the store stay the same.
    const owner = existsSync(OWNER_STATE_PATH)
      ? (JSON.parse(readFileSync(OWNER_STATE_PATH, "utf8")) as { contractId?: string; ruleId?: number })
      : {};
    if (!owner.contractId || owner.ruleId === undefined) {
      throw new Error("KYP_OWNER=passkey needs an account with a delegated rule: run `node owner.ts` in examples/owner-passkey");
    }
    return { ...(state as ProbeState), account: owner.contractId, rules: { usdc: owner.ruleId } };
  }
  return state as ProbeState;
}

export const server = new rpc.Server(RPC_URL);
export const addr = (a: string): xdr.ScVal => new Address(a).toScVal();

/** Simulates one contract call. Throws with the RPC's own error when the network refuses it. */
export async function simulate(op: xdr.Operation): Promise<rpc.Api.SimulateTransactionSuccessResponse> {
  const tx = new TransactionBuilder(new Account(NULL_ACCOUNT, "0"), { fee: "100", networkPassphrase: PASSPHRASE })
    .addOperation(op)
    .setTimeout(300)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (!rpc.Api.isSimulationSuccess(sim)) throw new Error(rpc.Api.isSimulationError(sim) ? sim.error : "simulation needs a restore");
  return sim;
}

/** USDC balance of an account or contract, in units of 0.0000001. */
export async function usdcBalance(address: string): Promise<bigint> {
  const sim = await simulate(
    Operation.invokeContractFunction({ contract: USDC_SAC, function: "balance", args: [addr(address)] }),
  );
  return scValToNative(sim.result!.retval) as bigint;
}

/** `12500000n` to `"1.25"`. Exact: no floats. */
export function formatUsdc(units: bigint): string {
  const whole = units / UNITS_PER_USDC;
  const fraction = (units % UNITS_PER_USDC).toString().padStart(7, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : `${whole}`;
}

export const short = (value: string): string => (value.length > 16 ? `${value.slice(0, 6)}…${value.slice(-6)}` : value);
