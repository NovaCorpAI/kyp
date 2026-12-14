/**
 * The owner's console, in the browser: a smart account whose owner key is a passkey.
 *
 * The owner creates the account with a fingerprint or PIN (no seed phrase),
 * gives the agent one narrow rule (USDC transfers that carry the KYP
 * evaluator's signature, capped in USD), and can take that rule away again.
 *
 * The owner's three actions run in this page against Stellar testnet, with no
 * server: the passkey stays in the authenticator, and the only key this page
 * keeps is a throwaway testnet key that pays network fees with play money.
 * That key cannot change the account: every change needs the passkey.
 *
 * The agent is somebody else: the page asks the hosted demo agent (/api/agent)
 * to go shopping, and shows what the evaluator and the network answered.
 *
 * A payment above the review threshold waits in a Trustless Work escrow. The
 * owner approves or rejects it here, and in this demo the throwaway key signs
 * that decision: it deployed the account, which is how the evaluator knows it
 * speaks for the owner. A wallet would ask for the passkey instead.
 */
import "./buffer-shim.ts";
import {
  Account,
  Address,
  hash,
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
  IndexedDBStorage,
  signerToScVal,
  SmartAccountKit,
  type StoredCredential,
  type TransactionResult,
} from "smart-account-kit";

const PASSPHRASE = Networks.TESTNET;
const RPC_URL = "https://soroban-testnet.stellar.org";
const HORIZON_URL = "https://horizon-testnet.stellar.org";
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
  review: Record<"pending" | "approving" | "rejecting" | "released" | "refunded" | "failed" | "seeEscrow", string>;
  none: string;
  ruleNone: string;
  ruleOn: string;
  waiting: string;
  created: string;
  delegated: string;
  revoked: string;
  seeTx: string;
  seeAccount: string;
  resetDone: string;
  unexpected: string;
  shopping: string;
  shop: Record<"paid" | "held" | "notOwner" | "funded" | "blocked" | "rejected" | "noPermission" | "notReady" | "failed" | "verdict" | "network" | "store", string>;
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
  /** The agent's last rule, kept after a revocation so the page can show the agent being refused. */
  lastRuleId?: number;
  createTx?: string;
  ruleTx?: string;
  /** A payment waiting in escrow for this owner's decision, with the evaluator's hold verdict. */
  hold?: { escrow: string; amount: string; verdict: { hash: string } };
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
// Kept in the browser across reloads: the kit proves the account's origin from this record.
const records = new IndexedDBStorage();
const kit = new SmartAccountKit({
  rpcUrl: RPC_URL,
  networkPassphrase: PASSPHRASE,
  accountWasmHash: ACCOUNT_WASM_HASH,
  webauthnVerifierAddress: WEBAUTHN_VERIFIER,
  ed25519VerifierAddress: ED25519_VERIFIER,
  deployerSecret: fees.secret(),
  storage: records,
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

/** The passkey's credential id as bytes. The account's address is salted with their hash. */
function credentialBytes(credentialId: string): Uint8Array {
  const b64 = credentialId.replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

function mustSucceed(result: TransactionResult): string {
  if (result.success) return result.hash;
  throw new OwnerError("OWNER_ACTION_FAILED", text, result.error.message);
}

/**
 * Finds the transaction that created the account among the ones the fee key paid for.
 * Needed when the browser lost the kit's record of the account (created before the record was kept).
 */
async function findCreation(contractId: string, credentialId: string): Promise<{ hash: string; ledger: number }> {
  const salt = xdr.encodeBytes(hash(credentialBytes(credentialId)), "hex");
  const res = await fetch(`${HORIZON_URL}/accounts/${fees.publicKey()}/transactions?order=desc&limit=100`);
  if (!res.ok) throw new OwnerError("OWNER_ACTION_FAILED", text, `horizon ${res.status}`);
  const page = (await res.json()) as {
    _embedded: { records: { hash: string; ledger: number; successful: boolean; envelope_xdr: string }[] };
  };
  for (const record of page._embedded.records) {
    if (!record.successful) continue;
    const tx = TransactionBuilder.fromXDR(record.envelope_xdr, PASSPHRASE);
    const op = "operations" in tx ? tx.operations[0] : undefined;
    if (op?.type !== "invokeHostFunction") continue;
    if (op.func.type !== "hostFunctionTypeCreateContractV2") continue;
    const preimage = op.func.createContractV2.contractIdPreimage;
    if (preimage.type !== "contractIdPreimageFromAddress") continue;
    if (xdr.encodeBytes(preimage.fromAddress.salt.toBytes(), "hex") === salt) return { hash: record.hash, ledger: record.ledger };
  }
  throw new OwnerError("OWNER_ACTION_FAILED", text, `no creation transaction found for ${contractId}`);
}

/** Rebuilds the kit's record of the account from the ledger when this browser does not hold it. */
async function restoreRecord(contractId: string, credentialId: string): Promise<void> {
  const known = await records.get(credentialId);
  if (known?.creationTransactionHash && known.creationLedger) return;
  const creation = await findCreation(contractId, credentialId);
  state.createTx = creation.hash;
  save();
  // No public key here on purpose: the kit reads it from the creation transaction and checks it itself.
  await records.save({
    credentialId,
    contractId,
    createdAt: Date.now(),
    isPrimary: true,
    deploymentStatus: "deployed",
    birthWasmHash: ACCOUNT_WASM_HASH,
    creationTransactionHash: creation.hash,
    creationLedger: creation.ledger,
  } as StoredCredential);
}

let connected = false;
/** The last revocation of this visit, so the page can confirm it. */
let revokedTx: string | undefined;
/** Proves the passkey controls the account (one prompt) before the first action after a reload. */
async function connect(): Promise<void> {
  if (connected) return;
  if (!state.contractId || !state.credentialId) throw new OwnerError("NO_ACCOUNT", text);
  await restoreRecord(state.contractId, state.credentialId);
  await kit.connectWallet({ contractId: state.contractId, credentialId: state.credentialId });
  connected = true;
}

/** One prompt: creates the passkey and deploys the account with it as the only owner. */
async function create(): Promise<void> {
  if (state.contractId) throw new OwnerError("ACCOUNT_EXISTS", text);
  await fundFees();
  const made = await kit.createWallet("KYP", "KYP owner (testnet)", { autoSubmit: true, forceMethod: "rpc" });
  if (!made.submitResult) throw new OwnerError("OWNER_ACTION_FAILED", text);
  const deployTx = mustSucceed(made.submitResult);
  state.contractId = made.contractId;
  state.credentialId = made.credentialId;
  state.createTx = deployTx;
  save();
  connected = true;
}

/** One prompt: gives the agent a rule limited to USDC transfers the evaluator co-signs, under the USD cap. */
async function delegate(): Promise<void> {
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
  state.lastRuleId = added.id;
  state.ruleTx = hash;
  save();
  revokedTx = undefined;
}

/** One prompt: removes the agent's rule. Its key signs nothing on this account afterwards. */
async function revoke(): Promise<void> {
  await connect();
  if (state.ruleId === undefined) throw new OwnerError("NOT_DELEGATED", text);
  await fundFees();
  const tx = await kit.rules.remove(state.ruleId);
  const hash = mustSucceed(await kit.signAndSubmitAdmin(tx, { forceMethod: "rpc" }));
  delete state.ruleId;
  delete state.ruleTx;
  save();
  revokedTx = hash;
}

type Step = "create" | "delegate" | "shop" | "review" | "revoke";
type Kind = "ok" | "wait" | "error" | "stop" | "info";
type Action = "coffee" | "grinder" | "machine" | "alone";

const buttons = {
  create: el("b-create") as HTMLButtonElement,
  delegate: el("b-delegate") as HTMLButtonElement,
  revoke: el("b-revoke") as HTMLButtonElement,
  reset: el("b-reset") as HTMLButtonElement,
  coffee: el("b-coffee") as HTMLButtonElement,
  grinder: el("b-grinder") as HTMLButtonElement,
  machine: el("b-machine") as HTMLButtonElement,
  alone: el("b-alone") as HTMLButtonElement,
  approve: el("b-approve") as HTMLButtonElement,
  reject: el("b-reject") as HTMLButtonElement,
};
const supported = "PublicKeyCredential" in window;

function link(href: string, label: string): HTMLAnchorElement {
  const a = document.createElement("a");
  a.href = href;
  a.textContent = label;
  a.rel = "noopener";
  a.target = "_blank";
  return a;
}

/** The short line under a step (or under the card, for "page"): what just happened, or what went wrong. */
function note(where: Step | "page", kind: Kind, ...parts: (Node | string)[]): void {
  const line = el(where === "page" ? "o-log" : `n-${where}`);
  line.dataset.kind = kind;
  line.replaceChildren(...parts);
  line.hidden = parts.length === 0;
}

const small = (value: string): HTMLElement => {
  const node = document.createElement("small");
  node.textContent = value;
  return node;
};

/** A refusal, in the reader's words first and the machine-readable code after. */
function refusal(error: unknown, step?: Step): (Node | string)[] {
  if (error instanceof OwnerError) return [`${error.message} ${error.hint}`, small(error.code)];
  return [step === "review" ? text.review.failed : text.unexpected, small(error instanceof Error ? `${error.name}: ${error.message}` : String(error))];
}

/** What the agent's last shopping trip of this visit came to. */
let trip: { kind: Kind; parts: (Node | string)[] } | undefined;

/** Asks the hosted demo agent to buy (or to try paying without KYP) and words the answer. */
async function shop(action: Action): Promise<void> {
  trip = undefined;
  if (!state.contractId) throw new OwnerError("NO_ACCOUNT", text);
  const res = await fetch("/api/agent", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      account: state.contractId,
      ruleId: state.ruleId ?? state.lastRuleId ?? 0,
      action,
      // Who reviews a held payment: the key that deployed this account, and the salt that proves it.
      reviewer: fees.publicKey(),
      ...(state.credentialId && { salt: xdr.encodeBytes(hash(credentialBytes(state.credentialId)), "hex") }),
    }),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  const said = (key: string): string => (typeof body[key] === "string" ? (body[key] as string) : "");
  const amount = /^\d+$/.test(said("amount")) ? formatUsdc(BigInt(said("amount"))) : "?";
  const verdict = (body.verdict as { hash?: string } | undefined)?.hash;
  const lent = /^[1-9]\d*$/.test(said("funded")) ? [small(text.shop.funded.replace("{n}", formatUsdc(BigInt(said("funded")))))] : [];
  const proof = verdict ? [small(`${text.shop.verdict} ${verdict}`)] : [];
  if (said("code") === "DEMO_NOT_CONFIGURED") {
    trip = { kind: "info", parts: [text.shop.notReady] };
  } else if (!res.ok) {
    trip = { kind: "error", parts: [text.shop.failed, small(`${said("code")}: ${said("message")}`)] };
  } else if (body.outcome === "paid") {
    trip = { kind: "ok", parts: [`${text.shop.paid.replace("{n}", amount)} `, link(`${EXPLORER}/tx/${said("txHash")}`, text.seeTx), ...lent, ...proof] };
  } else if (body.outcome === "held" && typeof (body.holdVerdict as { hash?: unknown } | undefined)?.hash === "string") {
    state.hold = { escrow: said("escrow"), amount: said("amount"), verdict: body.holdVerdict as { hash: string } };
    save();
    trip = { kind: "info", parts: [`${text.shop.held.replace("{n}", amount)} `, link(`${EXPLORER}/tx/${said("txHash")}`, text.seeTx), ...lent, ...proof] };
  } else if (said("code") === "REVIEWER_NOT_OWNER") {
    trip = { kind: "stop", parts: [text.shop.notOwner] };
  } else if (body.outcome === "blocked") {
    trip = { kind: "stop", parts: [text.shop.blocked.replace("{n}", amount), ...proof] };
  } else if (body.outcome === "rejected") {
    trip = { kind: "stop", parts: [text.shop.rejected, small(`${text.shop.network} ${said("network")}, ${text.shop.store} ${said("store")}`), ...lent] };
  } else if (said("code") === "ACCOUNT_REFUSED") {
    trip = { kind: "stop", parts: [text.shop.noPermission, ...lent] };
  } else {
    trip = { kind: "error", parts: [text.shop.failed, small(said("code"))] };
  }
}

/** Calls one of the demo's functions and returns its JSON, throwing what it refused with. */
async function demo(name: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await fetch(`/api/${name}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const answer = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(`${String(answer.code ?? res.status)}: ${String(answer.message ?? "")}`);
  return answer;
}

/** What the escrow says about itself, read from the network. */
async function escrowState(escrow: string): Promise<{ reported: boolean; approved: boolean; released: boolean; disputed: boolean }> {
  const tx = new TransactionBuilder(new Account(NULL_ACCOUNT, "0"), { fee: "100", networkPassphrase: PASSPHRASE })
    .addOperation(Operation.invokeContractFunction({ contract: escrow, function: "get_escrow", args: [] }))
    .setTimeout(300)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) throw new OwnerError("RPC_SIMULATION_FAILED", text);
  const read = scValToNative(sim.result.retval) as {
    flags?: { released?: boolean; disputed?: boolean };
    milestones?: { status?: string; approved?: boolean }[];
  };
  const milestone = read.milestones?.[0];
  return {
    reported: milestone?.status === "approved",
    approved: milestone?.approved === true,
    released: read.flags?.released === true,
    disputed: read.flags?.disputed === true,
  };
}

/**
 * One step of the owner's decision: the escrow service builds the transaction,
 * this page checks it is a single call to that escrow from the owner's key,
 * signs it and hands it back.
 */
async function escrowStep(step: "report" | "approve" | "release" | "dispute", escrow: string, evidence?: string): Promise<void> {
  const built = await demo("escrow", { op: "build", step, escrow, signer: fees.publicKey(), ...(evidence && { evidence }) });
  const tx = TransactionBuilder.fromXDR(String(built.unsignedXdr), PASSPHRASE);
  const op = "operations" in tx && !("innerTransaction" in tx) ? tx.operations[0] : undefined;
  const target =
    op?.type === "invokeHostFunction" && op.func.type === "hostFunctionTypeInvokeContract"
      ? Address.fromScAddress(op.func.invokeContract.contractAddress).toString()
      : "";
  if ("innerTransaction" in tx || tx.operations.length !== 1 || tx.source !== fees.publicKey() || target !== escrow) {
    throw new OwnerError("OWNER_ACTION_FAILED", text, "the escrow service returned an unexpected transaction");
  }
  tx.sign(fees);
  await demo("escrow", { op: "send", signedXdr: tx.toXDR() });
}

/** The owner approves: the escrow pays the store, and the evaluator records it with a verdict. */
async function approve(): Promise<void> {
  const held = state.hold;
  if (!held) return;
  await fundFees();
  const now = await escrowState(held.escrow);
  if (!now.released) {
    if (!now.reported && !now.approved) await escrowStep("report", held.escrow, `kyp-verdict:${held.verdict.hash}`);
    if (!now.approved) await escrowStep("approve", held.escrow);
    await escrowStep("release", held.escrow);
  }
  const closed = await demo("evaluator", { op: "close", verdict: held.verdict });
  const amount = formatUsdc(BigInt(held.amount));
  trip = {
    kind: "ok",
    parts: [
      `${text.review.released.replace("{n}", amount)} `,
      link(`${EXPLORER}/contract/${held.escrow}`, text.review.seeEscrow),
      small(`${text.shop.verdict} ${String((closed.verdict as { hash?: string } | undefined)?.hash ?? "")}`),
    ],
  };
  delete state.hold;
  save();
}

/** The owner rejects: a dispute opens, and the evaluator sends the money back to the account. */
async function reject(): Promise<void> {
  const held = state.hold;
  if (!held) return;
  await fundFees();
  if (!(await escrowState(held.escrow)).disputed) await escrowStep("dispute", held.escrow);
  const back = await demo("evaluator", { op: "refund", verdict: held.verdict });
  const amount = formatUsdc(BigInt(held.amount));
  trip = {
    kind: "stop",
    parts: [
      `${text.review.refunded.replace("{n}", amount)} `,
      link(`${EXPLORER}/contract/${held.escrow}`, text.review.seeEscrow),
      small(`${text.shop.verdict} ${String((back.verdict as { hash?: string } | undefined)?.hash ?? "")}`),
    ],
  };
  delete state.hold;
  save();
}

/** A failed action stays visible under its step until the next attempt. */
let failure: { step: Step; parts: (Node | string)[] } | undefined;

const short = (address: string): string => `${address.slice(0, 4)}…${address.slice(-4)}`;
const seen = (tx: string | undefined, account: string): HTMLAnchorElement =>
  tx ? link(`${EXPLORER}/tx/${tx}`, text.seeTx) : link(`${EXPLORER}/contract/${account}`, text.seeAccount);

function paint(): void {
  const has = Boolean(state.contractId);
  const ruled = state.ruleId !== undefined;
  const account = el("o-account");
  if (state.contractId) {
    const a = link(`${EXPLORER}/contract/${state.contractId}`, short(state.contractId));
    a.title = state.contractId;
    account.replaceChildren(a);
  } else account.textContent = text.none;
  el("o-rule").textContent = ruled ? text.ruleOn : text.ruleNone;
  el("o-rule").dataset.on = String(ruled);

  el("s-create").dataset.state = has ? "done" : "now";
  el("s-delegate").dataset.state = ruled ? "done" : has ? "now" : "later";
  const shoppable = has && (ruled || state.lastRuleId !== undefined);
  el("s-shop").dataset.state = shoppable ? "now" : "later";
  el("s-revoke").dataset.state = ruled ? "now" : "later";
  for (const button of [buttons.coffee, buttons.machine, buttons.alone]) button.disabled = !shoppable;
  // One payment waits for the owner at a time.
  buttons.grinder.disabled = !shoppable || Boolean(state.hold);
  const review = el("o-review");
  review.hidden = !state.hold || !has;
  buttons.approve.disabled = buttons.reject.disabled = !state.hold;
  if (state.hold) {
    el("o-review-what").replaceChildren(
      `${text.review.pending.replace("{n}", formatUsdc(BigInt(state.hold.amount)))} `,
      link(`${EXPLORER}/contract/${state.hold.escrow}`, text.review.seeEscrow),
    );
  }
  note("review", "info");
  buttons.create.disabled = has || !supported;
  buttons.delegate.disabled = !has || ruled || !supported;
  buttons.revoke.disabled = !ruled || !supported;
  buttons.reset.hidden = !has;

  if (state.contractId) note("create", "ok", `${text.created} `, seen(state.createTx, state.contractId));
  else note("create", "info");
  if (ruled && state.contractId) note("delegate", "ok", `${text.delegated} `, seen(state.ruleTx, state.contractId));
  else note("delegate", "info");
  if (!ruled && revokedTx && state.contractId) note("revoke", "ok", `${text.revoked} `, seen(revokedTx, state.contractId));
  else note("revoke", "info");
  if (trip && shoppable) note("shop", trip.kind, ...trip.parts);
  else note("shop", "info");
  if (failure) note(failure.step, "error", ...failure.parts);
}

async function refresh(): Promise<void> {
  paint();
  const usdc = el("o-usdc");
  if (!state.contractId) {
    usdc.textContent = text.none;
    return;
  }
  try {
    usdc.textContent = `${formatUsdc(await usdcBalance(state.contractId))} USDC`;
  } catch {
    usdc.textContent = "?";
  }
}

let busy = false;
async function act(step: Step, action: () => Promise<void>, waiting = text.waiting): Promise<void> {
  if (busy) return;
  busy = true;
  failure = undefined;
  note("page", "info");
  for (const button of Object.values(buttons)) button.disabled = true;
  note(step, "wait", waiting);
  try {
    await action();
  } catch (error) {
    failure = { step, parts: refusal(error, step) };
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
  delete state.lastRuleId;
  delete state.createTx;
  delete state.ruleTx;
  delete state.hold;
  save();
  connected = false;
  revokedTx = undefined;
  failure = undefined;
  trip = undefined;
  void refresh();
  note("page", "info", text.resetDone);
}

el("o-agent").textContent = AGENT;
el("o-evaluator").textContent = EVALUATOR;
el("o-policy").textContent = POLICY;
buttons.create.addEventListener("click", () => void act("create", create));
buttons.delegate.addEventListener("click", () => void act("delegate", delegate));
buttons.revoke.addEventListener("click", () => void act("revoke", revoke));
buttons.reset.addEventListener("click", reset);
for (const action of ["coffee", "grinder", "machine", "alone"] as const) {
  buttons[action].addEventListener("click", () => void act("shop", () => shop(action), text.shopping));
}
buttons.approve.addEventListener("click", () => void act("review", approve, text.review.approving));
buttons.reject.addEventListener("click", () => void act("review", reject, text.review.rejecting));

if (!supported) failure = { step: "create", parts: refusal(new OwnerError("NO_PASSKEY_SUPPORT", text)) };
void refresh();
