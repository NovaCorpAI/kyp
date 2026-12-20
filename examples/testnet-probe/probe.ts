/**
 * Testnet probe: can a hosted x402 facilitator settle a payment from an
 * OpenZeppelin smart account whose payment rule carries the KYP policy?
 *
 *   node probe.ts setup              deploy policy and account, create the rule
 *   node probe.ts pay                agent + evaluator sign, facilitator settles
 *   node probe.ts pay --no-evaluator agent signs alone (must be rejected)
 *   node probe.ts pay --amount 900   above the cap (must be rejected)
 *   node probe.ts pay --local        submit ourselves instead of the facilitator
 *   node probe.ts hold --own         evaluator holds the payment in a Trustless Work escrow
 *   node probe.ts release            the human approves: escrow pays the payee
 *   node probe.ts refund             the human rejects: escrow returns the funds
 *
 * Testnet by default; KYP_NETWORK=mainnet with KYP_ALLOW_MAINNET=yes runs on mainnet
 * (see README). Keys are generated locally and kept in .state.json (ignored).
 * The facilitator key is read from KYP_FACILITATOR_API_KEY.
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  Account,
  Address,
  Asset,
  hash,
  Horizon,
  Keypair,
  nativeToScVal,
  Networks,
  Operation,
  rpc,
  scValToNative,
  StrKey,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { HTTPFacilitatorClient } from "@x402/core/server";
import { createKypFacilitator } from "@kyp/facilitator";
import { kypVerdictExtension, newVerdictId, sha256Hex, signVerdict, verifyVerdict, type Verdict } from "kyp-protocol";
import {
  computeEntryAuthDigest,
  Ed25519Signer,
  signAuthEntryWithSigners,
  type SignAuthEntryWithSignersOptions,
} from "smart-account-kit";
import { inspectingSigner } from "./escrow-signer.ts";
import { TRUSTLESS_WORK_URLS, trustlessWork } from "./trustlesswork.ts";

const MAINNET = process.env.KYP_NETWORK === "mainnet";
if (MAINNET && process.env.KYP_ALLOW_MAINNET !== "yes") {
  throw new Error("mainnet moves real funds and this contract is unaudited: set KYP_ALLOW_MAINNET=yes to go on");
}
// Mainnet addresses are checked, read only, by preflight-mainnet.ts.
const NET = MAINNET
  ? {
      rpcUrl: process.env.KYP_RPC_URL ?? "https://mainnet.sorobanrpc.com",
      horizonUrl: "https://horizon.stellar.org",
      passphrase: Networks.PUBLIC,
      caip2: "stellar:pubnet",
      facilitatorUrl: "https://channels.openzeppelin.com/x402",
      ed25519Verifier: "CBOOZV2BK5OETGL4Q4KGEBESPRLJFN7DOFWDT7OZGLD7EQEZUVOWUEMC",
      nativeSac: "CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA",
      reflector: "CAFJZQWSED6YAWZU3GWRTOCNPPCGBN32L7QV43XX5LZLFTK6JLN34DLN",
      usdcIssuer: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
      usdcSac: "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75",
      stateFile: "./.state.mainnet.json",
    }
  : {
      rpcUrl: "https://soroban-testnet.stellar.org",
      horizonUrl: "https://horizon-testnet.stellar.org",
      passphrase: Networks.TESTNET,
      caip2: "stellar:testnet",
      facilitatorUrl: "https://channels.openzeppelin.com/x402/testnet",
      ed25519Verifier: "CAAVTMCBXEIBPR64EAASKFXERVPYFZA2JYP5A3BG6PESWEFUJX5IHKN4",
      nativeSac: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
      reflector: "CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63",
      usdcIssuer: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
      usdcSac: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
      stateFile: "./.state.json",
    };
const RPC_URL = NET.rpcUrl;
const PASSPHRASE = NET.passphrase;
const NETWORK = NET.caip2 as `${string}:${string}`;
const FACILITATOR_URL = process.env.KYP_FACILITATOR_URL ?? NET.facilitatorUrl;
// stellar-accounts v0.8.0 artifacts published by stellar/smart-account-kit, same hash on both networks.
const ACCOUNT_WASM_HASH = "c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1";
const ED25519_VERIFIER = NET.ed25519Verifier;
const DIGEST_SCHEME = "preimage-v1";
const NATIVE_SAC = NET.nativeSac;
const REFLECTOR = NET.reflector;
// Circle's USDC and its Stellar Asset Contract.
const USDC = new Asset("USDC", NET.usdcIssuer);
const USDC_SAC = NET.usdcSac;
/** USDC the smart account is funded with. On mainnet it comes from the owner's own wallet. */
const FUND_USDC = BigInt(process.env.KYP_FUND_USDC ?? (MAINNET ? "5" : "15"));
/** Payment assets: token contract and the symbol Reflector prices it under. */
const ASSETS = {
  xlm: { sac: NATIVE_SAC, oracle: "XLM" },
  usdc: { sac: USDC_SAC, oracle: "USDC" },
} as const;
type AssetKey = keyof typeof ASSETS;
/** Mainnet runs the USDC rule only: every rule costs real fees. */
const ACTIVE_ASSETS: AssetKey[] = MAINNET ? ["usdc"] : ["xlm", "usdc"];
/** XLM the operator needs on mainnet: about 23.3 to upload the policy, the rest for deploys, rules and fees. */
const MAINNET_MIN_XLM = 35;
const NULL_ACCOUNT = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const POLICY_WASM = fileURLToPath(
  new URL("../../target/wasm32v1-none/release/kyp_policy.wasm", import.meta.url),
);
// KYP_STATE_FILE runs a second, independent deployment on testnet (a rehearsal) next to the main one.
const STATE_PATH = fileURLToPath(
  new URL(!MAINNET && process.env.KYP_STATE_FILE ? process.env.KYP_STATE_FILE : NET.stateFile, import.meta.url),
);
/**
 * The build of kyp-policy that is already installed on testnet and on mainnet.
 * Without a local build, setup deploys an instance of that code, so a clone
 * with no Rust toolchain can still run the whole sequence.
 */
