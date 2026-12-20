/**
 * Read only check of everything a mainnet deployment depends on. It sends no
 * transaction and needs no key: it reads ledger entries and simulates calls.
 *
 *   node preflight-mainnet.ts
 *   KYP_RPC_URL=https://... node preflight-mainnet.ts
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  Account,
  Address,
  Asset,
  hash,
  Networks,
  Operation,
  rpc,
  scValToNative,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";

const RPC_URL = process.env.KYP_RPC_URL ?? "https://mainnet.sorobanrpc.com";
const NULL_ACCOUNT = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
// stellar/smart-account-kit, docs/deployments-stellar-accounts-0.8-2026-10-25.md
const ACCOUNT_WASM_HASH = "c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1";
const ED25519_VERIFIER_WASM = "60e8798db610bdaf3370d39ebda56ee1dc2c15ce1c3a9e28b528bfa24a06b477";
// The code of the WebAuthn (passkey) verifier the owner console uses on testnet.
const WEBAUTHN_VERIFIER_WASM = "e63a030d0f1a1481e36059a4837c433083b33e704c1f9625b7314795b6d72b76";
const VERIFIER_CANDIDATES = [
  "CB7HENHJ7NF34I5FFXQK7D5I3WWQRGB5O5XO77D3NXMT7LM7LOKRQ5YR",
  "CBOOZV2BK5OETGL4Q4KGEBESPRLJFN7DOFWDT7OZGLD7EQEZUVOWUEMC",
];
// Reflector mainnet feeds (reflector.network): external exchanges, Stellar exchange, fiat.
const ORACLE_CANDIDATES = [
  "CAFJZQWSED6YAWZU3GWRTOCNPPCGBN32L7QV43XX5LZLFTK6JLN34DLN",
  "CALI2BYU2JE6WVRUFYTS6MSBNEHGJ35P4AVCZYF3B6QOE3QKOB2PLE6M",
  "CBKGPWGKSKZF52CFHMTRR23TBWTPMRDIYZ4O2P5VS65BMHYH4DXMCJZC",
];
const USDC = new Asset("USDC", "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN");
const POLICY_WASM = fileURLToPath(new URL("../../target/wasm32v1-none/release/kyp_policy.wasm", import.meta.url));

const server = new rpc.Server(RPC_URL);
const show = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (typeof x === "bigint" ? String(x) : x));
const log = (step: string, detail: unknown = ""): void => console.log(`[preflight] ${step}`, detail);

async function call(contract: string, fn: string, args: xdr.ScVal[] = []): Promise<unknown> {
  const tx = new TransactionBuilder(new Account(NULL_ACCOUNT, "0"), { fee: "100", networkPassphrase: Networks.PUBLIC })
    .addOperation(Operation.invokeContractFunction({ contract, function: fn, args }))
    .setTimeout(60)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) return `error: ${sim.error.split("\n")[0]}`;
  return scValToNative(sim.result!.retval);
}

async function wasmHashOf(contract: string): Promise<string> {
  let found: rpc.Api.LedgerEntryResult;
  try {
    found = await server.getContractData(contract, xdr.ScVal.scvLedgerKeyContractInstance(), rpc.Durability.Persistent);
  } catch {
    return "not found";
  }
  const data = found.val;
  if (data.type !== "contractData" || data.contractData.val.type !== "scvContractInstance") return "not a contract instance";
  const executable = data.contractData.val.instance.executable;
  return executable.type === "contractExecutableWasm" ? executable.wasmHash.toXDR("hex") : executable.type;
}

const network = await server.getNetwork();
log("rpc", RPC_URL);
log("network passphrase", network.passphrase);
if (network.passphrase !== Networks.PUBLIC) throw new Error("this RPC is not mainnet");

const code = await server.getLedgerEntries(
  xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.from(ACCOUNT_WASM_HASH, "hex") })),
);
log("smart account WASM uploaded", code.entries.length === 1);

for (const verifier of VERIFIER_CANDIDATES) {
  const wasm = await wasmHashOf(verifier);
  const kind =
    wasm === ED25519_VERIFIER_WASM ? "Ed25519 verifier" : wasm === WEBAUTHN_VERIFIER_WASM ? "WebAuthn (passkey) verifier" : `other (${wasm})`;
  log(`verifier ${verifier}`, kind);
}

log("native SAC", Asset.native().contractId(Networks.PUBLIC));
log("USDC SAC", USDC.contractId(Networks.PUBLIC));

const other = (symbol: string): xdr.ScVal =>
  xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Other"), xdr.ScVal.scvSymbol(symbol)]);
for (const oracle of ORACLE_CANDIDATES) {
  log(`oracle ${oracle}`);
  log("  base", show(await call(oracle, "base")));
  log("  decimals", show(await call(oracle, "decimals")));
  log("  resolution", show(await call(oracle, "resolution")));
  log("  lastprice Other(USDC)", show(await call(oracle, "lastprice", [other("USDC")])));
  log("  lastprice Other(XLM)", show(await call(oracle, "lastprice", [other("XLM")])));
}

const policy = readFileSync(POLICY_WASM);
log("kyp-policy WASM bytes", policy.length);
log("kyp-policy WASM hash", Buffer.from(hash(policy)).toString("hex"));
const uploaded = await server.getLedgerEntries(
  xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: hash(policy) })),
);
log("kyp-policy WASM already on mainnet", uploaded.entries.length === 1);
