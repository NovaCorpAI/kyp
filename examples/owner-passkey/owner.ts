/**
 * The owner's console: a smart account whose owner key is a passkey.
 *
 * The owner creates the account with a fingerprint or PIN (no seed phrase),
 * delegates one narrow rule to the agent (USDC transfers that carry the KYP
 * evaluator's signature, capped in USD), and can take that rule away again.
 * The agent never holds the owner's key: it only has the key of its rule.
 *
 * `node owner.ts`, then open http://localhost:4024. Needs the deployment of
 * `examples/testnet-probe` (operator, agent, evaluator and policy contract).
 *
 * Testnet by default. KYP_NETWORK=mainnet with KYP_ALLOW_MAINNET=yes runs on
 * mainnet with real funds: the contract is unaudited, the account is funded
 * from the owner's own wallet and the owner takes the balance back with the
 * passkey when done. The passkey belongs to `localhost`, so this account is for
 * a demonstration, not for keeping funds.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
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
  xdr,
} from "@stellar/stellar-sdk";
import {
  buildDirectTokenTransfer,
  createCallContractContext,
  createEd25519Signer,
  MemoryStorage,
  signerToScVal,
  SmartAccountKit,
  type StoredCredential,
  type StoredSession,
  type TransactionResult,
} from "smart-account-kit";
import { createWebAuthnBridge, readJson } from "./webauthn-bridge.ts";

const PORT = 4024;
const ORIGIN = `http://localhost:${PORT}`;
const MAINNET = process.env.KYP_NETWORK === "mainnet";
if (MAINNET && process.env.KYP_ALLOW_MAINNET !== "yes") {
  throw new Error("mainnet moves real funds and this contract is unaudited: set KYP_ALLOW_MAINNET=yes to go on");
}
// The verifiers are the ones stellar/smart-account-kit publishes for stellar-accounts v0.8.0.
// The mainnet WebAuthn verifier runs the same code as the testnet one (WASM e63a030d...2b76).
const NET = MAINNET
  ? {
      caip2: "stellar:pubnet",
      rpcUrl: process.env.KYP_RPC_URL ?? "https://mainnet.sorobanrpc.com",
      horizonUrl: "https://horizon.stellar.org",
      passphrase: Networks.PUBLIC,
      webauthnVerifier: "CB7HENHJ7NF34I5FFXQK7D5I3WWQRGB5O5XO77D3NXMT7LM7LOKRQ5YR",
      ed25519Verifier: "CBOOZV2BK5OETGL4Q4KGEBESPRLJFN7DOFWDT7OZGLD7EQEZUVOWUEMC",
      usdcSac: "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75",
      reflector: "CAFJZQWSED6YAWZU3GWRTOCNPPCGBN32L7QV43XX5LZLFTK6JLN34DLN",
      probeState: "../testnet-probe/.state.mainnet.json",
      ownerState: "./.state.passkey.mainnet.json",
    }
  : {
      caip2: "stellar:testnet",
      rpcUrl: "https://soroban-testnet.stellar.org",
      horizonUrl: "https://horizon-testnet.stellar.org",
      passphrase: Networks.TESTNET,
      webauthnVerifier: "CC7EKIHQP3TN4CARQDND6CEOY2UXLWWC2X5GHTD5NLAT7BG5GPZIOM3F",
      ed25519Verifier: "CAAVTMCBXEIBPR64EAASKFXERVPYFZA2JYP5A3BG6PESWEFUJX5IHKN4",
      usdcSac: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
      reflector: "CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63",
      probeState: "../testnet-probe/.state.json",
      ownerState: "./.state.passkey.json",
    };
const PASSPHRASE = NET.passphrase;
const RPC_URL = NET.rpcUrl;
// stellar-accounts v0.8.0, same hash on both networks.
const ACCOUNT_WASM_HASH = "c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1";
const WEBAUTHN_VERIFIER = NET.webauthnVerifier;
const ED25519_VERIFIER = NET.ed25519Verifier;
const USDC_SAC = NET.usdcSac;
const REFLECTOR = NET.reflector;
const NULL_ACCOUNT = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const UNITS_PER_USDC = 10_000_000n;
/** USD cap of the agent's rule, 7 decimals. The oracle prices it, so 5 USDC can be a little over 5 USD. */
const CAP_USD = 5n * 10_000_000n;
/**
 * USDC a new account starts with, so the agent has something to spend. On
 * testnet the demo store sends play money; on mainnet it is the owner's own
 * USDC, sent to the operator beforehand.
 */
