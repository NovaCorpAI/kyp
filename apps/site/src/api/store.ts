/**
 * The hosted demo's store. It sells for testnet USDC and settles a payment
 * only when it comes with a KYP verdict it can verify, the way a
 * KYP-enforcing facilitator does for an x402 store.
 *
 *   { op: "fund", account, amount }                    lends play money to a visitor's account
 *   { op: "pay",  from, offer, entry, verdict }        verifies the verdict and settles the transfer
 *
 * The full x402 store and facilitator run in examples/agent-store.
 */
import { nativeToScVal, Operation, rpc, StrKey, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { verifyVerdict, type Verdict } from "../../../../packages/kyp/src/index.ts";
import {
  addr,
  CATALOG,
  contractErrors,
  endpoint,
  EVALUATOR_KEY,
  NETWORK,
  ownKey,
  PASSPHRASE,
  Refusal,
  server,
  STORE,
  UNITS_PER_USDC,
  USDC_ASSET,
  USDC_SAC,
  usdcBalance,
  windowLimit,
  type Body,
} from "./shared.ts";

/** What a visitor's account is topped up to when it cannot afford the purchase. */
const FLOAT = 5n * UNITS_PER_USDC;
/** stellar-accounts v0.8.0: play money is lent to these smart accounts only. */
const ACCOUNT_WASM_HASH = "c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1";
/** Loans this instance makes, all visitors together. */
const loans = windowLimit(10, 10 * 60_000);

/** Refuses to lend to anything that is not a smart account of the kind the owner console creates. */
async function requireSmartAccount(contract: string): Promise<void> {
  let code: string | undefined;
  try {
    const found = await server.getContractData(contract, xdr.ScVal.scvLedgerKeyContractInstance());
    const data = found.val;
    const value = data.type === "contractData" ? data.contractData.val : undefined;
    const executable = value?.type === "scvContractInstance" ? value.instance.executable : undefined;
    if (executable?.type === "contractExecutableWasm") code = xdr.encodeBytes(executable.wasmHash.toBytes(), "hex");
  } catch {
    code = undefined;
  }
  if (code !== ACCOUNT_WASM_HASH) {
    throw new Refusal("ACCOUNT_NOT_SUPPORTED", "this store lends play money to KYP demo smart accounts only", "create the account in the owner console");
  }
}

const transfer = (from: string, to: string, units: bigint, auth?: xdr.SorobanAuthorizationEntry[]): xdr.Operation =>
  Operation.invokeContractFunction({
    contract: USDC_SAC,
    function: "transfer",
    args: [addr(from), addr(to), nativeToScVal(units, { type: "i128" })],
    ...(auth && { auth }),
  });

function account(value: unknown): string {
  if (typeof value !== "string" || !StrKey.isValidContract(value)) {
    throw new Refusal("ACCOUNT_INVALID", "the account must be a smart account", "send its C... address");
  }
  return value;
}

/** Submits one operation with the store paying the network fee, and waits for the ledger. */
async function settle(op: xdr.Operation, refusedCode: string): Promise<string> {
  const store = ownKey("KYP_DEMO_STORE_SECRET", STORE);
  const tx = new TransactionBuilder(await server.getAccount(STORE), { fee: "100", networkPassphrase: PASSPHRASE })
    .addOperation(op)
    .setTimeout(120)
    .build();
  let prepared;
  try {
    prepared = await server.prepareTransaction(tx); // runs the account's check, the KYP policy and the price oracle
  } catch (error) {
    throw new Refusal(refusedCode, `the network refused the transfer: ${contractErrors((error as Error).message)}`, "the paying account did not authorize it", 402);
  }
  prepared.sign(store);
  const sent = await server.sendTransaction(prepared);
  if (sent.status === "ERROR") throw new Refusal("SETTLE_FAILED", "the network did not take the transaction", "try again", 502);
  for (let i = 0; i < 40; i++) {
    const found = await server.getTransaction(sent.hash);
    if (found.status === rpc.Api.GetTransactionStatus.SUCCESS) return sent.hash;
    if (found.status === rpc.Api.GetTransactionStatus.FAILED) throw new Refusal("SETTLE_FAILED", "the transfer failed on the ledger", "try again", 502);
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Refusal("SETTLE_TIMEOUT", "the ledger did not confirm in time", "check the account's balance before trying again", 504);
}

export default endpoint("store", 60, async (body: Body): Promise<Body> => {
  if (body.op === "fund") {
    const to = account(body.account);
    const need = typeof body.amount === "string" && /^[1-9]\d*$/.test(body.amount) ? BigInt(body.amount) : 0n;
    const balance = await usdcBalance(to);
    if (need === 0n || need > FLOAT || balance >= need) return { funded: "0", balance: String(balance) };
    const lent = FLOAT - balance;
    await requireSmartAccount(to);
    if ((await usdcBalance(STORE)) < lent) {
      throw new Refusal("FUND_PAUSED", "the demo store is low on play money", "try again later", 503);
    }
    loans("all");
    const txHash = await settle(transfer(STORE, to, lent), "FUND_REFUSED");
    return { funded: String(lent), balance: String(FLOAT), txHash };
  }
  if (body.op !== "pay") throw new Refusal("OP_UNKNOWN", "op must be fund or pay", "see store.ts");

  const from = account(body.from);
  const { offer, entry, verdict } = body;
  let asked: { amount?: unknown; payTo?: unknown; item?: unknown };
  try {
    asked = JSON.parse(String(offer)) as typeof asked;
  } catch {
    throw new Refusal("OFFER_INVALID", "offer is not JSON", "send the offer this store made");
  }
  const price = typeof asked.item === "string" ? CATALOG[asked.item] : undefined;
  if (price === undefined || asked.amount !== String(price) || asked.payTo !== STORE) {
    throw new Refusal("OFFER_INVALID", "this store did not make that offer", "ask for the price again");
  }
  if (!verdict) throw new Refusal("KYP_VERDICT_MISSING", "this store settles nothing without a KYP verdict", "ask the evaluator first", 402);
  const checked = await verifyVerdict(verdict as Verdict, {
    trustedKeys: [EVALUATOR_KEY],
    payment: {
      payer: `${NETWORK}:${from}`,
      payee: `${NETWORK}:${STORE}`,
      amount: { value: String(price), asset: USDC_ASSET, decimals: 7 },
      rail: { protocol: "x402", network: NETWORK },
    },
    offer: String(offer),
  });
  if (!checked.ok) throw new Refusal(checked.error.code, checked.error.message, "bring a valid allow verdict for this payment", 402);
  if ((verdict as Verdict).body.decision !== "allow") {
    throw new Refusal("VERDICT_NOT_ALLOW", "the verdict does not allow this payment", "nothing to settle", 402);
  }
  let signed: xdr.SorobanAuthorizationEntry;
  try {
    signed = xdr.SorobanAuthorizationEntry.fromXDR(String(entry), "base64");
  } catch {
    throw new Refusal("ENTRY_INVALID", "entry is not an authorization", "send the co-signed authorization");
  }
  const txHash = await settle(transfer(from, STORE, price, [signed]), "ACCOUNT_REFUSED");
  console.log(JSON.stringify({ process: "store", event: "order.paid", item: asked.item, txHash, verdict: (verdict as Verdict).hash }));
  return { txHash, orderId: `order-${Date.now().toString(36)}` };
});
