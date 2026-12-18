/**
 * One command for a fresh clone: deploys a KYP policy and a smart account on
 * Stellar testnet with new throwaway keys, then makes the payments that show
 * the protocol, and checks each result.
 *
 *   pnpm demo            from the repository root
 *
 * Needs Node 22.18 or newer and a network connection. No keys, no accounts and
 * no Rust toolchain: testnet funds come from friendbot and the policy code is
 * the build already installed on testnet. State is kept in `.state.demo.json`
 * (ignored by git), so a second run reuses the deployment.
 */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

interface Step {
  title: string;
  args: string[];
  /** What the output must contain for the step to count. */
  expect: RegExp;
  outcome: string;
}

const STEPS: Step[] = [
  {
    title: "Deploy the policy and the owner's smart account, fund it, add one capped rule per asset",
    args: ["setup"],
    expect: /payment rules/,
    outcome: "deployed",
  },
  {
    title: "Agent pays 1 XLM. The evaluator reviews the exact transfer and co-signs",
    args: ["pay", "--local"],
    expect: /SETTLED locally/,
    outcome: "paid on chain",
  },
  {
    title: "Agent pays without asking the evaluator",
    args: ["pay", "--local", "--no-evaluator"],
    expect: /REJECTED in simulation.*#4205/,
    outcome: "refused by the account (#4205, evaluator signature missing)",
  },
  {
    title: "Agent pays 100 XLM with a valid verdict, above the owner's 5 USD cap",
    args: ["pay", "--local", "--amount", "100"],
    expect: /REJECTED in simulation.*#4211/,
    outcome: "refused by the policy (#4211, over the cap priced by Reflector)",
  },
  {
    title: "Agent pays 1 USDC (first payment under the USDC rule)",
    args: ["pay", "--asset", "usdc", "--local"],
    expect: /SETTLED locally/,
    outcome: "paid on chain",
  },
  {
    title: "1 USDC as an x402 payment through the KYP facilitator, then the same payload again",
    args: ["pay", "--asset", "usdc", "--own"],
    expect: /facilitator settle[\s\S]*success: true[\s\S]*same payload again, verify[\s\S]*isValid: false/,
    outcome: "settled once, replay refused",
  },
  {
    title: "The same x402 payment with the verdict removed",
    args: ["pay", "--asset", "usdc", "--own", "--strip-verdict"],
    expect: /facilitator verify[\s\S]*isValid: false/,
    outcome: "refused by the facilitator",
  },
  {
    title: "The same x402 payment, verdict signed by an evaluator the store does not trust",
    args: ["pay", "--asset", "usdc", "--own", "--untrusted"],
    expect: /facilitator verify[\s\S]*isValid: false/,
    outcome: "refused by the facilitator",
  },
];

const probe = fileURLToPath(new URL("./probe.ts", import.meta.url));

function run(args: string[]): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [probe, ...args], {
      env: { ...process.env, KYP_STATE_FILE: "./.state.demo.json", KYP_NETWORK: "", NODE_NO_WARNINGS: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    const take = (chunk: Buffer): void => {
      output += chunk.toString();
      process.stdout.write(chunk.toString().replace(/^/gm, "    ").replace(/ {4}$/, ""));
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.on("close", (code) => resolve({ code: code ?? 1, output }));
  });
}

const results: { step: Step; ok: boolean }[] = [];
for (const [index, step] of STEPS.entries()) {
  console.log(`\n${index + 1}. ${step.title}`);
  console.log(`   node probe.ts ${step.args.join(" ")}`);
  const { output } = await run(step.args);
  const ok = step.expect.test(output);
  results.push({ step, ok });
  if (!ok && index === 0) {
    console.log("\nSetup did not finish, so the payments were not tried. Testnet or friendbot may be slow: run `pnpm demo` again, it continues where it stopped.");
    break;
  }
}

console.log("\nResult");
for (const [index, { step, ok }] of results.entries()) {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${index + 1}. ${ok ? step.outcome : `expected: ${step.outcome}`}`);
}
const passed = results.filter((r) => r.ok).length;
console.log(`\n${passed} of ${STEPS.length} steps did what KYP says they do. Every transaction above is on Stellar testnet: open the links to check.`);
process.exitCode = passed === STEPS.length ? 0 : 1;
