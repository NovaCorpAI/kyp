/**
 * The owner's console, in the browser: a smart account whose owner key is a passkey.
 *
 * The owner creates the account with a fingerprint or PIN (no seed phrase),
 * gives the agent one narrow rule (USDC transfers that carry the KYP
 * evaluator's signature, capped in USD), and can take that rule away again.
 *
 * Everything runs in this page against Stellar testnet. There is no server:
 * the passkey stays in the authenticator, and the only key this page keeps is
 * a throwaway testnet key that pays network fees with play money. That key
 * cannot change the account: every change needs the passkey.
 */
import "./buffer-shim.ts";
import {
  Account,
  Address,
  Keypair,
  nativeToScVal,
  Networks,
  Operation,
  rpc,
  scValToNative,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import {
  createCallContractContext,
  createEd25519Signer,
  signerToScVal,
  SmartAccountKit,
  type TransactionResult,
} from "smart-account-kit";

const PASSPHRASE = Networks.TESTNET;
const RPC_URL = "https://soroban-testnet.stellar.org";
const FRIENDBOT = "https://friendbot.stellar.org";
const EXPLORER = "https://stellar.expert/explorer/testnet";
// stellar-accounts v0.8.0 and its verifiers, as published by stellar/smart-account-kit for testnet.
const ACCOUNT_WASM_HASH = "c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1";
const WEBAUTHN_VERIFIER = "CC7EKIHQP3TN4CARQDND6CEOY2UXLWWC2X5GHTD5NLAT7BG5GPZIOM3F";
const ED25519_VERIFIER = "CAAVTMCBXEIBPR64EAASKFXERVPYFZA2JYP5A3BG6PESWEFUJX5IHKN4";
const USDC_SAC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const REFLECTOR = "CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63";
// KYP Labs' testnet deployment: the policy contract, and the public keys of the demo agent and evaluator.
const POLICY = "CDWVVSS27JLJGDNCV3IPXEH6DFGE7QGRBNU4KSHRQNWUHIRO6HRPEEXL";
const AGENT = "GCYG65J7TST53JQQQH6RYG4NKFYALLS3CR5DKMO2MQVECXDT4YMCA7IJ";
const EVALUATOR = "GCKO4TBIIYGMITCGR3NP35GOH4ZNCI7XRICLHRCS7OZ42HQTRFVXBPBI";
const NULL_ACCOUNT = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const RULE_NAME = "kyp-usdc";
const UNITS_PER_USDC = 10_000_000n;
/** USD cap of the agent's rule, 7 decimals. The oracle prices it, so 5 USDC can be a little over 5 USD. */
const CAP_USD = 5n * 10_000_000n;

const STATE_KEY = "kyp.owner.testnet.state";
const FEE_KEY = "kyp.owner.testnet.feeKey";

type ErrorCode =
  | "NO_PASSKEY_SUPPORT"
  | "NO_ACCOUNT"
  | "ACCOUNT_EXISTS"
  | "ALREADY_DELEGATED"
  | "NOT_DELEGATED"
  | "FEE_ACCOUNT_UNFUNDED"
  | "RPC_SIMULATION_FAILED"
  | "OWNER_ACTION_FAILED";

/** The page's words, in the reader's language. Filled by the site generator. */
interface Text {
  none: string;
  ruleNone: string;
  ruleOn: string;
  waiting: string;
  done: string;
  resetDone: string;
  unexpected: string;
  labels: Record<string, string>;
  errors: Record<ErrorCode, { message: string; hint: string }>;
}

/** A refusal the reader can act on. */
class OwnerError extends Error {
  readonly code: ErrorCode;
  readonly hint: string;
  constructor(code: ErrorCode, text: Text, detail?: string) {
    const known = text.errors[code];
    super(detail ? `${known.message} (${detail.slice(0, 300)})` : known.message);
    this.code = code;
    this.hint = known.hint;
  }
}

/** Public values only: the passkey itself never leaves the authenticator. */
interface OwnerState {
  contractId?: string;
  credentialId?: string;
  ruleId?: number;
}

const text = JSON.parse(document.getElementById("kyp-owner")!.textContent ?? "{}") as Text;
const el = (id: string): HTMLElement => document.getElementById(id)!;

const state: OwnerState = JSON.parse(localStorage.getItem(STATE_KEY) ?? "{}") as OwnerState;
const save = (): void => localStorage.setItem(STATE_KEY, JSON.stringify(state));

/** A throwaway testnet key that only pays fees. Friendbot gives it play money. */
function feeKeypair(): Keypair {
  const saved = localStorage.getItem(FEE_KEY);
  if (saved) return Keypair.fromSecret(saved);
  const made = Keypair.random();
  localStorage.setItem(FEE_KEY, made.secret());
  return made;
}
const fees = feeKeypair();

const server = new rpc.Server(RPC_URL);
const kit = new SmartAccountKit({
  rpcUrl: RPC_URL,
  networkPassphrase: PASSPHRASE,
  accountWasmHash: ACCOUNT_WASM_HASH,
  webauthnVerifierAddress: WEBAUTHN_VERIFIER,
  ed25519VerifierAddress: ED25519_VERIFIER,
  deployerSecret: fees.secret(),
  // The passkey belongs to the site it was created on, whatever page of it this is.
  rpId: location.hostname,
  rpName: "KYP",
  allowedOrigins: [location.origin],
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
  if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) throw new OwnerError("RPC_SIMULATION_FAILED", text);
  return scValToNative(sim.result.retval) as bigint;
}

/** Makes sure the fee key has testnet lumens before the first transaction. */
async function fundFees(): Promise<void> {
  try {
    await server.getAccount(fees.publicKey());
    return;
  } catch {
    // Not on the network yet: ask friendbot below.
  }
  const res = await fetch(`${FRIENDBOT}?addr=${encodeURIComponent(fees.publicKey())}`);
  if (!res.ok) throw new OwnerError("FEE_ACCOUNT_UNFUNDED", text, `friendbot ${res.status}`);
}

function mustSucceed(result: TransactionResult): string {
  if (result.success) return result.hash;
  throw new OwnerError("OWNER_ACTION_FAILED", text, result.error.message);
}

let connected = false;
/** Proves the passkey controls the account (one prompt) before the first action after a reload. */
async function connect(): Promise<void> {
  if (connected) return;
  if (!state.contractId || !state.credentialId) throw new OwnerError("NO_ACCOUNT", text);
  await kit.connectWallet({ contractId: state.contractId, credentialId: state.credentialId });
  connected = true;
}

type Outcome = Record<string, string | number>;

/** One prompt: creates the passkey and deploys the account with it as the only owner. */
async function create(): Promise<Outcome> {
  if (state.contractId) throw new OwnerError("ACCOUNT_EXISTS", text);
  await fundFees();
  const made = await kit.createWallet("KYP", "KYP owner (testnet)", { autoSubmit: true, forceMethod: "rpc" });
  if (!made.submitResult) throw new OwnerError("OWNER_ACTION_FAILED", text);
  const deployTx = mustSucceed(made.submitResult);
  state.contractId = made.contractId;
  state.credentialId = made.credentialId;
  save();
  connected = true;
  return { account: made.contractId, tx: deployTx };
}

/** One prompt: gives the agent a rule limited to USDC transfers the evaluator co-signs, under the USD cap. */
async function delegate(): Promise<Outcome> {
  await connect();
  if (state.ruleId !== undefined) throw new OwnerError("ALREADY_DELEGATED", text);
  await fundFees();
  const evaluatorSigner = createEd25519Signer(ED25519_VERIFIER, Keypair.fromPublicKey(EVALUATOR).rawPublicKey());
  const params = xdr.ScVal.scvMap([
    entry("asset_decimals", xdr.ScVal.scvU32(7)),
    entry("cap_usd", nativeToScVal(CAP_USD, { type: "i128" })),
    entry("evaluator", signerToScVal(evaluatorSigner)),
    entry("max_price_age", nativeToScVal(3600n, { type: "u64" })),
    entry("oracle", addr(REFLECTOR)),
    entry("oracle_asset", xdr.ScVal.scvVec([sym("Other"), sym("USDC")])),
  ]);
  const before = new Set((await kit.rules.list()).map((rule) => rule.id));
  const tx = await kit.rules.add(
    createCallContractContext(USDC_SAC),
    RULE_NAME,
    [createEd25519Signer(ED25519_VERIFIER, Keypair.fromPublicKey(AGENT).rawPublicKey()), evaluatorSigner],
    new Map<string, unknown>([[POLICY, params]]),
  );
  const hash = mustSucceed(await kit.signAndSubmitAdmin(tx, { forceMethod: "rpc" }));
  // Read the id back from the account instead of guessing it.
  const added = (await kit.rules.list()).find((rule) => !before.has(rule.id) && rule.name === RULE_NAME);
  if (!added) throw new OwnerError("OWNER_ACTION_FAILED", text, "the new rule is not on the account");
  state.ruleId = added.id;
  save();
  return { rule: added.id, tx: hash };
}

/** One prompt: removes the agent's rule. Its key signs nothing on this account afterwards. */
async function revoke(): Promise<Outcome> {
  await connect();
  if (state.ruleId === undefined) throw new OwnerError("NOT_DELEGATED", text);
  await fundFees();
  const tx = await kit.rules.remove(state.ruleId);
  const hash = mustSucceed(await kit.signAndSubmitAdmin(tx, { forceMethod: "rpc" }));
  const removed = state.ruleId;
  delete state.ruleId;
  save();
  return { removedRule: removed, tx: hash };
}

const buttons = {
  create: el("b-create") as HTMLButtonElement,
  delegate: el("b-delegate") as HTMLButtonElement,
  revoke: el("b-revoke") as HTMLButtonElement,
  reset: el("b-reset") as HTMLButtonElement,
};
const log = el("o-log");

function say(message: string, kind: "info" | "ok" | "error" = "info"): void {
  log.dataset.kind = kind;
  log.replaceChildren(document.createTextNode(message));
}

function link(href: string, label: string): HTMLAnchorElement {
  const a = document.createElement("a");
  a.href = href;
  a.textContent = label;
  a.rel = "noopener";
  a.target = "_blank";
  return a;
}

/** Shows what an action did, with the transaction and the account linked to a public explorer. */
function report(outcome: Outcome): void {
  log.dataset.kind = "ok";
  const lines: Node[] = [document.createTextNode(text.done)];
  for (const [key, value] of Object.entries(outcome)) {
    const line = document.createElement("div");
    line.append(`${text.labels[key] ?? key}: `);
    if (key === "tx") line.append(link(`${EXPLORER}/tx/${value}`, String(value)));
    else if (key === "account") line.append(link(`${EXPLORER}/contract/${value}`, String(value)));
    else line.append(String(value));
    lines.push(line);
  }
  log.replaceChildren(...lines);
}

function paint(): void {
  const account = el("o-account");
  if (state.contractId) account.replaceChildren(link(`${EXPLORER}/contract/${state.contractId}`, state.contractId));
  else account.textContent = text.none;
  el("o-rule").textContent =
    state.ruleId === undefined ? text.ruleNone : text.ruleOn.replace("{id}", String(state.ruleId));
  buttons.create.disabled = Boolean(state.contractId);
  buttons.delegate.disabled = !state.contractId || state.ruleId !== undefined;
  buttons.revoke.disabled = state.ruleId === undefined;
  buttons.reset.hidden = !state.contractId;
  el("s-create").dataset.done = String(Boolean(state.contractId));
  el("s-delegate").dataset.done = String(state.ruleId !== undefined);
}

async function refresh(): Promise<void> {
  paint();
  const usdc = el("o-usdc");
  if (!state.contractId) {
    usdc.textContent = text.none;
    return;
  }
  try {
    usdc.textContent = formatUsdc(await usdcBalance(state.contractId));
  } catch {
    usdc.textContent = "?";
  }
}

let busy = false;
async function act(action: () => Promise<Outcome>): Promise<void> {
  if (busy) return;
  busy = true;
  for (const button of Object.values(buttons)) button.disabled = true;
  say(text.waiting);
  try {
    report(await action());
  } catch (error) {
    if (error instanceof OwnerError) say(`${error.code}: ${error.message}\n${error.hint}`, "error");
    else say(`${text.unexpected}\n${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`, "error");
  }
  busy = false;
  await refresh();
}

/** Forgets the account in this browser only. The account stays on testnet and the passkey stays on the device. */
function reset(): void {
  if (busy) return;
  delete state.contractId;
  delete state.credentialId;
  delete state.ruleId;
  save();
  connected = false;
  say(text.resetDone);
  void refresh();
}

el("o-agent").textContent = AGENT;
el("o-evaluator").textContent = EVALUATOR;
el("o-policy").textContent = POLICY;
buttons.create.addEventListener("click", () => void act(create));
buttons.delegate.addEventListener("click", () => void act(delegate));
buttons.revoke.addEventListener("click", () => void act(revoke));
buttons.reset.addEventListener("click", reset);

void refresh();
if (!("PublicKeyCredential" in window)) {
  const refusal = new OwnerError("NO_PASSKEY_SUPPORT", text);
  say(`${refusal.code}: ${refusal.message}\n${refusal.hint}`, "error");
  for (const button of [buttons.create, buttons.delegate, buttons.revoke]) button.disabled = true;
}
