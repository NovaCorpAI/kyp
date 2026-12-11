/**
 * The facilitator over HTTP, with the three endpoints an x402 resource server
 * expects: `POST /verify`, `POST /settle` and `GET /supported`.
 *
 * A payment the gate or the scheme refuses is a normal answer (HTTP 200 with
 * `isValid: false` or `success: false`). HTTP errors are kept for requests the
 * server cannot process at all, and they always carry `{ code, message, hint }`.
 */
import { randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

/** The part of an x402 facilitator the server needs. */
export interface FacilitatorLike {
  verify(paymentPayload: never, paymentRequirements: never): Promise<unknown>;
  settle(paymentPayload: never, paymentRequirements: never): Promise<unknown>;
  getSupported(): unknown;
}

export type HttpErrorCode =
  | "KYP_HTTP_UNAUTHORIZED"
  | "KYP_HTTP_NOT_FOUND"
  | "KYP_HTTP_METHOD_NOT_ALLOWED"
  | "KYP_HTTP_BAD_REQUEST"
  | "KYP_HTTP_TOO_LARGE"
  | "KYP_HTTP_INTERNAL";

export interface ServerOptions {
  /** When set, every endpoint except `/health` requires `Authorization: Bearer <token>`. */
  token?: string;
  /** Largest request body accepted, in bytes. Defaults to 256 KiB. */
  maxBodyBytes?: number;
  /** Receives one structured record per request. Defaults to JSON lines on stdout. */
  log?: (record: Record<string, unknown>) => void;
}

class HttpError extends Error {
  readonly status: number;
  readonly code: HttpErrorCode;
  readonly hint: string;
  constructor(status: number, code: HttpErrorCode, message: string, hint: string) {
    super(message);
    this.status = status;
    this.code = code;
    this.hint = hint;
  }
}

const ROUTES: Record<string, "GET" | "POST"> = {
  "/health": "GET",
  "/supported": "GET",
  "/verify": "POST",
  "/settle": "POST",
};

function authorized(header: string | undefined, token: string): boolean {
  const expected = Buffer.from(`Bearer ${token}`);
  const given = Buffer.from(header ?? "");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

async function readJson(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maxBytes) {
      throw new HttpError(413, "KYP_HTTP_TOO_LARGE", "the request body is too large", `send at most ${maxBytes} bytes`);
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new HttpError(400, "KYP_HTTP_BAD_REQUEST", "the request body is not valid JSON", "send a JSON object");
  }
}

function readPayment(body: unknown): { paymentPayload: never; paymentRequirements: never } {
  const { paymentPayload, paymentRequirements } = (body ?? {}) as Record<string, unknown>;
  const isObject = (v: unknown) => typeof v === "object" && v !== null && !Array.isArray(v);
  if (!isObject(paymentPayload) || !isObject(paymentRequirements)) {
    throw new HttpError(
      400,
      "KYP_HTTP_BAD_REQUEST",
      "paymentPayload and paymentRequirements are required",
      "send { x402Version, paymentPayload, paymentRequirements }",
    );
  }
  const network = (paymentRequirements as { network?: unknown }).network;
  if (typeof network !== "string") {
    throw new HttpError(
      400,
      "KYP_HTTP_BAD_REQUEST",
      "paymentRequirements.network is required",
      "use a CAIP-2 network id listed by GET /supported",
    );
  }
  return { paymentPayload: paymentPayload as never, paymentRequirements: paymentRequirements as never };
}

/** Builds the HTTP server. Call `.listen(port)` on the result. */
export function createFacilitatorServer(facilitator: FacilitatorLike, options: ServerOptions = {}): Server {
  const maxBodyBytes = options.maxBodyBytes ?? 256 * 1024;
  const log = options.log ?? ((record) => console.log(JSON.stringify(record)));

  const handle = async (req: IncomingMessage): Promise<unknown> => {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    const method = ROUTES[path];
    if (method === undefined) {
      throw new HttpError(404, "KYP_HTTP_NOT_FOUND", `no such endpoint: ${path}`, "use /verify, /settle or /supported");
    }
    if (req.method !== method) {
      throw new HttpError(405, "KYP_HTTP_METHOD_NOT_ALLOWED", `${path} accepts ${method} only`, `use ${method}`);
    }
    if (path === "/health") return { ok: true };
    if (options.token !== undefined && !authorized(req.headers.authorization, options.token)) {
      throw new HttpError(
        401,
        "KYP_HTTP_UNAUTHORIZED",
        "a valid API token is required",
        "send Authorization: Bearer <token>",
      );
    }
    if (path === "/supported") return facilitator.getSupported();
    const { paymentPayload, paymentRequirements } = readPayment(await readJson(req, maxBodyBytes));
    return path === "/verify"
      ? facilitator.verify(paymentPayload, paymentRequirements)
      : facilitator.settle(paymentPayload, paymentRequirements);
  };

  return createServer((req, res: ServerResponse) => {
    const traceId = randomUUID();
    const started = Date.now();
    const send = (status: number, body: unknown, extra: Record<string, unknown> = {}) => {
      res.writeHead(status, { "content-type": "application/json", "x-trace-id": traceId });
      res.end(JSON.stringify(body));
      log({ traceId, method: req.method, path: req.url, status, ms: Date.now() - started, ...extra });
    };
    handle(req).then(
      (body) => {
        const outcome = body as { isValid?: boolean; invalidReason?: string; success?: boolean; errorReason?: string; transaction?: string };
        send(200, body, {
          ...(outcome.isValid !== undefined && { isValid: outcome.isValid }),
          ...(outcome.success !== undefined && { success: outcome.success }),
          ...((outcome.invalidReason ?? outcome.errorReason) !== undefined && {
            reason: outcome.invalidReason ?? outcome.errorReason,
          }),
          ...(outcome.transaction && { transaction: outcome.transaction }),
        });
      },
      (error: unknown) => {
        if (error instanceof HttpError) {
          send(error.status, { code: error.code, message: error.message, hint: error.hint }, { code: error.code });
          return;
        }
        // Never echo an unexpected error to the caller: it may describe the server's own setup.
        const detail = error instanceof Error ? error.message.split("\n")[0] : String(error);
        send(
          500,
          {
            code: "KYP_HTTP_INTERNAL" satisfies HttpErrorCode,
            message: "the facilitator could not process the payment",
            hint: `check that the network and scheme are listed by GET /supported; trace ${traceId}`,
          },
          { code: "KYP_HTTP_INTERNAL", detail },
        );
      },
    );
  });
}
