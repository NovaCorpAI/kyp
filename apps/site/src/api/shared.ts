/**
 * Shared by the three functions of the hosted demo (agent, evaluator, store):
 * testnet constants, read only chain helpers and the HTTP wrapper.
 *
 * Testnet only, play money only. Each function reads one secret of its own
 * from the environment and nothing else: the agent cannot sign as the
 * evaluator, and neither can move the store's funds.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { Account, Address, Keypair, Networks, Operation, rpc, scValToNative, TransactionBuilder, xdr } from "@stellar/stellar-sdk";

export const NETWORK = "stellar:testnet";
export const PASSPHRASE = Networks.TESTNET;
export const RPC_URL = "https://soroban-testnet.stellar.org";
export const ED25519_VERIFIER = "CAAVTMCBXEIBPR64EAASKFXERVPYFZA2JYP5A3BG6PESWEFUJX5IHKN4";
export const USDC_SAC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
export const USDC_ASSET = `${NETWORK}/sep41:${USDC_SAC}`;
export const DIGEST_SCHEME = "preimage-v1";
export const NULL_ACCOUNT = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
/** Smallest units per USDC: Stellar Asset Contracts use 7 decimals. */
export const UNITS_PER_USDC = 10_000_000n;

/** Public keys of KYP Labs' testnet demo. The matching secrets live in the host's environment. */
export const AGENT = "GCYG65J7TST53JQQQH6RYG4NKFYALLS3CR5DKMO2MQVECXDT4YMCA7IJ";
export const EVALUATOR = "GCKO4TBIIYGMITCGR3NP35GOH4ZNCI7XRICLHRCS7OZ42HQTRFVXBPBI";
export const STORE = "GDQ6OAYCKEAFLFKGWI45PC4Q6HPNFCZBZLIZYTELC3BHQ3WSB6RQEMJT";
/** The evaluator's key as verdicts carry it. */
export const EVALUATOR_KEY = Buffer.from(Keypair.fromPublicKey(EVALUATOR).rawPublicKey()).toString("base64");

/** What the demo store sells, in USDC units. */
export const CATALOG: Record<string, bigint> = { coffee: 1n * UNITS_PER_USDC, machine: 8n * UNITS_PER_USDC };

/** A refusal the caller can reason about. */
export class Refusal extends Error {
  readonly code: string;
  readonly hint: string;
  readonly status: number;
  /** Seconds the caller should wait, sent as `Retry-After`. */
  readonly retryAfter?: number;
  constructor(code: string, message: string, hint: string, status = 400, retryAfter?: number) {
    super(message);
    this.code = code;
    this.hint = hint;
    this.status = status;
    if (retryAfter !== undefined) this.retryAfter = retryAfter;
  }
}

/**
 * Counts events per key in a fixed window, in this instance's memory. The host
 * may run several instances, so this slows abuse down and is no hard quota.
 */
export function windowLimit(max: number, windowMs: number): (key: string) => void {
  const seen = new Map<string, { start: number; count: number }>();
  return (key: string): void => {
    const now = Date.now();
    if (seen.size > 5000) for (const [k, v] of seen) if (now - v.start >= windowMs) seen.delete(k);
    const slot = seen.get(key);
    if (!slot || now - slot.start >= windowMs) {
      seen.set(key, { start: now, count: 1 });
      return;
    }
    if (slot.count >= max) {
      const wait = Math.max(1, Math.ceil((slot.start + windowMs - now) / 1000));
      throw new Refusal("RATE_LIMITED", "too many requests", `wait ${wait} seconds and try again`, 429, wait);
    }
    slot.count += 1;
  };
}

/** Loads this function's own key and checks it is the one the demo publishes. */
export function ownKey(variable: string, expected: string): Keypair {
  const secret = process.env[variable];
  if (!secret) throw new Refusal("DEMO_NOT_CONFIGURED", `${variable} is not set`, "the host has not loaded the demo's testnet keys yet", 503);
  let pair: Keypair;
  try {
    pair = Keypair.fromSecret(secret);
  } catch {
    throw new Refusal("DEMO_NOT_CONFIGURED", `${variable} is not a Stellar secret key`, "load the testnet key again", 503);
  }
  if (pair.publicKey() !== expected) {
    throw new Refusal("DEMO_NOT_CONFIGURED", `${variable} is not the key this demo publishes`, "load the key whose public half is in shared.ts", 503);
  }
  return pair;
}

