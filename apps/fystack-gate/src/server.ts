/**
 * HTTP surface of the gate.
 *
 *   POST /pay                 { "verdict": <the verdict> }  ->  { verdict, withdrawal }
 *   GET  /withdrawals/{id}    ->  the withdrawal as Fystack reports it now
 *
 * Every refusal is `{ code, message, hint }`. A 429 carries `Retry-After`.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Gate, GateResult } from "./gate.ts";

const MAX_BODY = 128 * 1024;

async function body(req: IncomingMessage): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) return undefined;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const json = (res: ServerResponse, status: number, value: unknown, headers: Record<string, string> = {}): void => {
  res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(value));
};

const answer = <T>(res: ServerResponse, result: GateResult<T>): void => {
  if (result.ok) json(res, 200, result.value);
  else json(res, result.status, result.error, result.retryAfter !== undefined ? { "retry-after": String(result.retryAfter) } : {});
};

export function createHandler(gate: Gate): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req, res) => {
    const path = (req.url ?? "").split("?")[0] ?? "";
    if (req.method === "GET" && path.startsWith("/withdrawals/")) {
      answer(res, await gate.status(path.slice("/withdrawals/".length)));
      return;
    }
    if (req.method !== "POST" || path !== "/pay") {
      json(res, 404, { code: "NOT_FOUND", message: "unknown endpoint", hint: "POST /pay or GET /withdrawals/{id}" });
      return;
    }
    const text = await body(req);
    if (text === undefined) {
      json(res, 413, { code: "BODY_TOO_LARGE", message: "the request body is too large", hint: `send at most ${MAX_BODY} bytes` });
      return;
    }
    let verdict: unknown;
    try {
      verdict = (JSON.parse(text) as { verdict?: unknown } | null)?.verdict;
    } catch {
      json(res, 400, { code: "REQUEST_INVALID", message: "the body is not JSON", hint: 'send { "verdict": <the verdict> }' });
      return;
    }
    answer(res, await gate.pay(verdict));
  };
}
