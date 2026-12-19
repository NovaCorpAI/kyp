/**
 * Runs the evaluator as an MCP server.
 *
 *   node src/main.ts keygen <seed file>   creates the evaluator key; prints the public key only
 *   node src/main.ts                      serves MCP over Streamable HTTP (default 127.0.0.1:4810, path /mcp)
 *   node src/main.ts --stdio              serves MCP over stdio
 *   node src/main.ts reviews              lists the payments held for the owner
 *   node src/main.ts approve <ref>        the owner approves one: the agent's next question gets an allow
 *   node src/main.ts reject <ref>         the owner rejects one: the agent's next question gets a block
 *
 * Environment: KYP_EVALUATOR_SEED_FILE (the file keygen wrote), KYP_POLICY_FILE,
 * KYP_EVALUATOR_ID (how relying parties name this evaluator), KYP_MCP_HOST, KYP_MCP_PORT.
 * To co-sign Stellar smart account authorizations: KYP_STELLAR_ED25519_VERIFIER (the
 * verifier contract of the accounts) and KYP_STELLAR_RPC_URL (read only, for the ledger number).
 * To let the owner resolve holds: KYP_REVIEWS_FILE, a file this process and the three review
 * commands share. The commands are the owner's door: there is no MCP tool that approves.
 * KYP_OWNER_PORT adds a page for the same decisions, on 127.0.0.1 only and behind a token
 * printed at start. KYP_HOLD_WEBHOOK_URL (and optionally KYP_HOLD_WEBHOOK_SECRET) makes the
 * evaluator call that address when it holds a payment.
 *
 * Run it over HTTP, on a machine the agent does not control. Over stdio the
 * agent's host starts this process and can read its key, which makes every
 * verdict meaningless (spec 9): stdio is for trying the tool, nothing else.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { rpc } from "@stellar/stellar-sdk";
import { publicKeyFromSeed } from "kyp-protocol";
import type { EvaluatorConfig } from "./check.ts";
import { parsePolicy } from "./policy.ts";
import { holdWebhook, newOwnerToken, ownerConsole } from "./owner.ts";
import { decide, fileReviews, ReviewError, type ReviewStore } from "./reviews.ts";
import { createEvaluatorServer } from "./server.ts";

const fail = (code: string, message: string, hint: string): never => {
  console.error(JSON.stringify({ code, message, hint }));
  process.exit(1);
};

async function keygen(file: string | undefined): Promise<void> {
  if (!file) return fail("USAGE", "keygen needs a file to write the seed to", "node src/main.ts keygen evaluator.seed");
  if (existsSync(file)) return fail("SEED_EXISTS", `${file} already exists`, "a key is never overwritten: choose another file");
  const seed = crypto.getRandomValues(new Uint8Array(32));
  writeFileSync(file, `${Buffer.from(seed).toString("base64")}\n`, { mode: 0o600, flag: "wx" });
  console.log(JSON.stringify({ seedFile: file, publicKey: await publicKeyFromSeed(seed) }));
}

function reviews(): ReviewStore {
  const file = process.env.KYP_REVIEWS_FILE;
  if (!file) return fail("CONFIG_MISSING", "set KYP_REVIEWS_FILE", "the file the running evaluator records its holds in");
  return fileReviews(file);
}

function resolve(status: "approved" | "rejected", ref: string | undefined): void {
  if (!ref) return fail("USAGE", "name the review", "node src/main.ts reviews lists them");
  try {
    console.log(JSON.stringify(decide(reviews(), ref, status)));
  } catch (error) {
    if (!(error instanceof ReviewError)) throw error;
    fail(error.code, error.message, error.hint);
  }
}

async function config(): Promise<EvaluatorConfig> {
  const seedFile = process.env.KYP_EVALUATOR_SEED_FILE;
  const policyFile = process.env.KYP_POLICY_FILE;
  if (!seedFile || !policyFile) return fail("CONFIG_MISSING", "set KYP_EVALUATOR_SEED_FILE and KYP_POLICY_FILE", "create the key with keygen and copy policy.example.json");
  let seed: Buffer;
  let policyText: string;
  try {
    seed = Buffer.from(readFileSync(seedFile, "utf8").trim(), "base64");
    policyText = readFileSync(policyFile, "utf8");
  } catch (error) {
    return fail("CONFIG_UNREADABLE", (error as Error).message, "check both file paths");
  }
  if (seed.length !== 32) return fail("SEED_INVALID", "the seed file does not hold a 32 byte seed", "create it with keygen");
  const verifier = process.env.KYP_STELLAR_ED25519_VERIFIER;
  const rpcUrl = process.env.KYP_STELLAR_RPC_URL;
  if ((verifier === undefined) !== (rpcUrl === undefined)) {
    return fail("CONFIG_MISSING", "co-signing needs both KYP_STELLAR_ED25519_VERIFIER and KYP_STELLAR_RPC_URL", "set both, or neither to issue verdicts only");
  }
  const log = (event: Record<string, unknown>): void => console.error(JSON.stringify(event));
  const webhook = process.env.KYP_HOLD_WEBHOOK_URL;
  if (webhook !== undefined) {
    if (!process.env.KYP_REVIEWS_FILE) return fail("CONFIG_MISSING", "KYP_HOLD_WEBHOOK_URL needs KYP_REVIEWS_FILE", "holds are only recorded, and announced, with a reviews file");
    if (!URL.canParse(webhook) || !/^https?:$/.test(new URL(webhook).protocol)) return fail("CONFIG_INVALID", "KYP_HOLD_WEBHOOK_URL must be an http or https address", "for example https://hooks.example/kyp");
  }
  const ledgers = rpcUrl ? new rpc.Server(rpcUrl, { allowHttp: rpcUrl.startsWith("http://") }) : undefined;
  try {
    return {
      ...(process.env.KYP_REVIEWS_FILE && { reviews: fileReviews(process.env.KYP_REVIEWS_FILE) }),
      ...(webhook && { onHold: holdWebhook(webhook, { ...(process.env.KYP_HOLD_WEBHOOK_SECRET && { secret: process.env.KYP_HOLD_WEBHOOK_SECRET }), log }) }),
      ...(verifier && ledgers && { stellar: { ed25519Verifier: verifier, latestLedger: async () => (await ledgers.getLatestLedger()).sequence } }),
      policy: parsePolicy(policyText),
      policyText,
      seed,
      key: await publicKeyFromSeed(seed),
      id: process.env.KYP_EVALUATOR_ID ?? "urn:kyp:evaluator:local",
      // stdout belongs to the protocol under stdio: logs go to stderr.
      log,
    };
  } catch (error) {
    return fail("POLICY_INVALID", (error as Error).message, "see policy.example.json");
  }
}

const [command, argument] = process.argv.slice(2);
if (command === "keygen") {
  await keygen(argument);
} else if (command === "reviews") {
  console.log(JSON.stringify(reviews().list().filter((r) => r.status === "pending"), null, 2));
} else if (command === "approve") {
  resolve("approved", argument);
} else if (command === "reject") {
  resolve("rejected", argument);
} else if (command === "--stdio") {
  await createEvaluatorServer(await config()).connect(new StdioServerTransport());
} else {
  const settings = await config();
  const host = process.env.KYP_MCP_HOST ?? "127.0.0.1";
  const port = Number(process.env.KYP_MCP_PORT ?? 4810);
  if (process.env.KYP_OWNER_PORT !== undefined) {
    const ownerPort = Number(process.env.KYP_OWNER_PORT);
    if (!settings.reviews) fail("CONFIG_MISSING", "KYP_OWNER_PORT needs KYP_REVIEWS_FILE", "the page shows the holds that file records");
    if (!Number.isInteger(ownerPort) || ownerPort < 1 || ownerPort > 65535 || ownerPort === port) fail("CONFIG_INVALID", "KYP_OWNER_PORT must be a port of its own", "for example 4811");
    const token = newOwnerToken();
    // Loopback always, whatever KYP_MCP_HOST says: the owner's page is never exposed with the tool.
    createServer(ownerConsole(settings.reviews!, { token, ...(settings.log && { log: settings.log }) })).listen(ownerPort, "127.0.0.1", () => {
      // The address carries the owner's token: whoever reads this line can approve.
      console.error(JSON.stringify({ process: "evaluator-mcp", event: "owner.listening", url: `http://127.0.0.1:${ownerPort}/#${token}` }));
    });
  }
  createServer(async (req, res) => {
    if (req.url !== "/mcp") {
      res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ code: "NOT_FOUND", message: "the MCP endpoint is /mcp", hint: "POST to /mcp" }));
      return;
    }
    // Stateless (no session id generator): every request gets its own server and transport.
    const transport = new StreamableHTTPServerTransport();
    res.on("close", () => void transport.close());
    try {
      await createEvaluatorServer(settings).connect(transport);
      await transport.handleRequest(req, res);
    } catch (error) {
      console.error(JSON.stringify({ process: "evaluator-mcp", event: "error", message: (error as Error).message }));
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ code: "EVALUATOR_ERROR", message: "the request could not be served", hint: "try again" }));
    }
  }).listen(port, host, () => {
    console.error(JSON.stringify({ process: "evaluator-mcp", event: "listening", url: `http://${host}:${port}/mcp`, evaluatorKey: settings.key }));
  });
}