const POLICY_WASM_HASH = "1bb675ac96a52f51cf9894d95357194b49c7443fa3c34496e906cd1dd11d65fd";
const CAP_USD = 5n * 10_000_000n; // 5 USD, 7 decimals
const STROOPS = 10_000_000n;

interface State {
  operator?: string;
  agent?: string;
  evaluator?: string;
  payee?: string;
  /** Mainnet: public address that receives the payments (the owner's own wallet). */
  payeeAddress?: string;
  policy?: string;
  account?: string;
  /** Payment rule id per asset. */
  rules?: Partial<Record<AssetKey, number>>;
  usdcFunded?: boolean;
  /** Human side of an escrow: deploys it, approves and releases. Never the agent. */
  approver?: string;
  /** Returns the funds when the human rejects a held payment. */
  resolver?: string;
  /** The payment currently waiting in escrow. */
  hold?: { escrow: string; ref: string; units: string; verdictHash: string };
  /** Older state files: the XLM rule. */
  ruleId?: number;
}

const server = new rpc.Server(RPC_URL);
const state: State = existsSync(STATE_PATH) ? (JSON.parse(readFileSync(STATE_PATH, "utf8")) as State) : {};
if (state.ruleId !== undefined) {
  state.rules = { xlm: state.ruleId, ...state.rules };
  delete state.ruleId;
}
/**
 * KYP_OWNER=passkey pays from the account whose owner key is a passkey
 * (examples/owner-passkey). The agent, the evaluator and the payee stay the
 * same. After the owner revokes the agent, the rule it used to have is tried,
 * so the refusal can be seen.
 */
const PASSKEY_OWNER = process.env.KYP_OWNER === "passkey";
const deployed = { account: state.account, rules: state.rules };
if (PASSKEY_OWNER) {
  const ownerPath = fileURLToPath(
    new URL(`../owner-passkey/.state.passkey${MAINNET ? ".mainnet" : ""}.json`, import.meta.url),
  );
  const owner = existsSync(ownerPath)
    ? (JSON.parse(readFileSync(ownerPath, "utf8")) as { contractId?: string; ruleId?: number; revokedRuleId?: number })
    : {};
  const ruleId = owner.ruleId ?? owner.revokedRuleId;
  if (!owner.contractId || ruleId === undefined) {
    throw new Error("KYP_OWNER=passkey needs an account with a delegated rule: run `node owner.ts` in examples/owner-passkey");
  }
  state.account = owner.contractId;
  state.rules = { usdc: ruleId };
}
// The passkey account is never written into the probe's own state.
const save = (): void =>
  writeFileSync(STATE_PATH, `${JSON.stringify(PASSKEY_OWNER ? { ...state, ...deployed } : state, null, 2)}\n`);
const log = (step: string, detail: unknown = ""): void => console.log(`[probe] ${step}`, detail);
/** Hash of the last transaction this process submitted, for the explorer link. */
let lastHash = "";
const explorer = (hashHex: string): string => `https://stellar.expert/explorer/${MAINNET ? "public" : "testnet"}/tx/${hashHex}`;

/** Who gets paid: a throwaway account on testnet, the owner's own wallet on mainnet. */
const payeeAddress = (): string => {
  const address = state.payeeAddress ?? (state.payee ? Keypair.fromSecret(state.payee).publicKey() : undefined);
  if (!address) throw new Error("run setup first");
  return address;
};

const sym = (s: string): xdr.ScVal => xdr.ScVal.scvSymbol(s);
const addr = (a: string): xdr.ScVal => new Address(a).toScVal();
const entry = (key: string, val: xdr.ScVal): xdr.ScMapEntry => new xdr.ScMapEntry({ key: sym(key), val });
/** `Signer::External(verifier, key)` of stellar-accounts. */
const externalSigner = (kp: Keypair): xdr.ScVal =>
  xdr.ScVal.scvVec([sym("External"), addr(ED25519_VERIFIER), xdr.ScVal.scvBytes(kp.rawPublicKey())]);

async function fund(publicKey: string): Promise<void> {
  const res = await fetch(`https://friendbot.stellar.org/?addr=${publicKey}`);
  if (!res.ok && res.status !== 400) throw new Error(`friendbot ${res.status}`);
}

async function wait(hashHex: string): Promise<rpc.Api.GetSuccessfulTransactionResponse> {
  for (let i = 0; i < 40; i++) {
    const tx = await server.getTransaction(hashHex);
    if (tx.status === "SUCCESS") return tx;
    if (tx.status === "FAILED") throw new Error(`transaction ${hashHex} failed`);
    await new Promise((r) => setTimeout(r, 1500));
  }
  throw new Error(`transaction ${hashHex} not found in time`);
}