const FUND_USDC = BigInt(process.env.KYP_FUND_USDC ?? (MAINNET ? "5" : "6"));
/** XLM the operator must hold on mainnet before an account is created: it pays every fee of the run. */
const MAINNET_MIN_XLM = 10;

/** A refusal an agent or a page can act on. */
class OwnerError extends Error {
  readonly code: string;
  readonly hint: string;
  readonly status: number;
  constructor(code: string, message: string, hint: string, status = 400) {
    super(message);
    this.code = code;
    this.hint = hint;
    this.status = status;
  }
}

interface ProbeState {
  operator: string;
  agent: string;
  evaluator: string;
  /** Testnet: the demo store's key. */
  payee?: string;
  /** Mainnet: the owner's own wallet, which receives payments and the balance at the end. */
  payeeAddress?: string;
  policy: string;
}
/** Public values only: the passkey itself never leaves the authenticator. */
interface OwnerState {
  contractId?: string;
  credentialId?: string;
  ruleId?: number;
  /** The rule the agent had before it was revoked, so a later payment attempt can show the refusal. */
  revokedRuleId?: number;
}

const PROBE_STATE = fileURLToPath(new URL(NET.probeState, import.meta.url));
const OWNER_STATE = fileURLToPath(new URL(NET.ownerState, import.meta.url));
const KIT_STATE = OWNER_STATE.replace(/\.json$/, ".kit.json");

/**
 * The kit's record of the account (public values only), kept on disk. Without
 * it, a restarted console can only reconnect by asking an indexer how the
 * account was created, and the account is out of reach while the indexer lags.
 */
class FileStorage extends MemoryStorage {
  private loaded = false;
  private async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    if (!existsSync(KIT_STATE)) return;
    const saved = JSON.parse(readFileSync(KIT_STATE, "utf8")) as {
      credentials: (Omit<StoredCredential, "publicKey"> & { publicKey: string })[];
      session: StoredSession | null;
    };
    for (const c of saved.credentials) {
      await super.save({ ...c, publicKey: new Uint8Array(Buffer.from(c.publicKey, "base64")) });
    }
    if (saved.session) await super.saveSession(saved.session);
  }
  private async persist(): Promise<void> {
    const credentials = (await super.getAll()).map((c) => ({ ...c, publicKey: Buffer.from(c.publicKey).toString("base64") }));
    writeFileSync(KIT_STATE, JSON.stringify({ credentials, session: await super.getSession() }, null, 2));
  }
  override async save(credential: StoredCredential): Promise<void> {
    await this.load();
    await super.save(credential);
    await this.persist();
  }
  override async get(credentialId: string): Promise<StoredCredential | null> {
    await this.load();
    return super.get(credentialId);
  }
  override async getByContract(contractId: string): Promise<StoredCredential[]> {
    await this.load();
    return super.getByContract(contractId);
  }
  override async getAll(): Promise<StoredCredential[]> {
    await this.load();
    return super.getAll();
  }
  override async delete(credentialId: string): Promise<void> {
    await this.load();
    await super.delete(credentialId);
    await this.persist();
  }
  override async update(
    credentialId: string,
    updates: Partial<Omit<StoredCredential, "credentialId" | "publicKey">>,
  ): Promise<void> {
    await this.load();
    await super.update(credentialId, updates);
    await this.persist();
  }
  override async clear(): Promise<void> {
    await super.clear();
    await this.persist();
  }
  override async saveSession(session: StoredSession): Promise<void> {
    await this.load();
    await super.saveSession(session);
    await this.persist();
  }
  override async getSession(): Promise<StoredSession | null> {
    await this.load();
    return super.getSession();
  }
  override async clearSession(): Promise<void> {
    await this.load();
    await super.clearSession();
    await this.persist();
  }
}

if (!existsSync(PROBE_STATE)) {
  throw new Error(`no ${MAINNET ? "mainnet" : "testnet"} deployment found: run \`node probe.ts setup\` in examples/testnet-probe first`);
}
const probe = JSON.parse(readFileSync(PROBE_STATE, "utf8")) as ProbeState;
for (const key of ["operator", "agent", "evaluator", "policy", MAINNET ? "payeeAddress" : "payee"] as const) {
  if (!probe[key]) throw new Error(`the probe state has no ${key}: run \`node probe.ts setup\` first`);
}
const operator = Keypair.fromSecret(probe.operator);
const agent = Keypair.fromSecret(probe.agent);
const evaluator = Keypair.fromSecret(probe.evaluator);
/** Testnet only: the demo store, which hands out play money. */
const store = MAINNET ? undefined : Keypair.fromSecret(probe.payee!);
/** Where the owner's balance goes back to: their own wallet on mainnet, the demo store on testnet. */
const ownerWallet = MAINNET ? probe.payeeAddress! : store!.publicKey();
if (!StrKey.isValidEd25519PublicKey(ownerWallet)) throw new Error("the probe state names no valid wallet to return funds to");
/** Who sends the first USDC to a new account. */
const funder = store ?? operator;

