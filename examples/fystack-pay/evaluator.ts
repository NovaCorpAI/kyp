/**
 * The evaluator: the owner's side of KYP, in a process the agent does not run.
 *
 * It holds the key that signs verdicts and the owner's policy. It holds no
 * Fystack credential: it cannot move money, it can only say allow, hold or block.
 *
 *   POST /check   { payer, payee, amount, rail }  ->  the signed verdict
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { CheckError, checkPayment, parsePolicy, type EvaluatorConfig } from "@kyp/evaluator-mcp";
import { publicKeyFromSeed } from "kyp-protocol";

const port = Number(process.env.KYP_EVALUATOR_PORT ?? 8791);
const policyText = readFileSync(new URL("./policy.json", import.meta.url), "utf8");
// A key for this run only. A real evaluator loads a key its owner keeps.
const seed = new Uint8Array(randomBytes(32));
const key = await publicKeyFromSeed(seed);
const log = (event: Record<string, unknown>): void => void process.stderr.write(JSON.stringify(event) + "\n");
const config: EvaluatorConfig = { policy: parsePolicy(policyText), policyText, seed, key, id: `http://127.0.0.1:${port}`, log };

const server = createServer((req, res) => {
  const answer = (status: number, body: unknown): void => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (req.method !== "POST" || req.url !== "/check") return answer(404, { error: { code: "NOT_FOUND", message: "no such route", hint: "POST /check" } });
  let text = "";
  req.on("data", (chunk: Buffer) => {
    text += chunk.toString("utf8");
    if (text.length > 200_000) req.destroy();
  });
  req.on("end", () => {
    void (async () => {
      try {
        answer(200, { verdict: await checkPayment(JSON.parse(text) as unknown, config) });
      } catch (error) {
        if (error instanceof CheckError) return answer(422, { error: { code: error.code, message: error.message, hint: error.hint } });
        answer(400, { error: { code: "REQUEST_INVALID", message: "the request is not JSON", hint: "send payer, payee, amount and rail" } });
      }
    })();
  });
});
server.listen(port, "127.0.0.1", () => log({ process: "evaluator", event: "listening", port, key }));
