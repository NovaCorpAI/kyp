/**
 * Three payments from a Fystack wallet on Stellar testnet, each asked to KYP first:
 * one inside the policy, one above the review line, one to a stranger.
 *
 *   node demo.ts
 */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { pay, type PayConfig } from "./agent.ts";
import { configFromEnv, FystackError, withdrawalStatus } from "@kyp/fystack-gate";

const WALLET_ID = process.env.FYSTACK_WALLET_ID ?? "cc51a51f-6005-43e7-bd4e-7def013319fd";
const WALLET_ADDRESS = process.env.FYSTACK_WALLET_ADDRESS ?? "GANPEXAIKBYS77PV4YIMGSJABSPYE4F6Z4LYMWKH37FQIACDUVBSYU2Y";
/** XLM on Stellar testnet, as Fystack's sandbox lists it. */
const XLM_ASSET_ID = "c3f7a0b2-4d8e-4f26-8b3c-9e5d2f7a1b66";
const STORE = "GDQ6OAYCKEAFLFKGWI45PC4Q6HPNFCZBZLIZYTELC3BHQ3WSB6RQEMJT";
const STRANGER = "GAIH3ULLFQ4DGSECF2AR555KZ4KNDGEKN4AFI4SU2M7B43MGK3QJZNSR";
const XLM = 10_000_000n;
const PORT = 8791;

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function main(): Promise<void> {
  const fystack = configFromEnv();
  // The evaluator is its own process: the agent never holds the key that signs verdicts.
  const evaluator = spawn(process.execPath, [fileURLToPath(new URL("./evaluator.ts", import.meta.url))], {
    env: { ...process.env, KYP_EVALUATOR_PORT: String(PORT), FYSTACK_API_KEY_SANDBOX: "", FYSTACK_PRIVATE_KEY_FILE: "" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  try {
    const key = await new Promise<string>((resolve, reject) => {
      const lines = createInterface({ input: evaluator.stderr });
      lines.on("line", (line) => {
        try {
          const event = JSON.parse(line) as { event?: string; key?: string };
          if (event.event === "listening" && event.key) resolve(event.key);
        } catch {
          // Not a log line of ours.
        }
      });
      evaluator.on("exit", () => reject(new Error("the evaluator stopped before listening")));
      setTimeout(() => reject(new Error("the evaluator did not start in 15 s")), 15_000);
    });

    const config: PayConfig = {
      fystack,
      walletId: WALLET_ID,
      assetId: XLM_ASSET_ID,
      asset: { id: "stellar:testnet/slip44:148", decimals: 7 },
      network: "stellar:testnet",
      payer: WALLET_ADDRESS,
      evaluatorUrl: `http://127.0.0.1:${PORT}`,
      // Stands in for the owner writing the evaluator's key into the agent's configuration.
      trustedKeys: [key],
    };

    const cases: [string, string, bigint][] = [
      ["1 XLM to the store (inside the policy)", STORE, 1n * XLM],
      ["30 XLM to the store (above the review line of 20)", STORE, 30n * XLM],
      ["1 XLM to an address the policy does not list", STRANGER, 1n * XLM],
    ];
    for (const [title, to, units] of cases) {
      console.log(`\n${title}`);
      const result = await pay(config, to, units);
      if (!result.paid) {
        console.log(`  not sent to Fystack: ${result.code} (${result.message})`);
        continue;
      }
      console.log(`  verdict ${result.verdict}`);
      console.log(`  Fystack withdrawal ${result.withdrawal.id}: ${result.withdrawal.status}`);
      let last = result.withdrawal;
      for (let i = 0; i < 20 && !["SUCCESS", "FAILED", "CANCELLED", "PENDING_APPROVAL"].includes(last.status); i++) {
        await wait(3000);
        last = await withdrawalStatus(fystack, WALLET_ID, last.id);
      }
      if (last.status === "PENDING_APPROVAL") console.log("  waiting for a person to approve it in Fystack (Approvals)");
      else console.log(`  ended as ${last.status}${last.txHash ? `, transaction ${last.txHash}` : ""}`);
    }
  } finally {
    evaluator.kill();
  }
}

main().catch((error: unknown) => {
  if (error instanceof FystackError) console.error(JSON.stringify({ code: error.code, message: error.message, hint: error.hint }));
  else console.error(error);
  process.exitCode = 1;
});
