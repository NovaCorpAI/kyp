/**
 * Testnet probe: can a hosted x402 facilitator settle a payment from an
 * OpenZeppelin smart account whose payment rule carries the KYP policy?
 *
 *   node probe.ts setup              deploy policy and account, create the rule
 *   node probe.ts pay                agent + evaluator sign, facilitator settles
 *   node probe.ts pay --no-evaluator agent signs alone (must be rejected)
 *   node probe.ts pay --amount 900   above the cap (must be rejected)
 *   node probe.ts pay --local        submit ourselves instead of the facilitator
 *
 * Testnet only. Keys are generated locally and kept in .state.json (ignored).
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

const RPC_URL = "https://soroban-testnet.stellar.org";
const PASSPHRASE = Networks.TESTNET;
const NETWORK = "stellar:testnet";
const FACILITATOR_URL = process.env.KYP_FACILITATOR_URL ?? "https://channels.openzeppelin.com/x402/testnet";
// stellar-accounts v0.8.0 artifacts published by stellar/smart-account-kit (demo/.env.example).
const ACCOUNT_WASM_HASH = "c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1";
const ED25519_VERIFIER = "CAAVTMCBXEIBPR64EAASKFXERVPYFZA2JYP5A3BG6PESWEFUJX5IHKN4";
const DIGEST_SCHEME = "preimage-v1";
const NATIVE_SAC = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const REFLECTOR = "CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63";
// Circle's testnet USDC and its Stellar Asset Contract.
const USDC = new Asset("USDC", "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5");
const USDC_SAC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
/** Payment assets: token contract and the symbol Reflector prices it under. */
const ASSETS = {
  xlm: { sac: NATIVE_SAC, oracle: "XLM" },
  usdc: { sac: USDC_SAC, oracle: "USDC" },
} as const;
type AssetKey = keyof typeof ASSETS;
const NULL_ACCOUNT = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const POLICY_WASM = fileURLToPath(
  new URL("../../target/wasm32v1-none/release/kyp_policy.wasm", import.meta.url),
);
const STATE_PATH = fileURLToPath(new URL("./.state.json", import.meta.url));
const CAP_USD = 5n * 10_000_000n; // 5 USD, 7 decimals
const STROOPS = 10_000_000n;

interface State {
  operator?: string;
  agent?: string;
  evaluator?: string;
  payee?: string;
  policy?: string;
  account?: string;
  /** Payment rule id per asset. */
  rules?: Partial<Record<AssetKey, number>>;
  usdcFunded?: boolean;
  /** Older state files: the XLM rule. */
  ruleId?: number;
}

const server = new rpc.Server(RPC_URL);
const state: State = existsSync(STATE_PATH) ? (JSON.parse(readFileSync(STATE_PATH, "utf8")) as State) : {};
if (state.ruleId !== undefined) {
  state.rules = { xlm: state.ruleId, ...state.rules };
  delete state.ruleId;
}
const save = (): void => writeFileSync(STATE_PATH, `${JSON.stringify(state, null, 2)}\n`);
const log = (step: string, detail: unknown = ""): void => console.log(`[probe] ${step}`, detail);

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
    fee: "10000000",
    networkPassphrase: PASSPHRASE,
  })
    .addOperation(op)
    .setTimeout(120)
    .build();
  const prepared = await server.prepareTransaction(tx);
  prepared.sign(source);
  const sent = await server.sendTransaction(prepared);
  if (sent.status === "ERROR") throw new Error(`send failed: ${sent.errorResult?.toXDR("base64")}`);
  return (await wait(sent.hash)).returnValue;
}

