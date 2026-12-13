/**
 * WebAuthn bridge: lets a Node process run passkey ceremonies in a browser tab.
 *
 * `smart-account-kit` accepts a custom WebAuthn implementation. This one hands
 * each ceremony (create a passkey, sign with a passkey) to a page served on
 * localhost, which runs it with `@simplewebauthn/browser` and posts the result
 * back. No private key ever reaches Node: the passkey stays in the
 * authenticator (Windows Hello, Touch ID, a security key or a phone).
 *
 * Reusable as is: it knows nothing about KYP or Stellar.
 */
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  AuthenticationResponseJSON,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
  RegistrationResponseJSON,
} from "@simplewebauthn/browser";

type Ceremony =
  | { id: string; kind: "register"; optionsJSON: PublicKeyCredentialCreationOptionsJSON }
  | { id: string; kind: "authenticate"; optionsJSON: PublicKeyCredentialRequestOptionsJSON };

interface Pending {
  ceremony: Ceremony;
  resolve: (response: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/** A ceremony the browser did not finish: no tab open, the user cancelled, or it timed out. */
export class WebAuthnBridgeError extends Error {
  readonly code: "PASSKEY_TIMEOUT" | "PASSKEY_REFUSED";
  readonly hint: string;
  constructor(code: "PASSKEY_TIMEOUT" | "PASSKEY_REFUSED", message: string, hint: string) {
    super(message);
    this.code = code;
    this.hint = hint;
  }
}

export interface WebAuthnBridge {
  /** Pass this as `webAuthn` in the kit's config. */
  webAuthn: {
    startRegistration(args: { optionsJSON: PublicKeyCredentialCreationOptionsJSON }): Promise<RegistrationResponseJSON>;
    startAuthentication(args: { optionsJSON: PublicKeyCredentialRequestOptionsJSON }): Promise<AuthenticationResponseJSON>;
  };
  /** Serves `GET /webauthn/next` and `POST /webauthn/result`. Returns false for any other route. */
  handle(req: IncomingMessage, res: ServerResponse): Promise<boolean>;
}

const json = (res: ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
};

export async function readJson(req: IncomingMessage, limit = 64 * 1024): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new Error("request body too large");
    chunks.push(chunk as Buffer);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
}

export function createWebAuthnBridge(options: { timeoutMs?: number } = {}): WebAuthnBridge {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const queue: Pending[] = [];
  const inFlight = new Map<string, Pending>();
  let waiter: ((p: Pending) => void) | undefined;

  const run = <T>(ceremony: Ceremony): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const pending: Pending = {
        ceremony,
        resolve: resolve as (r: unknown) => void,
        reject,
        timer: setTimeout(() => {
          inFlight.delete(ceremony.id);
          const at = queue.indexOf(pending);
          if (at >= 0) queue.splice(at, 1);
          reject(
            new WebAuthnBridgeError(
              "PASSKEY_TIMEOUT",
              "the passkey prompt was not answered in time",
              "keep the owner page open in a browser tab and answer the prompt",
            ),
          );
        }, timeoutMs),
      };
      if (waiter) {
        const give = waiter;
        waiter = undefined;
        give(pending);
      } else queue.push(pending);
    });

  return {
    webAuthn: {
      startRegistration: ({ optionsJSON }) => run({ id: randomUUID(), kind: "register", optionsJSON }),
      startAuthentication: ({ optionsJSON }) => run({ id: randomUUID(), kind: "authenticate", optionsJSON }),
    },
    async handle(req, res) {
      const path = (req.url ?? "").split("?")[0] ?? "";
      if (req.method === "GET" && path === "/webauthn/next") {
        // Long poll: answer as soon as a ceremony is waiting, or with nothing after 25 s.
        const pending =
          queue.shift() ??
          (await new Promise<Pending | undefined>((resolve) => {
            const timer = setTimeout(() => {
              waiter = undefined;
              resolve(undefined);
            }, 25_000);
            waiter = (p) => {
              clearTimeout(timer);
              resolve(p);
            };
            req.on("close", () => {
              clearTimeout(timer);
              if (waiter) waiter = undefined;
              resolve(undefined);
            });
          }));
        if (!pending) {
          json(res, 200, { ceremony: null });
          return true;
        }
        if (res.destroyed) {
          queue.unshift(pending);
          return true;
        }
        inFlight.set(pending.ceremony.id, pending);
        json(res, 200, { ceremony: pending.ceremony });
        return true;
      }
      if (req.method === "POST" && path === "/webauthn/result") {
        const body = (await readJson(req)) as { id?: string; response?: unknown; error?: string };
        const pending = body.id ? inFlight.get(body.id) : undefined;
        if (!pending) {
          json(res, 404, { code: "PASSKEY_UNKNOWN_CEREMONY", message: "no such passkey request", hint: "start the action again" });
          return true;
        }
        inFlight.delete(pending.ceremony.id);
        clearTimeout(pending.timer);
        if (body.response) pending.resolve(body.response);
        else
          pending.reject(
            new WebAuthnBridgeError(
              "PASSKEY_REFUSED",
              `the passkey prompt was not completed: ${String(body.error ?? "cancelled").slice(0, 200)}`,
              "start the action again and approve the prompt",
            ),
          );
        json(res, 200, { ok: true });
        return true;
      }
      return false;
    },
  };
}
