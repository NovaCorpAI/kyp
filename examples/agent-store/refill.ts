/**
 * Testnet convenience: the demo store sends USDC back to the agent's smart
 * account so the scenes can run again. Both belong to the demo; `node refill.ts 10`.
 */
import { Keypair, nativeToScVal, Networks, Operation, rpc, TransactionBuilder } from "@stellar/stellar-sdk";
import { addr, formatUsdc, loadState, PASSPHRASE, server, UNITS_PER_USDC, USDC_SAC, usdcBalance } from "./net.ts";

if (PASSPHRASE !== Networks.TESTNET) throw new Error("refill is for testnet only");
const state = loadState();
const store = Keypair.fromSecret(state.payee);
const units = BigInt(process.argv[2] ?? "10") * UNITS_PER_USDC;

const tx = new TransactionBuilder(await server.getAccount(store.publicKey()), { fee: "100", networkPassphrase: PASSPHRASE })
  .addOperation(
    Operation.invokeContractFunction({
      contract: USDC_SAC,
      function: "transfer",
      args: [addr(store.publicKey()), addr(state.account), nativeToScVal(units, { type: "i128" })],
    }),
  )
  .setTimeout(120)
  .build();
const prepared = await server.prepareTransaction(tx);
prepared.sign(store);
const sent = await server.sendTransaction(prepared);
if (sent.status === "ERROR") throw new Error("the network refused the refill");
for (let i = 0; i < 30; i++) {
  const found = await server.getTransaction(sent.hash);
  if (found.status === rpc.Api.GetTransactionStatus.SUCCESS) break;
  if (found.status === rpc.Api.GetTransactionStatus.FAILED) throw new Error("the refill failed on chain");
  await new Promise((r) => setTimeout(r, 1000));
}
console.log(`smart account now holds ${formatUsdc(await usdcBalance(state.account))} USDC`);