/** Signs and submits classic operations (trustlines, exchange). */
async function submitClassic(ops: xdr.Operation[], source: Keypair): Promise<void> {
  const horizon = new Horizon.Server("https://horizon-testnet.stellar.org");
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

async function setup(): Promise<void> {
  const operator = state.operator ? Keypair.fromSecret(state.operator) : Keypair.random();
  const agent = state.agent ? Keypair.fromSecret(state.agent) : Keypair.random();
  const evaluator = state.evaluator ? Keypair.fromSecret(state.evaluator) : Keypair.random();
  const payee = state.payee ? Keypair.fromSecret(state.payee) : Keypair.random();
  Object.assign(state, {
    operator: operator.secret(),
    agent: agent.secret(),
    evaluator: evaluator.secret(),
    payee: payee.secret(),
  });
  save();
  await Promise.all([fund(operator.publicKey()), fund(payee.publicKey())]);
  log("operator", operator.publicKey());
  log("payee", payee.publicKey());

  const price = await simulate(
    Operation.invokeContractFunction({
      contract: REFLECTOR,
      function: "lastprice",
      args: [xdr.ScVal.scvVec([sym("Other"), sym("XLM")])],
    }),
    operator.publicKey(),
  );
  log("reflector XLM price", scValToNative(price.result!.retval));

  if (!state.policy) {
    const wasm = readFileSync(POLICY_WASM);
    await submit(Operation.uploadContractWasm({ wasm }), operator);
    const ret = await submit(
      Operation.createCustomContract({
        address: new Address(operator.publicKey()),
        wasmHash: hash(wasm),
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
    await submit(
      Operation.invokeContractFunction({
        contract: NATIVE_SAC,
        function: "transfer",
        args: [addr(operator.publicKey()), addr(state.account), nativeToScVal(200n * STROOPS, { type: "i128" })],
      }),
      operator,
    );
  }
  log("smart account", state.account);

  if (!state.usdcFunded) {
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
    await submitClassic([Operation.changeTrust({ asset: USDC })], payee);
    await submit(
      Operation.invokeContractFunction({
        contract: USDC_SAC,
        function: "transfer",
        args: [addr(operator.publicKey()), addr(state.account!), nativeToScVal(15n * STROOPS, { type: "i128" })],
      }),
      operator,
    );
    state.usdcFunded = true;
    save();
  }
  log("smart account funded with 15 USDC");

  for (const key of Object.keys(ASSETS) as AssetKey[]) {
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
): Promise<{ verdict: Verdict; signer: Ed25519Signer }> {
  const evaluator = Keypair.fromSecret(state.evaluator!);
  const fn = xdr.SorobanAuthorizationEntry.fromXDR(entryB64, "base64").rootInvocation.function;
  if (fn.type !== "sorobanAuthorizedFunctionTypeContractFn") throw new Error("not a contract call");
  const [from, to, amount] = fn.contractFn.args.map((a) => scValToNative(a) as string | bigint);
  const matches = from === payment.payer && to === payment.payee && String(amount) === payment.amount;
  const { authDigest } = computeEntryAuthDigest(PASSPHRASE, entryB64, expiration, [ruleId], DIGEST_SCHEME);
  const now = Date.now();
  const verdict = await signVerdict(
    {
      v: "kyp-verdict-0",
      id: newVerdictId(),
      issuedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 5 * 60_000).toISOString(),
      decision: matches ? "allow" : "block",
      level: 0,
      checks: [
        { type: "policy.limits", result: "pass" },
        matches
          ? { type: "offer.match", result: "pass" }
          : { type: "offer.match", result: "fail", code: "TRANSFER_DIFFERS_FROM_OFFER" },
      ],
      evaluator: { id: "https://evaluator.example", alg: "ed25519", key: Buffer.from(evaluator.rawPublicKey()).toString("base64") },
      payer: `${NETWORK}:${payment.payer}`,
      payee: { account: `${NETWORK}:${payment.payee}` },
      amount: { value: payment.amount, asset: `${NETWORK}/sep41:${payment.sac}`, decimals: 7 },
      rail: { protocol: "x402", network: NETWORK },
      policyHash: await sha256Hex("probe policy: cap 5 USD per payment"),
      offerHash: await sha256Hex(offer),
      binding: { type: "stellar-auth", payloadHash: authDigest.toString("hex") },
    },
    evaluator.rawSecretKey(),
  );
  if (!matches) throw new Error("evaluator blocked: the transfer differs from the offer");
  return { verdict, signer: Ed25519Signer.fromSecret(evaluator.secret(), ED25519_VERIFIER) };
}

async function pay(flags: Set<string>, units: bigint, key: AssetKey): Promise<void> {
  const { account } = state;
  const ruleId = state.rules?.[key];
  const { sac } = ASSETS[key];
  if (!account || ruleId === undefined) throw new Error("run setup first");
  const payee = Keypair.fromSecret(state.payee!).publicKey();
  const amount = String(units * STROOPS); // XLM and USDC both have 7 decimals on Stellar
  const requirements = {
    scheme: "exact",
    network: NETWORK,
    asset: sac,
    amount,
    payTo: payee,
    maxTimeoutSeconds: 300,
    extra: { areFeesSponsored: true },
  };
  const offer = JSON.stringify({ x402Version: 2, accepts: [requirements] });

  const transfer = (auth?: xdr.SorobanAuthorizationEntry[]): xdr.Operation =>
    Operation.invokeContractFunction({
      contract: sac,
      function: "transfer",
      args: [addr(account), addr(payee), nativeToScVal(BigInt(amount), { type: "i128" })],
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
    const review = await evaluate(signedB64, expiration, ruleId, offer, { payer: account, payee, amount, sac });
    verdict = review.verdict;
    signedB64 = await signAuthEntryWithSigners(signedB64, [review.signer], options);
    const check = await verifyVerdict(verdict, {
      trustedKeys: [verdict.body.evaluator.key],
      payment: {
        payer: `${NETWORK}:${account}`,
        payee: `${NETWORK}:${payee}`,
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
    log("SETTLED locally (operator paid the fee)");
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
    const other = await evaluate(signedB64, expiration + 1, ruleId, offer, { payer: account, payee, amount, sac });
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
    if (settled.success && flags.has("--own")) {
      log("same payload again, verify", await facilitator.verify(payload as never, requirements as never));
    }
  } catch (error) {
    log("facilitator settle threw", (error as Error).message.split("\n")[0]);
  }
}

const [command, ...rest] = process.argv.slice(2);
const flags = new Set(rest.filter((a) => a.startsWith("--")));
const amountIndex = rest.indexOf("--amount");
const units = amountIndex >= 0 ? BigInt(rest[amountIndex + 1] ?? "1") : 1n;
const assetIndex = rest.indexOf("--asset");
const assetKey = (assetIndex >= 0 ? rest[assetIndex + 1] : "xlm") as AssetKey;
if (!(assetKey in ASSETS)) throw new Error("--asset must be xlm or usdc");
if (command === "setup") await setup();
else if (command === "pay") await pay(flags, units, assetKey);
else console.log("usage: node probe.ts setup | pay [--asset xlm|usdc] [--amount N] [--no-evaluator] [--local] [--force] [--own [--strip-verdict|--foreign-verdict|--untrusted]]");
