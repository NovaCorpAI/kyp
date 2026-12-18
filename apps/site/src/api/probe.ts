/**
 * The test bench behind the "connected pieces" section of the site: live,
 * read only checks of each piece KYP is plugged into.
 *
 *   { op: "check", id }        asks the network about one piece and returns what it answered, step by step
 *   { op: "verdict", case }    runs the evaluator on one payment and returns the signed verdict
 *
 * It holds no key and sends no transaction. Every step names the public
 * endpoint it asked, so a visitor can repeat the question without this site.
 * The verdicts are signed with a key made for that one request: they prove the
 * format and the verifier, not any standing evaluator.
 */
import { randomBytes } from "node:crypto";
import { Account, Contract, Networks, rpc, scValToNative, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { publicKeyFromSeed } from "../../../../packages/kyp/src/index.ts";
import { checkPayment } from "../../../evaluator-mcp/src/check.ts";
import { parsePolicy } from "../../../evaluator-mcp/src/policy.ts";
import { endpoint, NULL_ACCOUNT, Refusal, STORE, type Body } from "./shared.ts";

interface Step {
  /** What was asked, and where. */
  ask: string;
  /** What came back. */
  got: string;
  ok: boolean;
}

const MAINNET_RPC = "https://mainnet.sorobanrpc.com";
const HORIZON = { mainnet: "https://horizon.stellar.org", testnet: "https://horizon-testnet.stellar.org" } as const;
type Net = keyof typeof HORIZON;

const POLICY_CONTRACT = "CDV4TBUAMTG62VGGDPWLDH23YNHU5RSIEMTM46XWQMO2WGOOEOLQQB2F";
const SMART_ACCOUNT = "CCWQOVMC64DN742I3UQQWBWUSA4MTWSAAIU2PCVWP2ECOI6JLYO647TD";
const REFLECTOR_FEED = "CAFJZQWSED6YAWZU3GWRTOCNPPCGBN32L7QV43XX5LZLFTK6JLN34DLN";
const REFLECTOR_DECIMALS = 14;

const mainnet = new rpc.Server(MAINNET_RPC);
const short = (text: string): string => (text.length > 16 ? `${text.slice(0, 8)}…${text.slice(-4)}` : text);

/** A bounded fetch: a slow endpoint becomes a failed step, not a hung request. */
async function getJson(url: string): Promise<Record<string, unknown>> {
  const response = await fetch(url, { signal: AbortSignal.timeout(12_000), headers: { accept: "application/json" } });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return (await response.json()) as Record<string, unknown>;
}

/** Runs one step and turns a thrown error into a failed step. */
async function step(ask: string, run: () => Promise<string>): Promise<Step> {
  try {
    return { ask, got: await run(), ok: true };
  } catch (error) {
    return { ask, got: ((error as Error).message ?? "failed").split("\n")[0]!.slice(0, 200), ok: false };
  }
}

/** Reads one transaction and its operations from Horizon. */
async function transaction(net: Net, hash: string): Promise<Step[]> {
  const base = `${HORIZON[net]}/transactions/${hash}`;
  const found = await step(`GET ${base.replace(hash, short(hash))}`, async () => {
    const tx = await getJson(base);
    if (tx.successful !== true) throw new Error("the transaction did not succeed");
    return `successful, ledger ${String(tx.ledger)}, closed ${String(tx.created_at)}, ${String(tx.operation_count)} operation(s)`;
  });
  if (!found.ok) return [found];
  const moved = await step(`GET …/transactions/${short(hash)}/operations`, async () => {
    const page = await getJson(`${base}/operations?limit=10`);
    const records = ((page._embedded as { records?: Record<string, unknown>[] } | undefined)?.records ?? []) as Record<string, unknown>[];
    const lines = records.flatMap((op) => {
      if (op.type === "payment") return [`payment of ${String(op.amount)} ${op.asset_type === "native" ? "XLM" : String(op.asset_code)} from ${short(String(op.from))} to ${short(String(op.to))}`];
      const changes = (op.asset_balance_changes ?? []) as Record<string, unknown>[];
      const transfers = changes.map((c) => `${String(c.type)} of ${String(c.amount)} ${c.asset_type === "native" ? "XLM" : String(c.asset_code)} from ${short(String(c.from))} to ${short(String(c.to))}`);
      return transfers.length > 0 ? transfers : [String(op.type)];
    });
    if (lines.length === 0) throw new Error("no operations found");
    return lines.join("; ");
  });
  return [found, moved];
}

/** Reads a contract's instance from the mainnet RPC and names the code it runs. */
function contract(id: string, label: string, expectWasm: { start: string; end: string; name: string }): Promise<Step> {
  return step(`RPC getLedgerEntries(${label} ${short(id)}) on ${new URL(MAINNET_RPC).host}`, async () => {
    const entry = await mainnet.getContractData(id, xdr.ScVal.scvLedgerKeyContractInstance(), rpc.Durability.Persistent);
    const data = entry.val;
    const value = data.type === "contractData" ? data.contractData.val : undefined;
    const executable = value?.type === "scvContractInstance" ? value.instance.executable : undefined;
    if (executable?.type !== "contractExecutableWasm") throw new Error("the entry is not a contract that runs WASM");
    const wasm = Buffer.from(executable.wasmHash.value).toString("hex");
    const known = wasm.startsWith(expectWasm.start) && wasm.endsWith(expectWasm.end) ? `, which is ${expectWasm.name}` : "";
    if (!known) throw new Error(`deployed, but its code ${short(wasm)} is not the expected ${expectWasm.name}`);
    return `deployed on mainnet, runs WASM ${short(wasm)}${known}, last changed at ledger ${String(entry.lastModifiedLedgerSeq)}`;
  });
}

/** `units` with `decimals` implied decimals as a decimal string, cut to `shown` places. No float is involved. */
function decimal(units: bigint, decimals: number, shown: number): string {
  const text = units.toString().padStart(decimals + 1, "0");
  return `${text.slice(0, -decimals)}.${text.slice(-decimals, text.length - decimals + shown)}`;
}

/** Asks the Reflector feed for the last price of `symbol`, by simulation: nothing is sent. */
function price(symbol: string): Promise<Step> {
  return step(`RPC simulate lastprice(${symbol}) on Reflector ${short(REFLECTOR_FEED)}`, async () => {
    const call = new Contract(REFLECTOR_FEED).call("lastprice", xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Other"), xdr.ScVal.scvSymbol(symbol)]));
    const tx = new TransactionBuilder(new Account(NULL_ACCOUNT, "0"), { fee: "100", networkPassphrase: Networks.PUBLIC }).addOperation(call).setTimeout(300).build();
    const sim = await mainnet.simulateTransaction(tx);
    if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) throw new Error("the feed did not answer");
    const data = scValToNative(sim.result.retval) as { price?: bigint; timestamp?: bigint } | null | undefined;
    if (!data || typeof data.price !== "bigint" || typeof data.timestamp !== "bigint") throw new Error(`the feed has no price for ${symbol}`);
    return `${symbol} = ${decimal(data.price, REFLECTOR_DECIMALS, 5)} USD, priced ${new Date(Number(data.timestamp) * 1000).toISOString()}`;
  });
}

const CHECKS: Record<string, () => Promise<Step[]>> = {
  soroban: async () => [await contract(POLICY_CONTRACT, "policy contract", { start: "1bb675ac", end: "1d65fd", name: "the kyp-policy build documented in the repository" })],
  oz: async () => [await contract(SMART_ACCOUNT, "smart account", { start: "c514d35e", end: "04b9e1", name: "OpenZeppelin stellar-accounts 0.8.0" })],
  reflector: async () => Promise.all([price("USDC"), price("XLM")]),
  x402: () => transaction("mainnet", "985349bf758baf7371f78cebfe9baa651db8f1f2cf87640551d3dc663c9e0a80"),
  ozfac: () => transaction("testnet", "593c8c7730f4d2e1221e55a4a84423cb093485b9092c4bea7d8084ded389d439"),
  tw: () => transaction("testnet", "f5f88daf755fad1893509f68ce0e57d0a57f80a0513521f5d2d291297e04748e"),
  agentpos: () => transaction("testnet", "1dc4e897ce2e83287c15120a017a0224484e5c25e9946dc0361f2e4a55c80192"),
  fystack: async () => [
    ...(await transaction("testnet", "6783630616b3a3fabee1396d709d8eb2545d44e8158dff87bb7e461271343b7a")),
    ...(await transaction("testnet", "d594cff811834a9e50722cc2434c1dd02751f6ecbd4b7ac0c11424e25f812c47")),
  ],
};

const NETWORK = "stellar:testnet";
const USDC = `${NETWORK}/asset:USDC-GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`;
const BENCH_PAYER = `${NETWORK}:GCYG65J7TST53JQQQH6RYG4NKFYALLS3CR5DKMO2MQVECXDT4YMCA7IJ`;
const STRANGER = "GAIH3ULLFQ4DGSECF2AR555KZ4KNDGEKN4AFI4SU2M7B43MGK3QJZNSR";
const POLICY_TEXT = JSON.stringify({
  payers: [BENCH_PAYER],
  rails: [{ protocol: "x402", network: NETWORK }],
  assets: [{ asset: USDC, decimals: 7, cap: "50000000", reviewAbove: "20000000" }],
  payees: [`${NETWORK}:${STORE}`],
});
const POLICY = parsePolicy(POLICY_TEXT);
/** The three payments a visitor can try: inside the policy, above the review line, to an unknown payee. */
const CASES: Record<string, { payee: string; units: string }> = {
  allow: { payee: STORE, units: "10000000" },
  hold: { payee: STORE, units: "30000000" },
  block: { payee: STRANGER, units: "10000000" },
};

export default endpoint("probe", 40, async (body: Body) => {
  if (body.op === "check") {
    const run = typeof body.id === "string" && Object.hasOwn(CHECKS, body.id) ? CHECKS[body.id] : undefined;
    if (!run) throw new Refusal("CHECK_UNKNOWN", "no such check", `use one of: ${Object.keys(CHECKS).join(", ")}`);
    const steps = await run();
    return { id: body.id, ok: steps.every((s) => s.ok), steps };
  }
  if (body.op === "verdict") {
    const chosen = typeof body.case === "string" && Object.hasOwn(CASES, body.case) ? CASES[body.case] : undefined;
    if (!chosen) throw new Refusal("CASE_UNKNOWN", "no such case", "use allow, hold or block");
    const payment = {
      payer: BENCH_PAYER,
      payee: `${NETWORK}:${chosen.payee}`,
      amount: { value: chosen.units, asset: USDC, decimals: 7 },
      rail: { protocol: "x402", network: NETWORK },
    };
    // A key for this request only: it is gone when the function returns.
    const seed = new Uint8Array(randomBytes(32));
    const key = await publicKeyFromSeed(seed);
    const verdict = await checkPayment(payment, { policy: POLICY, policyText: POLICY_TEXT, seed, key, id: "https://kyp.agentposhq.com/api/probe" });
    return { payment, key, verdict, policy: "USDC to the demo store only, 5 USDC at most, a person reviews above 2 USDC" };
  }
  throw new Refusal("OP_UNKNOWN", "unknown operation", "use check or verdict");
});
