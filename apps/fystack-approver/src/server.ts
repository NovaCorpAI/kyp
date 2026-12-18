/**
 * HTTP surface of the approver.
 *
 *   POST /cosigner/approve   the Fystack cosigner's callback: an RS256 JWT in, an RS256 JWT out
 *   POST /kyp/verdicts       an agent presents `{ "verdict": ... }` before asking the wallet to pay
 *
 * A request whose signature does not verify gets 401 and no signed answer:
 * the cosigner fails closed on anything that is not a signed approve.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { jwtVerify, SignJWT, type CryptoKey, type KeyObject } from "jose";
import type { Approver, CosignerRequest } from "./approver.ts";

export interface ServerKeys {
  /** The cosigner's public key: requests must verify against it. */
  cosignerPublic: CryptoKey | KeyObject;
  /** This server's private key: answers are signed with it. */
  serverPrivate: CryptoKey | KeyObject;
}

const MAX_BODY = 128 * 1024;
const ANSWER_SECONDS = 60;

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

const json = (res: ServerResponse, status: number, value: unknown): void => {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
};

/** Called once per cosigner callback, after the decision. `request` is absent when the JWT did not verify. */
export type Observer = (event: { request?: CosignerRequest; action: string; reason?: string }) => void;

export function createHandler(approver: Approver, keys: ServerKeys, observe?: Observer): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req, res) => {
    const path = (req.url ?? "").split("?")[0];
    if (req.method !== "POST" || (path !== "/cosigner/approve" && path !== "/kyp/verdicts")) {
      json(res, 404, { code: "NOT_FOUND", message: "unknown endpoint", hint: "POST /cosigner/approve or POST /kyp/verdicts" });
      return;
    }
    const text = await body(req);
    if (text === undefined) {
      json(res, 413, { code: "BODY_TOO_LARGE", message: "the request body is too large", hint: `send at most ${MAX_BODY} bytes` });
      return;
    }

    if (path === "/kyp/verdicts") {
      let verdict: unknown;
      try {
        verdict = (JSON.parse(text) as { verdict?: unknown }).verdict;
      } catch {
        json(res, 400, { code: "REQUEST_INVALID", message: "the body is not JSON", hint: 'send { "verdict": <the verdict> }' });
        return;
      }
      const result = approver.present(verdict);
      if (result.ok) json(res, 200, { verdict: result.verdict });
      else json(res, 422, result.error);
      return;
    }

    let request: CosignerRequest;
    try {
      const { payload } = await jwtVerify(text.trim(), keys.cosignerPublic, { algorithms: ["RS256"], requiredClaims: ["exp", "request_id"] });
      if (typeof payload.request_id !== "string" || typeof payload.operation !== "string") throw new Error("request_id and operation must be strings");
      request = payload as unknown as CosignerRequest;
    } catch {
      observe?.({ action: "unverified" });
      json(res, 401, { code: "REQUEST_NOT_VERIFIED", message: "the request is not a valid RS256 JWT from the pinned cosigner key", hint: "check which cosigner-public.pem this server loaded" });
      return;
    }
    const decision = await approver.decide(request);
    observe?.({ request, action: decision.action, ...(decision.action === "reject" && { reason: decision.reason }) });
    const answer = await new SignJWT({ request_id: request.request_id, ...decision })
      .setProtectedHeader({ alg: "RS256", typ: "JWT" })
      .setIssuedAt()
      .setExpirationTime(`${ANSWER_SECONDS}s`)
      .setJti(crypto.randomUUID())
      .sign(keys.serverPrivate);
    res.writeHead(200, { "content-type": "application/jwt" }).end(answer);
  };
}