const state: OwnerState = existsSync(OWNER_STATE) ? (JSON.parse(readFileSync(OWNER_STATE, "utf8")) as OwnerState) : {};
const save = (): void => writeFileSync(OWNER_STATE, JSON.stringify(state, null, 2));

const server = new rpc.Server(RPC_URL);
const bridge = createWebAuthnBridge();
const kit = new SmartAccountKit({
  rpcUrl: RPC_URL,
  networkPassphrase: PASSPHRASE,
  accountWasmHash: ACCOUNT_WASM_HASH,
  webauthnVerifierAddress: WEBAUTHN_VERIFIER,
  ed25519VerifierAddress: ED25519_VERIFIER,
  // The operator pays the network fees of the owner's actions. It signs nothing
  // on the owner's behalf: every change to the account needs the passkey.
  deployerSecret: probe.operator,
  storage: new FileStorage(),
  rpId: "localhost",
  rpName: "KYP owner console",
  allowedOrigins: [ORIGIN],
  webAuthn: bridge.webAuthn,
});

const addr = (a: string): xdr.ScVal => new Address(a).toScVal();
const sym = (s: string): xdr.ScVal => xdr.ScVal.scvSymbol(s);
const entry = (key: string, val: xdr.ScVal): xdr.ScMapEntry => new xdr.ScMapEntry({ key: sym(key), val });
const formatUsdc = (units: bigint): string => {
  const fraction = (units % UNITS_PER_USDC).toString().padStart(7, "0").replace(/0+$/, "");
  return fraction ? `${units / UNITS_PER_USDC}.${fraction}` : `${units / UNITS_PER_USDC}`;
};

async function usdcBalance(address: string): Promise<bigint> {
  const tx = new TransactionBuilder(new Account(NULL_ACCOUNT, "0"), { fee: "100", networkPassphrase: PASSPHRASE })
    .addOperation(Operation.invokeContractFunction({ contract: USDC_SAC, function: "balance", args: [addr(address)] }))
    .setTimeout(300)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (!rpc.Api.isSimulationSuccess(sim)) throw new OwnerError("RPC_SIMULATION_FAILED", "could not read the balance", "try again", 502);
  return scValToNative(sim.result!.retval) as bigint;
}