/** Simulates, assembles, signs with a classic account and submits one operation. */
async function submit(op: xdr.Operation, source: Keypair): Promise<xdr.ScVal | undefined> {
  const tx = new TransactionBuilder(await server.getAccount(source.publicKey()), {
    fee: MAINNET ? "1000000" : "10000000",
    networkPassphrase: PASSPHRASE,
  })
    .addOperation(op)
    .setTimeout(120)
    .build();
  const prepared = await server.prepareTransaction(tx);
  prepared.sign(source);
  const sent = await server.sendTransaction(prepared);
  if (sent.status === "ERROR") throw new Error(`send failed: ${sent.errorResult?.toXDR("base64")}`);
  lastHash = sent.hash;
  return (await wait(sent.hash)).returnValue;
}

/** Signs and submits classic operations (trustlines, exchange). */
async function submitClassic(ops: xdr.Operation[], source: Keypair): Promise<void> {
  const horizon = new Horizon.Server(NET.horizonUrl);
  const builder = new TransactionBuilder(await horizon.loadAccount(source.publicKey()), {
    fee: "1000",
    networkPassphrase: PASSPHRASE,
  });
  for (const op of ops) builder.addOperation(op);
  const tx = builder.setTimeout(120).build();
  tx.sign(source);
  await horizon.submitTransaction(tx);
}

