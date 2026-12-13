/**
 * Points the local demo at an account created in the public owner console
 * (https://kyp.agentposhq.com/owner) and gives it testnet USDC to spend.
 *
 * `node adopt.ts <account C...> <rule id>`, then run the store demo with
 * `KYP_OWNER=passkey`. Testnet only. Needs the deployment of
 * `examples/testnet-probe`: the demo store pays the play money.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  Account,
  Address,
  Keypair,
  nativeToScVal,
  Networks,
  Operation,
  rpc,
  scValToNative,
  StrKey,
  TransactionBuilder,
} from "@stellar/stellar-sdk";

const PASSPHRASE = Networks.TESTNET;
const USDC_SAC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const NULL_ACCOUNT = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const UNITS_PER_USDC = 10_000_000n;
/** The account is topped up to this much testnet USDC. */
const TARGET_USDC = 6n * UNITS_PER_USDC;

const fail = (code: string, message: string, hint: string): never => {
  console.error(JSON.stringify({ level: "error", code, message, hint }));
  process.exit(1);
};

const [account, rule] = process.argv.slice(2);
if (!account || !StrKey.isValidContract(account)) {
  fail("BAD_ACCOUNT", "the first argument must be the account's contract address (C...)", "copy it from the owner console");
}
const ruleId = Number(rule);
if (!Number.isInteger(ruleId) || ruleId < 0) {
  fail("BAD_RULE", "the second argument must be the agent's rule id", "the owner console shows it after you let the agent pay");
}

const PROBE_STATE = fileURLToPath(new URL("../testnet-probe/.state.json", import.meta.url));
if (!existsSync(PROBE_STATE)) fail("NO_DEPLOYMENT", "no testnet deployment found", "run `node probe.ts setup` in examples/testnet-probe first");
const store = Keypair.fromSecret((JSON.parse(readFileSync(PROBE_STATE, "utf8")) as { payee: string }).payee);

const server = new rpc.Server("https://soroban-testnet.stellar.org");
const addr = (a: string) => new Address(a).toScVal();

async function usdcBalance(address: string): Promise<bigint> {
  const tx = new TransactionBuilder(new Account(NULL_ACCOUNT, "0"), { fee: "100", networkPassphrase: PASSPHRASE })
    .addOperation(Operation.invokeContractFunction({ contract: USDC_SAC, function: "balance", args: [addr(address)] }))
    .setTimeout(300)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) return fail("RPC_SIMULATION_FAILED", "could not read the balance", "check the address and try again");
  return scValToNative(sim.result.retval) as bigint;
}

const balance = await usdcBalance(account!);
let fundTx: string | null = null;
if (balance < TARGET_USDC) {
  const tx = new TransactionBuilder(await server.getAccount(store.publicKey()), { fee: "100", networkPassphrase: PASSPHRASE })
    .addOperation(
      Operation.invokeContractFunction({
        contract: USDC_SAC,
        function: "transfer",
        args: [addr(store.publicKey()), addr(account!), nativeToScVal(TARGET_USDC - balance, { type: "i128" })],
      }),
    )
    .setTimeout(120)
    .build();
  const prepared = await server.prepareTransaction(tx);
  prepared.sign(store);
  const sent = await server.sendTransaction(prepared);
  if (sent.status === "ERROR") fail("NETWORK_REFUSED", "the network refused the transfer", "try again");
  for (let i = 0; i < 30 && !fundTx; i++) {
    const found = await server.getTransaction(sent.hash);
    if (found.status === rpc.Api.GetTransactionStatus.SUCCESS) fundTx = sent.hash;
    else if (found.status === rpc.Api.GetTransactionStatus.FAILED) fail("TRANSACTION_FAILED", "the transfer failed on chain", `look up ${sent.hash} in an explorer`);
    else await new Promise((r) => setTimeout(r, 1000));
  }
  if (!fundTx) fail("TRANSACTION_TIMEOUT", "the transfer was not confirmed in time", `look up ${sent.hash} in an explorer`);
}

const OWNER_STATE = fileURLToPath(new URL("./.state.passkey.json", import.meta.url));
writeFileSync(OWNER_STATE, JSON.stringify({ contractId: account, ruleId }, null, 2));
console.log(JSON.stringify({ level: "info", message: "the demo now pays from this account", account, ruleId, fundTx }));
