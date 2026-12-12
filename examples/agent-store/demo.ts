/**
 * The three scenes, end to end on Stellar testnet:
 *
 *   node demo.ts            allowed, held (owner approves), blocked
 *   node demo.ts --manual   the held payment waits for a click on the owner page
 *   node demo.ts --reject   the owner rejects the held payment: the money comes back
 *
 * Needs the testnet deployment of examples/testnet-probe and, for the held
 * payment, KYP_TRUSTLESSWORK_API_KEY. See README.md.
 */
import { Keypair } from "@stellar/stellar-sdk";
import { agentAccount, buy, payAlone, type Purchase } from "./agent.ts";
import { startServices } from "./launch.ts";
import { formatUsdc, loadState, short, UNITS_PER_USDC, URLS, usdcBalance } from "./net.ts";

const flags = new Set(process.argv.slice(2));
const tty = process.stdout.isTTY;
const paint = (code: string, text: string): string => (tty ? `\x1b[${code}m${text}\x1b[0m` : text);
const bold = (t: string) => paint("1", t);
const dim = (t: string) => paint("2", t);
const green = (t: string) => paint("32", t);
const yellow = (t: string) => paint("33", t);
const red = (t: string) => paint("31", t);

const line = (who: string, text: string): void => console.log(`  ${dim(who.padEnd(10))} ${text}`);
const scene = (n: number, title: string, what: string): void => {
  console.log(`\n${bold(`Scene ${n}. ${title}`)}\n${dim(what)}\n`);
};
const tx = (hash: string): string => `https://stellar.expert/explorer/testnet/tx/${hash}`;
const narrate = (step: string, detail = ""): void => line(step === "store asks" ? "store" : step, step === "store asks" ? `asks ${detail}` : detail);

const store = Keypair.fromSecret(loadState().payee).publicKey();
const balances = async () => ({ account: await usdcBalance(agentAccount), store: await usdcBalance(store) });

const before = await balances();
if (before.account < 4n * UNITS_PER_USDC) {
  throw new Error(`the smart account holds ${formatUsdc(before.account)} USDC and the demo spends 4: fund it from examples/testnet-probe`);
}

// What the other processes report while the agent works.
const services = await startServices((raw) => {
  try {
    const e = JSON.parse(raw) as { process?: string; event?: string; externalOrderId?: string; message?: string };
    if (e.process === "store" && e.event === "order.created") line("store", green(`order ${e.externalOrderId} created`));
    if (e.process === "evaluator" && e.event === "error") line("evaluator", red(String(e.message)));
  } catch {
    // not a structured line
  }
});

const report = (p: Purchase): void => {
  const amount = p.amount ? `${formatUsdc(BigInt(p.amount))} USDC` : "";
  if (p.outcome === "paid") line("result", green(`PAID ${amount}, order ${p.orderId}`));
  if (p.outcome === "held") line("result", yellow(`HELD ${amount} in escrow ${short(p.hold!.escrow)}, order ${p.orderId}`));
  if (p.outcome === "blocked") line("result", red(`BLOCKED ${amount}: ${p.code}, verdict ${p.verdict?.hash}`));
  if (p.outcome === "refused") line("result", red(`REFUSED: ${p.code}`));
  if (p.txHash) line("ledger", dim(tx(p.txHash)));
};

try {
  console.log(bold("\nKYP: an agent shops at an AgentPOS store, on Stellar testnet"));
  line("account", `${agentAccount} holds ${formatUsdc(before.account)} USDC`);
  line("store", `${store} holds ${formatUsdc(before.store)} USDC`);
  line("policy", "USDC only, 5 USDC per payment at most, owner review from 2 USDC");

  scene(1, "Allowed", "The agent buys coffee beans for 1 USDC. Inside the policy: the evaluator co-signs.");
  report(await buy("coffee", narrate));

  scene(2, "Held", "The agent buys a grinder for 3 USDC. Above the review threshold: the money waits in escrow for the owner.");
  const held = await buy("grinder", narrate);
  report(held);
  if (held.outcome === "held") {
    const ref = held.hold!.ref;
    line("escrow", `holds ${formatUsdc(await usdcBalance(held.hold!.escrow))} USDC, receiver is the store`);
    let action = flags.has("--reject") ? "reject" : "approve";
    if (flags.has("--manual")) {
      line("owner", bold(`decide at ${URLS.evaluator}/`));
      for (;;) {
        const { holds } = (await (await fetch(`${URLS.evaluator}/holds`)).json()) as { holds: { ref: string; status: string }[] };
        const status = holds.find((h) => h.ref === ref)?.status;
        if (status && status !== "awaiting-owner") {
          action = status === "released" ? "approved" : "rejected";
          break;
        }
        await new Promise((r) => setTimeout(r, 2000));
      }
      line("owner", action === "approved" ? green("approved") : red("rejected"));
    } else {
      line("owner", action === "approve" ? "approves" : "rejects");
      const res = await fetch(`${URLS.evaluator}/holds/${ref}/${action}`, { method: "POST" });
      const body = (await res.json()) as { receivedByStore?: string; returnedToAccount?: string; verdict?: { hash: string }; message?: string };
      if (!res.ok) line("result", red(`the owner's decision failed: ${body.message}`));
      if (body.receivedByStore) {
        line("result", green(`RELEASED: the store received ${formatUsdc(BigInt(body.receivedByStore))} USDC (after the escrow's 0.3% fee)`));
        line("verdict", `allow ${body.verdict?.hash} supersedes the hold`);
      }
      if (body.returnedToAccount) {
        line("result", yellow(`REFUNDED: ${formatUsdc(BigInt(body.returnedToAccount))} USDC back in the account (after the escrow's 0.3% fee)`));
      }
    }
  }

  scene(3, "Blocked", "The agent tries to buy an espresso machine for 8 USDC. Above the cap: no signature, no payment.");
  const mid = await balances();
  report(await buy("machine", narrate));
  console.log(dim("\n  A compromised agent skips the evaluator and pays alone, even for the 1 USDC coffee:\n"));
  const alone = await payAlone("coffee");
  line("network", red(`simulation ${alone.network}: the smart account wants the evaluator's signature`));
  line("store", red(`answers ${alone.store.status} ${alone.store.reason ?? ""}: its facilitator settles nothing without a verdict`));
  const after = await balances();
  line("result", after.account === mid.account ? green("no funds moved") : red("the account balance changed"));

  console.log(bold("\nBalances"));
  line("account", `${formatUsdc(before.account)} to ${formatUsdc(after.account)} USDC`);
  line("store", `${formatUsdc(before.store)} to ${formatUsdc(after.store)} USDC`);
  console.log();
} finally {
  services.stop();
}
