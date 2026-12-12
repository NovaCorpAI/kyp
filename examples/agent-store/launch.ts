/**
 * Starts the three services of the demo, each in its own process, with only
 * the keys that process needs. Used by demo.ts; `node launch.ts` keeps them up.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Keypair } from "@stellar/stellar-sdk";
import { loadState, NETWORK, URLS, PORTS } from "./net.ts";

const here = (file: string): string => fileURLToPath(new URL(file, import.meta.url));

export interface Services {
  stop(): void;
}

async function waitFor(url: string, name: string): Promise<void> {
  for (let i = 0; i < 60; i++) {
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
  const evaluatorKey = Buffer.from(Keypair.fromSecret(state.evaluator).rawPublicKey()).toString("base64");
  const children: ChildProcess[] = [];
  const run = (file: string, env: Record<string, string>): void => {
    const child = spawn(process.execPath, [file], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    for (const stream of [child.stdout, child.stderr]) {
      stream?.setEncoding("utf8").on("data", (chunk: string) => chunk.split("\n").filter(Boolean).forEach(onLine));
    }
    children.push(child);
  };
  const stop = (): void => children.forEach((c) => c.kill());
  try {
    // The facilitator the store settles through. Its key pays network fees only.
    run(here("../../apps/facilitator/src/main.ts"), {
      KYP_NETWORK: NETWORK,
      KYP_FEE_PAYER_SECRET: state.operator,
      KYP_TRUSTED_KEYS: evaluatorKey,
      KYP_ACCEPT_ESCROW_HOLDS: "trustless-work",
      // The first transfer into a new escrow creates its balance entry.
      KYP_MAX_FEE_STROOPS: "1000000",
      PORT: String(PORTS.facilitator),
    });
    await waitFor(`${URLS.facilitator}/supported`, "facilitator");
    run(here("evaluator.ts"), {});
    await waitFor(`${URLS.evaluator}/health`, "evaluator");
    run(here("store.ts"), {});
    await waitFor(`${URLS.store}/agentpos/health`, "store");
  } catch (error) {
    stop();
    throw error;
  }
  return { stop };
}

if (process.argv[1] === here("launch.ts")) {
  const services = await startServices((line) => console.log(line));
  console.log("services are up; Ctrl+C stops them");
  process.on("SIGINT", () => {
    services.stop();
    process.exit(0);
  });
}
