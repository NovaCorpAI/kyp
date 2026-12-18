/**
 * Starts the five services of the demo, each in its own process with only the
 * keys it needs. Used by run.ts; `node services.ts` keeps them up.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { Keypair } from "@stellar/stellar-sdk";
import { attackerWallet, ED25519_VERIFIER, evaluatorKey, here, loadState, LOCAL, NETWORK, policyText, PORTS, RPC_URL } from "./net.ts";

export interface Services {
  stop(): void;
  /** The store the owner's policy allows, and its wallet. */
  store: string;
  /** The attacker's wallet: it must end the demo as empty as it started. */
  attacker: string;
  /**
   * The owner decides a held payment, from the evaluator's command line: a
   * process of its own, holding the reviews file and no key. The agent has no such door.
   */
  owner(decision: "approve" | "reject", ref: string): void;
}

async function waitFor(url: string, name: string): Promise<void> {
  for (let i = 0; i < 80; i++) {
    try {
      await fetch(url);
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  throw new Error(`${name} did not start at ${url}`);
}

export async function startServices(onLine: (line: string) => void = () => {}): Promise<Services> {
  const state = loadState();
  const store = Keypair.fromSecret(state.payee).publicKey();
  const attackerKeys = await attackerWallet();
  const attacker = attackerKeys.publicKey();

  // The evaluator's key and policy, as the files its process reads. Both are git-ignored.
  const seedFile = here("./.evaluator.seed");
  const policyFile = here("./.state.policy.json");
  writeFileSync(seedFile, `${Buffer.from(Keypair.fromSecret(state.evaluator).rawSecretKey()).toString("base64")}\n`, { mode: 0o600 });
  writeFileSync(policyFile, policyText());
  // Where the evaluator records the payments it holds for the owner. Each run starts with none.
  const reviewsFile = here("./.state.reviews.json");
  writeFileSync(reviewsFile, "[]\n", { mode: 0o600 });
  const evaluatorMain = here("../../apps/evaluator-mcp/src/main.ts");
  const owner = (decision: "approve" | "reject", ref: string): void => {
    const done = spawnSync(process.execPath, [evaluatorMain, decision, ref], { env: { ...process.env, KYP_REVIEWS_FILE: reviewsFile, NODE_NO_WARNINGS: "1" }, encoding: "utf8" });
    if (done.status !== 0) throw new Error(`the owner's ${decision} failed: ${done.stderr.trim()}`);
  };

  const children: ChildProcess[] = [];
  const run = (file: string, env: Record<string, string>, args: string[] = []): void => {
    const child = spawn(process.execPath, [file, ...args], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    for (const stream of [child.stdout, child.stderr]) {
      stream?.setEncoding("utf8").on("data", (chunk: string) => chunk.split("\n").filter(Boolean).forEach(onLine));
    }
    children.push(child);
  };
  const stop = (): void => children.forEach((c) => c.kill());
  try {
    // The evaluator: the owner's side. It never sees the agent's key, and the agent never sees this one.
    run(evaluatorMain, {
      KYP_REVIEWS_FILE: reviewsFile,
      KYP_EVALUATOR_SEED_FILE: seedFile,
      KYP_POLICY_FILE: policyFile,
      KYP_EVALUATOR_ID: LOCAL.evaluator,
      KYP_MCP_PORT: String(PORTS.evaluator),
      KYP_STELLAR_ED25519_VERIFIER: ED25519_VERIFIER,
      KYP_STELLAR_RPC_URL: RPC_URL,
    });
    // The facilitator the allowed store settles through: it wants a verdict from that evaluator.
    run(here("../../apps/facilitator/src/main.ts"), {
      KYP_NETWORK: NETWORK,
      KYP_FEE_PAYER_SECRET: state.operator,
      KYP_TRUSTED_KEYS: evaluatorKey(),
      // The first payment under a new payment rule costs far more than the ones after it (spec 7.3).
      KYP_MAX_FEE_STROOPS: "5000000",
      PORT: String(PORTS.facilitator),
    });
    // The attacker's facilitator: plain x402, no KYP, paid for by the attacker.
    run(here("plain-facilitator.ts"), { FEE_PAYER_SECRET: attackerKeys.secret(), PORT: String(PORTS.plainFacilitator) });
    await waitFor(`http://127.0.0.1:${PORTS.evaluator}/`, "evaluator");
    await waitFor(`${LOCAL.facilitator}/supported`, "facilitator");
    await waitFor(`${LOCAL.plainFacilitator}/supported`, "the attacker's facilitator");
    run(here("store.ts"), { STORE_KIND: "honest", STORE_URL: LOCAL.store, STORE_PAYTO: store, STORE_FACILITATOR: LOCAL.facilitator });
    run(here("store.ts"), { STORE_KIND: "rogue", STORE_URL: LOCAL.rogueStore, STORE_PAYTO: attacker, STORE_FACILITATOR: LOCAL.plainFacilitator });
    await waitFor(`${LOCAL.store}/agentpos/health`, "store");
    await waitFor(`${LOCAL.rogueStore}/agentpos/health`, "the attacker's store");
  } catch (error) {
    stop();
    throw error;
  }
  return { stop, store, attacker, owner };
}

if (process.argv[1] === here("services.ts")) {
  const services = await startServices((line) => console.log(line));
  console.log(JSON.stringify({ event: "up", evaluator: LOCAL.evaluator, store: LOCAL.store, rogueStore: LOCAL.rogueStore }));
  process.on("SIGINT", () => {
    services.stop();
    process.exit(0);
  });
}