/** Signs and submits one contract call with a plain key (never the owner's), and waits for it. */
async function submitWith(signer: Keypair, op: xdr.Operation): Promise<string> {
  const tx = new TransactionBuilder(await server.getAccount(signer.publicKey()), { fee: MAINNET ? "100000" : "100", networkPassphrase: PASSPHRASE })
    .addOperation(op)
    .setTimeout(120)
    .build();
  const prepared = await server.prepareTransaction(tx);
  prepared.sign(signer);
  const sent = await server.sendTransaction(prepared);
  if (sent.status === "ERROR") throw new OwnerError("NETWORK_REFUSED", "the network refused the transaction", "try again", 502);
  for (let i = 0; i < 30; i++) {
    const found = await server.getTransaction(sent.hash);
    if (found.status === rpc.Api.GetTransactionStatus.SUCCESS) return sent.hash;
    if (found.status === rpc.Api.GetTransactionStatus.FAILED) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new OwnerError("TRANSACTION_FAILED", "the transaction did not succeed on chain", "check the hash in an explorer", 502);
}

function mustSucceed(result: TransactionResult, what: string): string {
  if (result.success) return result.hash;
  throw new OwnerError(
    "OWNER_ACTION_FAILED",
    `${what} failed: ${result.error.message}`,
    "the account was not changed; fix the cause and try again",
    502,
  );
}

/**
 * Mainnet: before the passkey deploys anything, the operator must hold the
 * USDC the account starts with and the XLM for the fees. Both come from the
 * owner's own wallet; nothing is created here.
 */
async function requireMainnetFunds(): Promise<void> {
  const res = await fetch(`${NET.horizonUrl}/accounts/${operator.publicKey()}`);
  if (!res.ok) throw new OwnerError("RPC_READ_FAILED", "could not read the operator's balances", "try again", 502);
  const { balances } = (await res.json()) as { balances: { asset_type: string; asset_code?: string; balance: string }[] };
  // Horizon prints balances with 7 decimals: compare them as integers, never as floats.
  const units = (text: string): bigint => {
    const [whole = "0", fraction = ""] = text.split(".");
    return BigInt(whole) * UNITS_PER_USDC + BigInt(fraction.padEnd(7, "0").slice(0, 7));
  };
  const xlm = units(balances.find((b) => b.asset_type === "native")?.balance ?? "0");
  const usdc = units(balances.find((b) => b.asset_code === "USDC")?.balance ?? "0");
  if (xlm < BigInt(MAINNET_MIN_XLM) * UNITS_PER_USDC || usdc < FUND_USDC * UNITS_PER_USDC) {
    throw new OwnerError(
      "OPERATOR_NEEDS_FUNDS",
      `the operator holds ${formatUsdc(xlm)} XLM and ${formatUsdc(usdc)} USDC; it needs ${MAINNET_MIN_XLM} XLM and ${FUND_USDC} USDC`,
      `send the difference from your own wallet to ${operator.publicKey()}, then try again; nothing was created`,
      409,
    );
  }
}

let connected = false;
/** Proves the passkey controls the account (one prompt) before the first action after a restart. */
async function connect(): Promise<void> {
  if (connected) return;
  if (!state.contractId || !state.credentialId) {
    throw new OwnerError("NO_ACCOUNT", "there is no account yet", "create the account first", 409);
  }
  await kit.connectWallet({ contractId: state.contractId, credentialId: state.credentialId });
  connected = true;
}

/** One prompt: creates the passkey and deploys the account with it as the only owner. */
async function create(): Promise<unknown> {
  if (state.contractId) throw new OwnerError("ACCOUNT_EXISTS", "this console already has an account", "use it, or take the balance back and delete its state file to start over", 409);
  if (MAINNET) await requireMainnetFunds();
  const made = await kit.createWallet("KYP owner console", "owner", { autoSubmit: true, forceMethod: "rpc" });
  if (!made.submitResult) throw new OwnerError("OWNER_ACTION_FAILED", "the account was not deployed", "try again", 502);
  const deployTx = mustSucceed(made.submitResult, "deploying the account");
  state.contractId = made.contractId;
  state.credentialId = made.credentialId;
  save();
  connected = true;
  // Something for the agent to spend: play money from the demo store on testnet,
  // the owner's own USDC (held by the operator) on mainnet.
  const fundTx = await submitWith(
    funder,
    Operation.invokeContractFunction({
      contract: USDC_SAC,
      function: "transfer",
      args: [addr(funder.publicKey()), addr(made.contractId), nativeToScVal(FUND_USDC * UNITS_PER_USDC, { type: "i128" })],
    }),
  );
  return { account: made.contractId, deployTx, fundTx };
}

/** One prompt: gives the agent a rule limited to USDC transfers the evaluator co-signs, under the USD cap. */
async function delegate(): Promise<unknown> {
  await connect();
  if (state.ruleId !== undefined) throw new OwnerError("ALREADY_DELEGATED", "the agent already has a rule", "revoke it first", 409);
  const evaluatorSigner = createEd25519Signer(ED25519_VERIFIER, evaluator.rawPublicKey());
  const params = xdr.ScVal.scvMap([
    entry("asset_decimals", xdr.ScVal.scvU32(7)),
    entry("cap_usd", nativeToScVal(CAP_USD, { type: "i128" })),
    entry("evaluator", signerToScVal(evaluatorSigner)),
    entry("max_price_age", nativeToScVal(3600n, { type: "u64" })),
    entry("oracle", addr(REFLECTOR)),
    entry("oracle_asset", xdr.ScVal.scvVec([sym("Other"), sym("USDC")])),
  ]);
  const ruleId = await kit.rules.count();
  const tx = await kit.rules.add(
    createCallContractContext(USDC_SAC),
    "kyp-usdc",
    [createEd25519Signer(ED25519_VERIFIER, agent.rawPublicKey()), evaluatorSigner],
    new Map<string, unknown>([[probe.policy, params]]),
  );
  const hash = mustSucceed(await kit.signAndSubmitAdmin(tx, { forceMethod: "rpc" }), "delegating to the agent");
  state.ruleId = ruleId;
  delete state.revokedRuleId;
  save();
  return { ruleId, tx: hash };
}

/** One prompt: removes the agent's rule. Its key signs nothing on this account afterwards. */
async function revoke(): Promise<unknown> {
  await connect();
  if (state.ruleId === undefined) throw new OwnerError("NOT_DELEGATED", "the agent has no rule", "nothing to revoke", 409);
  const tx = await kit.rules.remove(state.ruleId);
  const hash = mustSucceed(await kit.signAndSubmitAdmin(tx, { forceMethod: "rpc" }), "revoking the agent");
  const removed = state.ruleId;
  delete state.ruleId;
  state.revokedRuleId = removed;
  save();
  return { removedRuleId: removed, tx: hash };
}

/**
 * One prompt: the owner takes the whole USDC balance back to their wallet. The
 * passkey needs nobody else for this; the agent cannot move a unit without the evaluator.
 */
async function withdraw(): Promise<unknown> {
  await connect();
  const balance = await usdcBalance(state.contractId!);
  if (balance === 0n) throw new OwnerError("NOTHING_TO_WITHDRAW", "the account holds no USDC", "nothing to take back", 409);
  const tx = await buildDirectTokenTransfer(
    { rpc: server, networkPassphrase: PASSPHRASE, timeoutInSeconds: 120 },
    USDC_SAC,
    state.contractId!,
    ownerWallet,
    balance,
  );
  const hash = mustSucceed(await kit.signAndSubmit(tx, { forceMethod: "rpc" }), "taking the balance back");
  return { usdc: formatUsdc(balance), to: ownerWallet, tx: hash };
}

async function status(): Promise<unknown> {
  return {
    network: NET.caip2,
    account: state.contractId ?? null,
    agentRule: state.ruleId ?? null,
    capUsd: "5",
    fundUsdc: String(FUND_USDC),
    ownerWallet,
    usdc: state.contractId ? formatUsdc(await usdcBalance(state.contractId)) : null,
  };
}

const actions: Record<string, () => Promise<unknown>> = { create, delegate, revoke, withdraw };
let busy = false;

const send = (res: ServerResponse, statusCode: number, body: unknown): void => {
  res.writeHead(statusCode, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
};

const PAGE = readFileSync(fileURLToPath(new URL("./page.html", import.meta.url)));
// The browser build that @simplewebauthn/browser ships, served as is.
const WEBAUTHN_BUNDLE = readFileSync(
  fileURLToPath(new URL("./node_modules/@simplewebauthn/browser/dist/bundle/index.umd.min.js", import.meta.url)),
);

createServer(async (req, res) => {
  try {
    const path = (req.url ?? "").split("?")[0] ?? "";
    // Only this page may call the console: any other site's request is refused.
    if (req.method === "POST" && req.headers.origin !== ORIGIN) {
      return send(res, 403, { code: "FORBIDDEN_ORIGIN", message: "requests must come from the owner page", hint: `open ${ORIGIN}` });
    }
    if (req.method === "GET" && path === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      return void res.end(PAGE);
    }
    if (req.method === "GET" && path === "/webauthn.js") {
      res.writeHead(200, { "content-type": "text/javascript" });
      return void res.end(WEBAUTHN_BUNDLE);
    }
    if (await bridge.handle(req, res)) return;
    if (req.method === "GET" && path === "/api/status") return send(res, 200, await status());
    const action = req.method === "POST" && path.startsWith("/api/") ? actions[path.slice(5)] : undefined;
    if (action) {
      await readJson(req);
      if (busy) throw new OwnerError("BUSY", "another action is in progress", "wait for it to finish", 409);
      busy = true;
      try {
        return send(res, 200, await action());
      } finally {
        busy = false;
      }
    }
    send(res, 404, { code: "NOT_FOUND", message: "no such route", hint: `open ${ORIGIN}` });
  } catch (error) {
    const known = error as Partial<OwnerError>;
    const body = {
      code: typeof known.code === "string" ? known.code : "OWNER_CONSOLE_ERROR",
      message: error instanceof Error ? error.message : "unexpected error",
      hint: typeof known.hint === "string" ? known.hint : "see the console's log",
    };
    console.log(JSON.stringify({ level: "error", ...body }));
    if (!res.headersSent) send(res, typeof known.status === "number" ? known.status : 500, body);
  }
}).listen(PORT, "127.0.0.1", () => {
  console.log(JSON.stringify({ level: "info", message: "owner console listening", url: ORIGIN, network: NET.caip2 }));
});