async function simulate(op: xdr.Operation, sourceId: string): Promise<rpc.Api.SimulateTransactionSuccessResponse> {
  const source = sourceId === NULL_ACCOUNT ? new Account(NULL_ACCOUNT, "0") : await server.getAccount(sourceId);
  const tx = new TransactionBuilder(source, { fee: "10000000", networkPassphrase: PASSPHRASE })
    .addOperation(op)
    .setTimeout(300)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    // The top level error is a generic auth failure; the contract error that
    // caused it is in the diagnostic events.
    const events = JSON.stringify((sim as unknown as { events?: unknown[] }).events ?? [], (_k, v: unknown) =>
      typeof v === "bigint" ? String(v) : v,
    );
    const codes = [...new Set([...events.matchAll(/"error":\{"contract":(\d+)\}/g)].map((m) => m[1]))];
    const summary = sim.error.split("\n")[0] ?? "";
    throw new Error(`simulation failed: ${summary}${codes.map((c) => ` Error(Contract, #${c})`).join("")}`);
  }
  if (process.env.PROBE_DEBUG) {
    const data = (sim as rpc.Api.SimulateTransactionSuccessResponse).transactionData.build();
    const r = data.resources;
    console.log("[probe] resources", JSON.stringify({
      instructions: r.instructions, diskReadBytes: r.diskReadBytes, writeBytes: r.writeBytes,
      readOnly: r.footprint.readOnly.length, readWrite: r.footprint.readWrite.length,
      resourceFee: String(data.resourceFee),
    }));
    // Facilitators reject any contract event that is not the token transfer.
    for (const d of (sim as rpc.Api.SimulateTransactionSuccessResponse).events ?? []) {
      if (d.event.type.name !== "contract") continue;
      const id = d.event.contractId
        ? Address.fromScAddress(xdr.ScAddress.scAddressTypeContract(d.event.contractId)).toString()
        : "?";
      console.log("[probe] contract event", id, d.event.body.v0.topics.map((t) => String(scValToNative(t))).join(","));
    }
  }
  return sim as rpc.Api.SimulateTransactionSuccessResponse;
}

const countInvocations = (inv: xdr.SorobanAuthorizedInvocation): number =>
  1 + inv.subInvocations.reduce((n, sub) => n + countInvocations(sub), 0);

/**
 * Signs a smart-account auth entry for an admin call with the operator key
 * (default rule, id 0). `signAuthEntryWithSigners` refuses account mutations
 * on purpose, so the AuthPayload is built here.
 */
function signAdminEntry(e: xdr.SorobanAuthorizationEntry, operator: Keypair, expiration: number): xdr.SorobanAuthorizationEntry {
  const ids = new Array<number>(countInvocations(e.rootInvocation)).fill(0);
  const { authDigest } = computeEntryAuthDigest(PASSPHRASE, e.toXDR("base64"), expiration, ids, DIGEST_SCHEME);
  const payload = xdr.ScVal.scvMap([
    entry("context_rule_ids", xdr.ScVal.scvVec(ids.map((i) => xdr.ScVal.scvU32(i)))),
    entry(
      "signers",
      xdr.ScVal.scvMap([
        new xdr.ScMapEntry({ key: externalSigner(operator), val: xdr.ScVal.scvBytes(operator.sign(authDigest)) }),
      ]),
    ),
  ]);
  const { credentials } = e;
  if (credentials.type !== "sorobanCredentialsAddress" && credentials.type !== "sorobanCredentialsAddressV2") {
    throw new Error(`unexpected credentials ${credentials.type}`);
  }
  const updated = new xdr.SorobanAddressCredentials({
    address: credentials.value.address,
    nonce: credentials.value.nonce,
    signatureExpirationLedger: expiration,
    signature: payload,
  });
  return new xdr.SorobanAuthorizationEntry({
    credentials:
      credentials.type === "sorobanCredentialsAddress"
        ? xdr.SorobanCredentials.sorobanCredentialsAddress(updated)
        : xdr.SorobanCredentials.sorobanCredentialsAddressV2(updated),
    rootInvocation: e.rootInvocation,
  });
}

/** Classic balances of an account, or undefined when the account does not exist yet. */
async function balances(publicKey: string): Promise<{ xlm: number; usdc: number | undefined } | undefined> {
  const horizon = new Horizon.Server(NET.horizonUrl);
  try {
    const account = await horizon.loadAccount(publicKey);
    const native = account.balances.find((b) => b.asset_type === "native");
    const usdc = account.balances.find(
      (b) => "asset_code" in b && b.asset_code === "USDC" && b.asset_issuer === NET.usdcIssuer,
    );
    return { xlm: Number(native?.balance ?? "0"), usdc: usdc ? Number(usdc.balance) : undefined };
  } catch (error) {
    if ((error as { response?: { status?: number } }).response?.status === 404) return undefined;
    throw error;
  }
}

/**
 * Mainnet: nothing is created out of thin air. The owner funds the operator
 * from their own wallet and names their own wallet as the payee, so every
 * payment of the demo goes back to them. Returns false while funds are missing.
 */
async function mainnetFunding(operator: Keypair): Promise<boolean> {
  const payee = process.env.KYP_PAYEE ?? state.payeeAddress;
  if (!payee || !StrKey.isValidEd25519PublicKey(payee)) {
    throw new Error("set KYP_PAYEE to the public address (G...) of your own wallet: it receives the payments");
  }
  if (payee === operator.publicKey()) throw new Error("KYP_PAYEE must differ from the operator");
  state.payeeAddress = payee;
  save();
  log("payee (your wallet)", payee);
  const payeeFunds = await balances(payee);
  if (payeeFunds?.usdc === undefined) {
    throw new Error("the payee wallet has no USDC trustline on mainnet, so it could not be paid");
  }

  const funds = await balances(operator.publicKey());
  if (!state.policy && (funds?.xlm ?? 0) < MAINNET_MIN_XLM) {
    log(`WAITING: send ${MAINNET_MIN_XLM} XLM to the operator from your own wallet, then run setup again`);
    log("operator balance", funds ? `${funds.xlm} XLM` : "account not created yet");
    return false;
  }
  if (state.usdcFunded) return true;
  if (funds?.usdc === undefined) {
    await submitClassic([Operation.changeTrust({ asset: USDC })], operator);
    log("operator can now receive USDC");
  }
  if ((funds?.usdc ?? 0) < Number(FUND_USDC)) {
    log(`WAITING: send ${FUND_USDC} USDC to the operator from your own wallet, then run setup again`);
    log("operator balance", `${funds?.usdc ?? 0} USDC`);
    return false;
  }
  return true;
}

async function setup(): Promise<void> {
  const operator = state.operator ? Keypair.fromSecret(state.operator) : Keypair.random();
  const agent = state.agent ? Keypair.fromSecret(state.agent) : Keypair.random();
  const evaluator = state.evaluator ? Keypair.fromSecret(state.evaluator) : Keypair.random();
  Object.assign(state, { operator: operator.secret(), agent: agent.secret(), evaluator: evaluator.secret() });
  save();
  log("network", NETWORK);
  log("operator", operator.publicKey());
  if (MAINNET) {
    if (!(await mainnetFunding(operator))) return;
  } else {
    const payee = state.payee ? Keypair.fromSecret(state.payee) : Keypair.random();
    state.payee = payee.secret();
    save();
    await Promise.all([fund(operator.publicKey()), fund(payee.publicKey())]);
    log("payee", payee.publicKey());
  }

  const price = await simulate(
    Operation.invokeContractFunction({
      contract: REFLECTOR,
      function: "lastprice",
      args: [xdr.ScVal.scvVec([sym("Other"), sym("USDC")])],
    }),
    operator.publicKey(),
  );
  log("reflector USDC price", scValToNative(price.result!.retval));

  if (!state.policy) {
    let wasmHash = Buffer.from(POLICY_WASM_HASH, "hex");
    if (existsSync(POLICY_WASM)) {
      const wasm = readFileSync(POLICY_WASM);
      await submit(Operation.uploadContractWasm({ wasm }), operator);
      wasmHash = Buffer.from(hash(wasm));
      log("kyp-policy code", `local build ${wasmHash.toString("hex")}`);
    } else {
      log("kyp-policy code", `no local build, using the one installed on the network ${POLICY_WASM_HASH}`);
    }
    const ret = await submit(
      Operation.createCustomContract({
        address: new Address(operator.publicKey()),
        wasmHash,
        salt: randomBytes(32),
      }),
      operator,
    );
    state.policy = Address.fromScVal(ret!).toString();
    save();
  }
  log("kyp-policy", state.policy);

  if (!state.account) {
    const ret = await submit(
      Operation.createCustomContract({
        address: new Address(operator.publicKey()),
        wasmHash: Buffer.from(ACCOUNT_WASM_HASH, "hex"),
        salt: randomBytes(32),
        // Default rule: the operator's key, no policies.
        constructorArgs: [xdr.ScVal.scvVec([externalSigner(operator)]), xdr.ScVal.scvMap([])],
      }),
      operator,
    );
    state.account = Address.fromScVal(ret!).toString();
    save();
    if (!MAINNET) {
      await submit(
        Operation.invokeContractFunction({
          contract: NATIVE_SAC,
          function: "transfer",
          args: [addr(operator.publicKey()), addr(state.account), nativeToScVal(200n * STROOPS, { type: "i128" })],
        }),
        operator,
      );
    }
  }
  log("smart account", state.account);

  if (!state.usdcFunded) {
    if (!MAINNET) {
      // Testnet USDC is bought with XLM on the testnet exchange; the smart
      // account is a contract and needs no trustline, the payee does.
      await submitClassic(
        [
          Operation.changeTrust({ asset: USDC }),
          Operation.pathPaymentStrictReceive({
            sendAsset: Asset.native(),
            sendMax: "100",
            destination: operator.publicKey(),
            destAsset: USDC,
            destAmount: "20",
          }),
        ],
        operator,
      );
      await submitClassic([Operation.changeTrust({ asset: USDC })], Keypair.fromSecret(state.payee!));
    }
    await submit(
      Operation.invokeContractFunction({
        contract: USDC_SAC,
        function: "transfer",
        args: [addr(operator.publicKey()), addr(state.account!), nativeToScVal(FUND_USDC * STROOPS, { type: "i128" })],
      }),
      operator,
    );
    state.usdcFunded = true;
    save();
  }
  log(`smart account funded with ${FUND_USDC} USDC`);

  for (const key of ACTIVE_ASSETS) {
    if (state.rules?.[key] !== undefined) continue;
    const asset = ASSETS[key];
    const params = xdr.ScVal.scvMap([
      entry("asset_decimals", xdr.ScVal.scvU32(7)),
      entry("cap_usd", nativeToScVal(CAP_USD, { type: "i128" })),
      entry("evaluator", externalSigner(evaluator)),
      entry("max_price_age", nativeToScVal(3600n, { type: "u64" })),
      entry("oracle", addr(REFLECTOR)),
      entry("oracle_asset", xdr.ScVal.scvVec([sym("Other"), sym(asset.oracle)])),
    ]);
    const call = (auth?: xdr.SorobanAuthorizationEntry[]): xdr.Operation =>
      Operation.invokeContractFunction({
        contract: state.account!,
        function: "add_context_rule",
        args: [
          xdr.ScVal.scvVec([sym("CallContract"), addr(asset.sac)]),
          nativeToScVal(`kyp-${key}`, { type: "string" }),
          xdr.ScVal.scvVoid(),
          xdr.ScVal.scvVec([externalSigner(agent), externalSigner(evaluator)]),
          xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: addr(state.policy!), val: params })]),
        ],
        ...(auth && { auth }),
      });
    const sim = await simulate(call(), operator.publicKey());
    const expiration = (await server.getLatestLedger()).sequence + 200;
    const signed = (sim.result?.auth ?? []).map((e) => signAdminEntry(e, operator, expiration));
    const ret = await submit(call(signed), operator);
    state.rules = { ...state.rules, [key]: Number((scValToNative(ret!) as { id: number }).id) };
    save();
  }
  log("payment rules", state.rules);
}