export const server = new rpc.Server(RPC_URL);
export const addr = (a: string): xdr.ScVal => new Address(a).toScVal();

/** The contract's own error codes in a failed simulation, such as `Error(Contract, #3)`. */
export const contractErrors = (message: string): string =>
  [...new Set(message.match(/Error\((?:Contract|Auth), #?\w+\)/g) ?? [])].join(" ") || "rejected";

/** Simulates one contract call. Throws with the RPC's own error when the network refuses it. */
export async function simulate(op: xdr.Operation): Promise<rpc.Api.SimulateTransactionSuccessResponse> {
  const tx = new TransactionBuilder(new Account(NULL_ACCOUNT, "0"), { fee: "100", networkPassphrase: PASSPHRASE })
    .addOperation(op)
    .setTimeout(300)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (!rpc.Api.isSimulationSuccess(sim)) throw new Error(rpc.Api.isSimulationError(sim) ? sim.error : "simulation needs a restore");
  return sim;
}

export async function usdcBalance(address: string): Promise<bigint> {
  const sim = await simulate(Operation.invokeContractFunction({ contract: USDC_SAC, function: "balance", args: [addr(address)] }));
  return scValToNative(sim.result!.retval) as bigint;
}

export type Body = Record<string, unknown>;
type Request = IncomingMessage & { body?: unknown };

async function readBody(req: Request): Promise<Body> {
  let parsed: unknown = req.body;
  if (parsed === undefined) {
    let raw = "";
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 100_000) throw new Refusal("BODY_TOO_LARGE", "request body too large", "send less", 413);
    }
    parsed = raw;
  }
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed || "{}") as unknown;
    } catch {
      parsed = undefined;
    }
  }
  if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) return parsed as Body;
  throw new Refusal("BODY_INVALID", "the body must be a JSON object", "send JSON");
}

/** Where the sibling functions live: this host when run locally, the public site otherwise. */
function siblings(req: Request): string {
  const host = req.headers.host ?? "";
  if (/^(localhost|127\.0\.0\.1):\d+$/.test(host)) return `http://${host}`;
  return process.env.KYP_DEMO_ORIGIN ?? "https://kyp.agentposhq.com";
}

/** The caller's address as the host reports it. Sibling functions all arrive from the host's own address. */
function caller(req: Request): string {
  const forwarded = req.headers["x-forwarded-for"];
  const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(",")[0]?.trim();
  return first || req.socket.remoteAddress || "unknown";
}

/**
 * Wraps a route as a POST only JSON endpoint whose refusals are `{ code, message, hint }`.
 * `perMinute` caps the requests one address may make to this function each minute.
 */
export function endpoint(name: string, perMinute: number, route: (body: Body, origin: string) => Promise<Body>) {
  const limit = windowLimit(perMinute, 60_000);
  return async (req: Request, res: ServerResponse): Promise<void> => {
    const send = (status: number, body: unknown, retryAfter?: number): void => {
      res
        .writeHead(status, {
          "content-type": "application/json",
          "cache-control": "no-store",
          ...(retryAfter !== undefined && { "retry-after": String(retryAfter) }),
        })
        .end(JSON.stringify(body));
    };
    try {
      if (req.method !== "POST") throw new Refusal("METHOD_NOT_ALLOWED", "this endpoint takes POST", "send a JSON body with POST", 405);
      limit(caller(req));
      send(200, await route(await readBody(req), siblings(req)));
    } catch (error) {
      if (error instanceof Refusal) {
        return send(error.status, { code: error.code, message: error.message, hint: error.hint }, error.retryAfter);
      }
      const message = ((error as Error).message ?? "error").split("\n")[0]!.slice(0, 300);
      console.log(JSON.stringify({ process: name, event: "error", message }));
      send(500, { code: "DEMO_ERROR", message, hint: "try again; the testnet may be busy" });
    }
  };
}

/** Calls a sibling function. Returns its status and JSON body, refusals included. */
export async function ask(origin: string, name: string, body: Body): Promise<{ status: number; body: Body }> {
  const res = await fetch(`${origin}/api/${name}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Body };
}
