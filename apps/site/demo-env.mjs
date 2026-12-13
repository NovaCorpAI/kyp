// Writes the hosted demo's three testnet keys to .env.demo (ignored by git), ready to
// import into the host's environment variables. Prints names only, never values.
// Testnet only: the keys come from the testnet probe's state file.
//
//   node demo-env.mjs
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const here = (path) => fileURLToPath(new URL(path, import.meta.url));
const state = JSON.parse(readFileSync(here("../../examples/testnet-probe/.state.json"), "utf8"));
const vars = {
  KYP_DEMO_AGENT_SECRET: state.agent,
  KYP_DEMO_EVALUATOR_SECRET: state.evaluator,
  KYP_DEMO_STORE_SECRET: state.payee,
};
for (const [name, value] of Object.entries(vars)) {
  if (typeof value !== "string" || !value) throw new Error(`the probe state has no value for ${name}`);
}
writeFileSync(here(".env.demo"), Object.entries(vars).map(([k, v]) => `${k}=${v}\n`).join(""));
console.log(`wrote .env.demo with ${Object.keys(vars).join(", ")}`);