/**
 * The evaluator. In production this is a separate service the agent's model
 * cannot run code in; here it is a function so the probe is one file.
 * It looks at the exact transfer it is asked to co-sign, issues a KYP verdict
 * bound to the auth digest, and only then signs.
 */
async function evaluate(
  entryB64: string,
  expiration: number,
  ruleId: number,
  offer: string,
  payment: { payer: string; payee: string; amount: string; sac: string },
  held?: { escrow: string; ref: string },
): Promise<{ verdict: Verdict; signer: Ed25519Signer }> {
  const evaluator = Keypair.fromSecret(state.evaluator!);
  const fn = xdr.SorobanAuthorizationEntry.fromXDR(entryB64, "base64").rootInvocation.function;
  if (fn.type !== "sorobanAuthorizedFunctionTypeContractFn") throw new Error("not a contract call");
  const [from, to, amount] = fn.contractFn.args.map((a) => scValToNative(a) as string | bigint);
  // Under a hold the evaluator co-signs a transfer to the escrow and to nothing else.
  const destination = held?.escrow ?? payment.payee;
  const matches = from === payment.payer && to === destination && String(amount) === payment.amount;
  const { authDigest } = computeEntryAuthDigest(PASSPHRASE, entryB64, expiration, [ruleId], DIGEST_SCHEME);
  const now = Date.now();
  const verdict = await signVerdict(
    {
      v: "kyp-verdict-0",
      id: newVerdictId(),
      issuedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 5 * 60_000).toISOString(),
      decision: !matches ? "block" : held ? "hold" : "allow",
      level: 0,
      checks: [
        { type: "policy.limits", result: "pass" },
        matches
          ? { type: "offer.match", result: "pass" }
          : { type: "offer.match", result: "fail", code: "TRANSFER_DIFFERS_FROM_OFFER" },
        ...(held ? [{ type: "payee.history", result: "flag" as const, code: "FIRST_PAYMENT_TO_PAYEE" }] : []),
      ],
      evaluator: { id: "https://evaluator.example", alg: "ed25519", key: Buffer.from(evaluator.rawPublicKey()).toString("base64") },
      payer: `${NETWORK}:${payment.payer}`,
      payee: { account: `${NETWORK}:${payment.payee}` },
      amount: { value: payment.amount, asset: `${NETWORK}/sep41:${payment.sac}`, decimals: 7 },
      rail: { protocol: "x402", network: NETWORK },
      policyHash: await sha256Hex("probe policy: cap 5 USD per payment"),
      offerHash: await sha256Hex(offer),
      binding: { type: "stellar-auth", payloadHash: authDigest.toString("hex") },
      ...(held && matches && { hold: { route: "escrow" as const, ref: held.ref, account: `${NETWORK}:${held.escrow}` } }),
    },
    evaluator.rawSecretKey(),
  );
  if (!matches) throw new Error("evaluator blocked: the transfer differs from the offer");
  return { verdict, signer: Ed25519Signer.fromSecret(evaluator.secret(), ED25519_VERIFIER) };
}

