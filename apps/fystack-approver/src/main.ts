/**
 * Runs the approval callback server.
 *
 *   node src/main.ts keygen <keys folder>   creates this server's RSA-4096 key pair; prints only the public key's fingerprint
 *   node src/main.ts                        serves on 127.0.0.1:8089
 *
 * Environment:
 *   KYP_APPROVER_KEYS_DIR      folder with server-private.pem and cosigner-public.pem
 *   KYP_TRUSTED_EVALUATORS     comma separated base64 public keys of the evaluators that count
 *   KYP_APPROVER_NETWORK       stellar:testnet (default) or stellar:pubnet
 *   KYP_APPROVER_RAIL          rail.protocol verdicts must carry (default stellar)
 *   KYP_APPROVER_ALLOW_KEYGEN  set to 1 to approve wallet creation
 *   KYP_APPROVER_ALLOW_RESHARE set to 1 to approve committee changes
 *   KYP_APPROVER_DUMP_DIR      folder where every verified callback request is written as JSON (debugging)
 *   KYP_APPROVER_HOST, KYP_APPROVER_PORT
 *
 * Run it where the agent cannot reach its key: whoever holds
 * server-private.pem can approve any payment.
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { createApprover } from "./approver.ts";
import { createHandler } from "./server.ts";
import type { StellarNetwork } from "./stellar.ts";

const fail = (code: string, message: string, hint: string): never => {
  console.error(JSON.stringify({ code, message, hint }));
  process.exit(1);
};

function keygen(dir: string | undefined): void {
  if (!dir) return fail("USAGE", "keygen needs a folder for the keys", "node src/main.ts keygen keys");
  const privateFile = join(dir, "server-private.pem");
  const publicFile = join(dir, "server-public.pem");
  if (existsSync(privateFile) || existsSync(publicFile)) return fail("KEY_EXISTS", `${dir} already holds a server key`, "a key is never overwritten: choose another folder");
  mkdirSync(dir, { recursive: true });
  const pair = generateKeyPairSync("rsa", { modulusLength: 4096 });
  writeFileSync(privateFile, pair.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600, flag: "wx" });
  writeFileSync(publicFile, pair.publicKey.export({ type: "spki", format: "pem" }), { flag: "wx" });
  const fingerprint = createHash("sha256").update(pair.publicKey.export({ type: "spki", format: "der" })).digest("hex");
  console.log(JSON.stringify({ publicKeyFile: publicFile, sha256: fingerprint }));
}

const [command, argument] = process.argv.slice(2);
if (command === "keygen") {
  keygen(argument);
} else {
  const dir = process.env.KYP_APPROVER_KEYS_DIR;
  const trusted = (process.env.KYP_TRUSTED_EVALUATORS ?? "").split(",").map((key) => key.trim()).filter(Boolean);
  if (!dir || trusted.length === 0) fail("CONFIG_MISSING", "set KYP_APPROVER_KEYS_DIR and KYP_TRUSTED_EVALUATORS", "create the key with keygen and list the evaluator's public key");
  const network = process.env.KYP_APPROVER_NETWORK ?? "stellar:testnet";
  if (network !== "stellar:testnet" && network !== "stellar:pubnet") fail("NETWORK_INVALID", `unknown network ${network}`, "use stellar:testnet or stellar:pubnet");
  let keys;
  try {
    keys = {
      serverPrivate: createPrivateKey(readFileSync(join(dir!, "server-private.pem"))),
      cosignerPublic: createPublicKey(readFileSync(join(dir!, "cosigner-public.pem"))),
    };
  } catch (error) {
    fail("KEYS_UNREADABLE", (error as Error).message, "the folder needs server-private.pem (keygen) and cosigner-public.pem (cosigner-cli callback add)");
  }
  const approver = createApprover({
    trustedKeys: trusted,
    network: network as StellarNetwork,
    ...(process.env.KYP_APPROVER_RAIL !== undefined && { railProtocol: process.env.KYP_APPROVER_RAIL }),
    allowKeygen: process.env.KYP_APPROVER_ALLOW_KEYGEN === "1",
    allowReshare: process.env.KYP_APPROVER_ALLOW_RESHARE === "1",
    log: (event) => console.error(JSON.stringify(event)),
  });
  const dumpDir = process.env.KYP_APPROVER_DUMP_DIR;
  if (dumpDir) mkdirSync(dumpDir, { recursive: true });
  let pings = 0;
  const handler = createHandler(approver, keys!, ({ request, action, reason }) => {
    // Pings arrive every 30 seconds: log the first one, then every hundredth.
    if (request?.operation === "PING" && pings++ % 100 !== 0) return;
    console.error(JSON.stringify({ process: "fystack-approver", event: "callback", operation: request?.operation, request: request?.request_id, action, ...(reason !== undefined && { reason }) }));
    if (dumpDir && request && request.operation !== "PING") {
      writeFileSync(join(dumpDir, `${Date.now()}-${request.operation}.json`), JSON.stringify(request, null, 2));
    }
  });
  const host = process.env.KYP_APPROVER_HOST ?? "127.0.0.1";
  const port = Number(process.env.KYP_APPROVER_PORT ?? 8089);
  createServer((req, res) => {
    handler(req, res).catch((error: unknown) => {
      console.error(JSON.stringify({ process: "fystack-approver", event: "error", message: (error as Error).message }));
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: "INTERNAL", message: "the approver failed", hint: "nothing was approved" }));
    });
  }).listen(port, host, () => {
    console.error(JSON.stringify({ process: "fystack-approver", event: "listening", host, port, network, evaluators: trusted.length }));
  });
}
