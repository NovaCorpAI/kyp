/**
 * The same wallet, with the Fystack credential taken away from the agent.
 *
 * Three processes:
 *   evaluator   holds the policy and the key that signs verdicts; no Fystack credential
 *   gate        holds the Fystack credential; pays only what a valid verdict allows
 *   agent       this process; it holds neither, and can only ask
 *
 *   node gate-demo.ts
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const WALLET_ID = process.env.FYSTACK_WALLET_ID ?? "cc51a51f-6005-43e7-bd4e-7def013319fd";
const WALLET_ADDRESS = process.env.FYSTACK_WALLET_ADDRESS ?? "GANPEXAIKBYS77PV4YIMGSJABSPYE4F6Z4LYMWKH37FQIACDUVBSYU2Y";
const NETWORK = "stellar:testnet";
const XLM_ASSET = `${NETWORK}/slip44:148`;
/** XLM on Stellar testnet, as Fystack's sandbox lists it. */
const XLM_FYSTACK_ID = "c3f7a0b2-4d8e-4f26-8b3c-9e5d2f7a1b66";
const STORE = "GDQ6OAYCKEAFLFKGWI45PC4Q6HPNFCZBZLIZYTELC3BHQ3WSB6RQEMJT";
const STRANGER = "GAIH3ULLFQ4DGSECF2AR555KZ4KNDGEKN4AFI4SU2M7B43MGK3QJZNSR";
const XLM = 10_000_000n;
const EVALUATOR = "http://127.0.0.1:8791";
const GATE = "http://127.0.0.1:8090";

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const children: ChildProcess[] = [];

/** Starts a process and resolves with its "listening" log line. */
function start(file: string, env: Record<string, string>): Promise<{ key?: string }> {
  const child = spawn(process.execPath, [file], { env: { ...process.env, ...env }, stdio: ["ignore", "ignore", "pipe"] });
  children.push(child);
  return new Promise((resolve, reject) => {
    const errors: string[] = [];
    createInterface({ input: child.stderr! }).on("line", (line) => {
      try {
        const event = JSON.parse(line) as { event?: string; key?: string };
        if (event.event === "listening") resolve(event);
        else errors.push(line);
      } catch {
        errors.push(line);
      }
    });
    child.on("exit", () => reject(new Error(`${file} stopped before listening: ${errors.join(" ").slice(0, 400)}`)));
    setTimeout(() => reject(new Error(`${file} did not start in 15 s`)), 15_000);
  });
}

type Json = Record<string, unknown>;
const post = async (url: string, body: unknown): Promise<{ status: number; body: Json }> => {
  const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return { status: response.status, body: (await response.json()) as Json };
};

/** The agent: asks the evaluator, hands the answer to the gate. It has no other way to reach the wallet. */
async function pay(title: string, to: string, units: bigint, tamper?: (verdict: Json) => Json): Promise<void> {
  console.log(`\n${title}`);
  const check = await post(`${EVALUATOR}/check`, {
    payer: `${NETWORK}:${WALLET_ADDRESS}`,
    payee: `${NETWORK}:${to}`,
    amount: { value: units.toString(), asset: XLM_ASSET, decimals: 7 },
    rail: { protocol: "stellar", network: NETWORK },
  });
  const verdict = check.body.verdict as Json | undefined;
  if (!verdict) {
    console.log(`  the evaluator gave no verdict: ${JSON.stringify(check.body.error)}`);
    return;
  }
  console.log(`  verdict: ${(verdict.body as Json).decision as string}`);
  const paid = await post(`${GATE}/pay`, { verdict: tamper ? tamper(verdict) : verdict });
  if (paid.status !== 200) {
    console.log(`  the gate refused (${paid.status}): ${paid.body.code as string} (${paid.body.message as string})`);
    return;
  }
  let withdrawal = paid.body.withdrawal as { id: string; status: string; txHash?: string };
  console.log(`  the gate asked Fystack: withdrawal ${withdrawal.id}, ${withdrawal.status}`);
  for (let i = 0; i < 20 && !["SUCCESS", "FAILED", "CANCELLED", "PENDING_APPROVAL"].includes(withdrawal.status); i++) {
    await wait(3000);
    withdrawal = (await (await fetch(`${GATE}/withdrawals/${withdrawal.id}`)).json()) as typeof withdrawal;
  }
  if (withdrawal.status === "PENDING_APPROVAL") console.log("  waiting for a person to approve it in Fystack (Approvals)");
  else console.log(`  ended as ${withdrawal.status}${withdrawal.txHash ? `, transaction ${withdrawal.txHash}` : ""}`);
}

async function main(): Promise<void> {
  // Each process gets only what it needs: the evaluator never sees the Fystack credential.
  const evaluator = await start(fileURLToPath(new URL("./evaluator.ts", import.meta.url)), { FYSTACK_API_KEY_SANDBOX: "", FYSTACK_PRIVATE_KEY_FILE: "" });
  if (!evaluator.key) throw new Error("the evaluator did not report its key");
  await start(fileURLToPath(import.meta.resolve("@kyp/fystack-gate/main")), {
    KYP_GATE_WALLET_ID: WALLET_ID,
    KYP_GATE_WALLET_ADDRESS: WALLET_ADDRESS,
    KYP_GATE_NETWORK: NETWORK,
    KYP_GATE_ASSETS: JSON.stringify({ [XLM_ASSET]: { fystackId: XLM_FYSTACK_ID, decimals: 7 } }),
    // Stands in for the owner writing the evaluator's key into the gate's configuration.
    KYP_TRUSTED_EVALUATORS: evaluator.key,
  });
  // From here on this process plays the agent, and drops the credential it inherited from the shell.
  delete process.env.FYSTACK_API_KEY_SANDBOX;
  delete process.env.FYSTACK_PRIVATE_KEY_FILE;

  await pay("1 XLM to the store (inside the policy)", STORE, 1n * XLM);
  await pay("30 XLM to the store (above the review line of 20)", STORE, 30n * XLM);
  await pay("1 XLM to an address the policy does not list", STRANGER, 1n * XLM);
  await pay("1 XLM to the store, verdict edited by the agent to pay the stranger", STORE, 1n * XLM, (verdict) => ({
    ...verdict,
    body: { ...(verdict.body as Json), payee: { account: `${NETWORK}:${STRANGER}` } },
  }));

  console.log("\nno verdict at all");
  const bare = await post(`${GATE}/pay`, { to: STRANGER, amount: "1" });
  console.log(`  the gate refused (${bare.status}): ${bare.body.code as string}`);
}

main()
  .catch((error: unknown) => {
    console.error((error as Error).message);
    process.exitCode = 1;
  })
  .finally(() => children.forEach((child) => child.kill()));