async function pay(flags: Set<string>, units: bigint, key: AssetKey, held?: { escrow: string; ref: string }): Promise<void> {
  const { account } = state;
  const ruleId = state.rules?.[key];
  const { sac } = ASSETS[key];
  if (!account || ruleId === undefined) throw new Error("run setup first");
  const payee = payeeAddress();
  const amount = String(units * STROOPS); // XLM and USDC both have 7 decimals on Stellar
  // What the payee asked for. Under a hold the money goes to the escrow that
  // names the payee as receiver, so the settlement requirements point there.
  const offered = {
    scheme: "exact",
    network: NETWORK,
    asset: sac,
    amount,
    payTo: payee,
    maxTimeoutSeconds: 300,
    extra: { areFeesSponsored: true },
  };
  const offer = JSON.stringify({ x402Version: 2, accepts: [offered] });
  const destination = held?.escrow ?? payee;
  const requirements = { ...offered, payTo: destination };
  let verdictHash = "";
  const remember = (): void => {
    if (!held) return;
    state.hold = { ...held, units: String(units), verdictHash };
    save();
    log("HELD in escrow", held.escrow);
  };

  const transfer = (auth?: xdr.SorobanAuthorizationEntry[]): xdr.Operation =>
    Operation.invokeContractFunction({
      contract: sac,
      function: "transfer",
      args: [addr(account), addr(destination), nativeToScVal(BigInt(amount), { type: "i128" })],
      ...(auth && { auth }),
    });
  const sim = await simulate(transfer(), NULL_ACCOUNT);
  const unsigned = sim.result?.auth?.[0];
  if (!unsigned) throw new Error("simulation returned no auth entry");
  const expiration = (await server.getLatestLedger()).sequence + 60;
  const options: SignAuthEntryWithSignersOptions = {
    networkPassphrase: PASSPHRASE,
    authDigestScheme: DIGEST_SCHEME,
    contextRuleIds: [ruleId],
    expiration,
  };

  // 1. The agent signs. 2. The evaluator reviews the same entry and co-signs.
  const agent = Ed25519Signer.fromSecret(state.agent!, ED25519_VERIFIER);
  let signedB64 = await signAuthEntryWithSigners(unsigned.toXDR("base64"), [agent], options);
  let verdict: Verdict | undefined;
  if (!flags.has("--no-evaluator")) {
    const review = await evaluate(signedB64, expiration, ruleId, offer, { payer: account, payee, amount, sac }, held);
    verdict = review.verdict;
    verdictHash = verdict.hash;
    signedB64 = await signAuthEntryWithSigners(signedB64, [review.signer], options);
    const check = await verifyVerdict(verdict, {
      trustedKeys: [verdict.body.evaluator.key],
      payment: {
        payer: `${NETWORK}:${account}`,
        payee: `${NETWORK}:${destination}`,
        amount: verdict.body.amount,
        rail: verdict.body.rail,
      },
      offer,
    });
    log("verdict", check.ok ? `${check.decision} ${verdict.hash}` : check.error);
  }
  const signed = xdr.SorobanAuthorizationEntry.fromXDR(signedB64, "base64");

  // Enforcing simulation: runs __check_auth, the KYP policy and the oracle read.
  // With --force a rejected payment is sent to the facilitator anyway, as a
  // dishonest client would, assembled from the unsigned simulation.
  let enforced: rpc.Api.SimulateTransactionSuccessResponse = sim;
  try {
    enforced = await simulate(transfer([signed]), NULL_ACCOUNT);
  } catch (error) {
    const message = (error as Error).message;
    const codes = [...new Set(message.match(/Error\(Contract, #\d+\)/g) ?? [])];
    log("REJECTED in simulation", codes.length > 0 ? codes.join(" ") : message.split("\n")[0]);
    if (!flags.has("--force")) return;
  }
  if (enforced !== sim) log("simulation accepted the signed transfer, resource fee", `${enforced.minResourceFee} stroops`);

  if (flags.has("--local")) {
    const operator = Keypair.fromSecret(state.operator!);
    await submit(transfer([signed]), operator);
    log("SETTLED locally (operator paid the fee)", explorer(lastHash));
    remember();
    return;
  }

  const tx = new TransactionBuilder(new Account(NULL_ACCOUNT, "0"), { fee: "100", networkPassphrase: PASSPHRASE })
    .addOperation(transfer([signed]))
    .setTimeout(300)
    .build();
  const transaction = rpc.assembleTransaction(tx, enforced).build().toXDR();

  // What a dishonest client could attach instead of the verdict for this transfer.
  let attached = verdict;
  if (flags.has("--strip-verdict")) attached = undefined;
  if (flags.has("--foreign-verdict")) {
    // A genuine verdict for the same payer, payee and amount, bound to another authorization.
    const other = await evaluate(signedB64, expiration + 1, ruleId, offer, { payer: account, payee, amount, sac }, held);
    attached = other.verdict;
  }
  const payload = {
    x402Version: 2,
    resource: { url: "https://store.example/probe", description: "KYP testnet probe", mimeType: "application/json" },
    accepted: requirements,
    payload: { transaction },
    ...(attached && { extensions: { kyp: kypVerdictExtension(attached) } }),
  };

  let facilitator: Pick<HTTPFacilitatorClient, "verify" | "settle">;
  if (flags.has("--own")) {
    // The KYP facilitator of apps/facilitator, in process. The operator pays fees.
    const evaluatorKey = Buffer.from(Keypair.fromSecret(state.evaluator!).rawPublicKey()).toString("base64");
    const strangerKey = Buffer.from(Keypair.random().rawPublicKey()).toString("base64");
    facilitator = createKypFacilitator({
      network: NETWORK,
      networkPassphrase: PASSPHRASE,
      feePayerSecret: state.operator!,
      trustedKeys: [flags.has("--untrusted") ? strangerKey : evaluatorKey],
      ...(MAINNET && { rpcUrl: RPC_URL }),
      // The first transfer to a new escrow creates its balance entry, which costs
      // more than the default ceiling of 50,000 stroops.
      ...(held && { maxTransactionFeeStroops: 1_000_000 }),
    }) as never;
  } else {
    const apiKey = process.env.KYP_FACILITATOR_API_KEY;
    if (!apiKey) throw new Error("set KYP_FACILITATOR_API_KEY");
    const headers = { Authorization: `Bearer ${apiKey}` };
    facilitator = new HTTPFacilitatorClient({
      url: FACILITATOR_URL,
      createAuthHeaders: async () => ({ verify: headers, settle: headers, supported: headers }),
    });
  }
  const verified = await facilitator.verify(payload as never, requirements as never);
  log("facilitator verify", verified);
  if (!verified.isValid && !flags.has("--force")) return;
  try {
    const settled = await facilitator.settle(payload as never, requirements as never);
    log("facilitator settle", settled);
    if (settled.success && settled.transaction) log("settled on chain", explorer(settled.transaction));
    if (settled.success) remember();
    if (settled.success && (flags.has("--own") || flags.has("--replay"))) {
      log("same payload again, verify", await facilitator.verify(payload as never, requirements as never));
    }
  } catch (error) {
    log("facilitator settle threw", (error as Error).message.split("\n")[0]);
  }
}

/**
 * Sends every USDC left in the smart account to the payee. The operator signs
 * under the account's default rule: the owner keeps full control of the funds,
 * the KYP rule only limits what the agent can do.
 */
async function sweep(): Promise<void> {
  const { account } = state;
  if (!account) throw new Error("run setup first");
  const operator = Keypair.fromSecret(state.operator!);
  const payee = payeeAddress();
  const balance = await simulate(
    Operation.invokeContractFunction({ contract: USDC_SAC, function: "balance", args: [addr(account)] }),
    operator.publicKey(),
  );
  const amount = scValToNative(balance.result!.retval) as bigint;
  log("smart account USDC balance, in units of 0.0000001", String(amount));
  if (amount === 0n) return;
  const transfer = (auth?: xdr.SorobanAuthorizationEntry[]): xdr.Operation =>
    Operation.invokeContractFunction({
      contract: USDC_SAC,
      function: "transfer",
      args: [addr(account), addr(payee), nativeToScVal(amount, { type: "i128" })],
      ...(auth && { auth }),
    });
  const sim = await simulate(transfer(), operator.publicKey());
  const expiration = (await server.getLatestLedger()).sequence + 200;
  const signed = (sim.result?.auth ?? []).map((e) => signAdminEntry(e, operator, expiration));
  await submit(transfer(signed), operator);
  log("SWEPT to the payee", payee);
}

/** USDC balance of any address (account or contract), in units of 0.0000001. */
async function usdcBalance(address: string): Promise<bigint> {
  const sim = await simulate(
    Operation.invokeContractFunction({ contract: USDC_SAC, function: "balance", args: [addr(address)] }),
    NULL_ACCOUNT,
  );
  return scValToNative(sim.result!.retval) as bigint;
}

/**
 * Trustless Work client for the human side of the escrow. Every transaction the
 * API builds is inspected before it is signed (see escrow-signer.ts).
 */
function escrowApi(expectContract?: string) {
  const apiKey = process.env.KYP_TRUSTLESSWORK_API_KEY;
  if (!apiKey) throw new Error("set KYP_TRUSTLESSWORK_API_KEY (Trustless Work dApp, Settings, API Keys)");
  const keys = [state.approver, state.resolver].filter((s): s is string => !!s).map((s) => Keypair.fromSecret(s));
  return trustlessWork({
    baseUrl: process.env.KYP_TRUSTLESSWORK_URL ?? TRUSTLESS_WORK_URLS[NETWORK as keyof typeof TRUSTLESS_WORK_URLS],
    apiKey,
    sign: inspectingSigner(keys, PASSPHRASE, expectContract),
  });
}

/**
 * The evaluator decides this payment needs a human: the agent may fund an
 * escrow that names the payee as receiver, and nothing else. The escrow is a
 * Trustless Work contract; KYP never holds the money.
 */
async function hold(flags: Set<string>, units: bigint): Promise<void> {
  if (MAINNET) throw new Error("hold is wired for testnet only so far");
  if (state.hold) throw new Error(`a payment is already held in ${state.hold.escrow}: run release or refund first`);
  for (const role of ["approver", "resolver"] as const) {
    if (state[role]) continue;
    const kp = Keypair.random();
    await fund(kp.publicKey());
    state[role] = kp.secret();
    save();
  }
  const approver = Keypair.fromSecret(state.approver!).publicKey();
  // Trustless Work requires the platform address to be able to receive the escrow asset.
  if ((await balances(approver))?.usdc === undefined) {
    await submitClassic([Operation.changeTrust({ asset: USDC })], Keypair.fromSecret(state.approver!));
  }
  const ref = `kyp-${randomBytes(6).toString("hex")}`;
  const reuseIndex = rest.indexOf("--escrow");
  const escrow = reuseIndex >= 0 ? rest[reuseIndex + 1]! : await escrowApi().deploy({
    signer: approver,
    engagementId: ref,
    title: "KYP held payment",
    description: "Agent payment held by a KYP verdict until its owner approves it",
    roles: {
      approver,
      serviceProvider: approver,
      platformAddress: approver,
      releaseSigner: approver,
      disputeResolver: Keypair.fromSecret(state.resolver!).publicKey(),
      receiver: payeeAddress(),
    },
    amount: Number(units),
    platformFee: 0,
    milestones: [{ description: "Owner approves the held payment" }],
    trustline: { address: NET.usdcIssuer, symbol: "USDC" },
  });
  if (!StrKey.isValidContract(escrow)) throw new Error(`unexpected escrow id ${escrow}`);
  log(reuseIndex >= 0 ? "escrow reused (Trustless Work)" : "escrow deployed (Trustless Work)", escrow);
  await pay(flags, units, "usdc", { escrow, ref });
  if (state.hold) log("escrow USDC balance", String(await usdcBalance(escrow)));
}

/** The owner approves: the escrow pays the payee and the evaluator records it. */
async function release(): Promise<void> {
  const held = state.hold;
  if (!held) throw new Error("nothing is held");
  const approver = Keypair.fromSecret(state.approver!).publicKey();
  const payee = payeeAddress();
  const before = await usdcBalance(payee);
  const api = escrowApi(held.escrow);
  await api.changeMilestoneStatus(held.escrow, approver, "approved", `kyp-verdict:${held.verdictHash}`);
  await api.approveMilestone(held.escrow, approver);
  await api.releaseFunds(held.escrow, approver);
  const after = await usdcBalance(payee);
  log("RELEASED to the payee, units of 0.0000001 received (after escrow fee)", String(after - before));

  // The verdict that closes the hold (spec 4.2): allow, superseding the hold.
  const evaluator = Keypair.fromSecret(state.evaluator!);
  const now = Date.now();
  const verdict = await signVerdict(
    {
      v: "kyp-verdict-0",
      id: newVerdictId(),
      issuedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 5 * 60_000).toISOString(),
      decision: "allow",
      level: 0,
      checks: [
        { type: "policy.limits", result: "pass" },
        { type: "human.approval", result: "pass" },
      ],
      evaluator: { id: "https://evaluator.example", alg: "ed25519", key: Buffer.from(evaluator.rawPublicKey()).toString("base64") },
      payer: `${NETWORK}:${state.account!}`,
      payee: { account: `${NETWORK}:${payee}` },
      amount: { value: String(BigInt(held.units) * STROOPS), asset: `${NETWORK}/sep41:${USDC_SAC}`, decimals: 7 },
      rail: { protocol: "x402", network: NETWORK },
      policyHash: await sha256Hex("probe policy: cap 5 USD per payment"),
      supersedes: held.verdictHash,
    },
    evaluator.rawSecretKey(),
  );
  log("superseding verdict", `allow ${verdict.hash} supersedes ${held.verdictHash}`);
  delete state.hold;
  save();
}

/** The owner rejects: a dispute is opened and the resolver sends the funds back. */
async function refund(): Promise<void> {
  const held = state.hold;
  if (!held) throw new Error("nothing is held");
  const approver = Keypair.fromSecret(state.approver!).publicKey();
  const resolver = Keypair.fromSecret(state.resolver!).publicKey();
  const before = await usdcBalance(state.account!);
  const api = escrowApi(held.escrow);
  await api.dispute(held.escrow, approver);
  await api.resolveDispute(held.escrow, resolver, [{ address: state.account!, amount: Number(held.units) }]);
  const after = await usdcBalance(state.account!);
  log("REFUNDED to the smart account, units of 0.0000001 returned", String(after - before));
  delete state.hold;
  save();
}

const [command, ...rest] = process.argv.slice(2);
const flags = new Set(rest.filter((a) => a.startsWith("--")));
const amountIndex = rest.indexOf("--amount");
const units = amountIndex >= 0 ? BigInt(rest[amountIndex + 1] ?? "1") : 1n;
const assetIndex = rest.indexOf("--asset");
const assetKey = (assetIndex >= 0 ? rest[assetIndex + 1] : PASSKEY_OWNER ? "usdc" : ACTIVE_ASSETS[0]) as AssetKey;
if (!ACTIVE_ASSETS.includes(assetKey)) throw new Error(`--asset must be one of ${ACTIVE_ASSETS.join(", ")}`);
if (PASSKEY_OWNER && command !== "pay") throw new Error("with KYP_OWNER=passkey only `pay` runs: the owner console does the rest");
if (PASSKEY_OWNER) log("paying from the passkey account", state.account);
if (command === "setup") await setup();
else if (command === "pay") await pay(flags, units, assetKey);
else if (command === "sweep") await sweep();
else if (command === "hold") await hold(flags, units);
else if (command === "release") await release();
else if (command === "refund") await refund();
else console.log("usage: node probe.ts setup | sweep | hold [--amount N] [--own] | release | refund | pay [--asset xlm|usdc] [--amount N] [--no-evaluator] [--local] [--force] [--replay] [--own [--strip-verdict|--foreign-verdict|--untrusted]]");
