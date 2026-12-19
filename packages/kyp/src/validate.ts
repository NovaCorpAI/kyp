import { isPlainObject } from "./canonical.ts";
import { kypError, type KypError } from "./errors.ts";
import type { Verdict, VerdictBody } from "./types.ts";

const HEX_64 = /^[0-9a-f]{64}$/;
const UINT = /^(0|[1-9][0-9]*)$/;
const RFC3339_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;
const ID = /^[A-Za-z0-9_-]{22,}$/;

const BODY_KEYS = new Set([
  "v", "id", "issuedAt", "expiresAt", "decision", "level", "checks", "evaluator", "payer",
  "payee", "amount", "rail", "policyHash", "offerHash", "mandateRef", "binding", "hold",
  "supersedes",
]);

type Problem = KypError | undefined;
const bad = (message: string): KypError => kypError("KYP_MALFORMED", message);
const str = (v: unknown): v is string => typeof v === "string" && v.length > 0;

function onlyKeys(obj: Record<string, unknown>, allowed: readonly string[], where: string): Problem {
  const extra = Object.keys(obj).find((k) => !allowed.includes(k));
  return extra === undefined ? undefined : bad(`unknown field ${where}.${extra}`);
}

function timeOf(value: unknown): number | undefined {
  if (typeof value !== "string" || !RFC3339_UTC.test(value)) return undefined;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return undefined;
  // Date.parse rolls 02-30 over to March: a date that does not exist is not a timestamp.
  return new Date(ms).toISOString().slice(0, 19) === value.slice(0, 19) ? ms : undefined;
}

/**
 * Structural check of a verdict body, plus the internal consistency rules of
 * the spec (4.2, 4.3, 4.8, 5). Returns the first problem found.
 *
 * Unknown top level fields are rejected: v0 has no extension point in the
 * body, and a verifier must not sign off on content it does not understand.
 */
export function validateBody(body: unknown): Problem {
  if (!isPlainObject(body)) return bad("body must be an object");
  const extra = Object.keys(body).find((k) => !BODY_KEYS.has(k));
  if (extra !== undefined) return bad(`unknown field body.${extra}`);

  if (!str(body.v)) return bad("body.v is required");
  if (typeof body.id !== "string" || !ID.test(body.id)) {
    return bad("body.id must be base64url with at least 128 bits of entropy");
  }
  const issuedAt = timeOf(body.issuedAt);
  const expiresAt = timeOf(body.expiresAt);
  if (issuedAt === undefined) return bad("body.issuedAt must be an RFC 3339 UTC timestamp");
  if (expiresAt === undefined) return bad("body.expiresAt must be an RFC 3339 UTC timestamp");
  if (expiresAt <= issuedAt) return bad("body.expiresAt must be after body.issuedAt");

  const { decision, level, checks } = body;
  if (decision !== "allow" && decision !== "hold" && decision !== "block") {
    return bad("body.decision must be allow, hold or block");
  }
  if (level !== 0 && level !== 1 && level !== 2) return bad("body.level must be 0, 1 or 2");

  if (!Array.isArray(checks) || checks.length === 0) return bad("body.checks must not be empty");
  const types = new Set<string>();
  let failed = false;
  for (const check of checks as unknown[]) {
    if (!isPlainObject(check)) return bad("each check must be an object");
    const p = onlyKeys(check, ["type", "result", "code"], "check");
    if (p) return p;
    if (!str(check.type)) return bad("check.type is required");
    if (check.result !== "pass" && check.result !== "flag" && check.result !== "fail") {
      return bad("check.result must be pass, flag or fail");
    }
    if (check.result !== "pass" && !str(check.code)) {
      return bad(`check ${check.type} needs a code when it does not pass`);
    }
    if (check.code !== undefined && !str(check.code)) return bad("check.code must be a string");
    if (types.has(check.type)) return bad(`check ${check.type} appears twice`);
    types.add(check.type);
    if (check.result === "fail") failed = true;
  }

  const ev = body.evaluator;
  if (!isPlainObject(ev)) return bad("body.evaluator is required");
  const evExtra = onlyKeys(ev, ["id", "alg", "key"], "evaluator");
  if (evExtra) return evExtra;
  if (!str(ev.id) || !str(ev.key)) return bad("evaluator.id and evaluator.key are required");
  if (ev.alg !== "ed25519") return bad("evaluator.alg must be ed25519 in v0");

  if (!str(body.payer)) return bad("body.payer is required");
  const payee = body.payee;
  if (!isPlainObject(payee) || !str(payee.account)) return bad("body.payee.account is required");
  const payeeExtra = onlyKeys(payee, ["account", "domain"], "payee");
  if (payeeExtra) return payeeExtra;
  if (payee.domain !== undefined && !str(payee.domain)) return bad("payee.domain must be a string");

  const amountProblem = validateAmount(body.amount, "body.amount");
  if (amountProblem) return amountProblem;

  const rail = body.rail;
  if (!isPlainObject(rail) || !str(rail.protocol) || !str(rail.network)) {
    return bad("body.rail needs protocol and network");
  }
  const railExtra = onlyKeys(rail, ["protocol", "network"], "rail");
  if (railExtra) return railExtra;

  if (typeof body.policyHash !== "string" || !HEX_64.test(body.policyHash)) {
    return bad("body.policyHash must be lowercase hex SHA-256");
  }
  if (body.offerHash !== undefined && (typeof body.offerHash !== "string" || !HEX_64.test(body.offerHash))) {
    return bad("body.offerHash must be lowercase hex SHA-256");
  }
  if (body.supersedes !== undefined && (typeof body.supersedes !== "string" || !HEX_64.test(body.supersedes))) {
    return bad("body.supersedes must be a verdict hash");
  }
  if (body.mandateRef !== undefined && !str(body.mandateRef)) return bad("body.mandateRef must be a string");

  if (body.binding !== undefined) {
    const b = body.binding;
    if (!isPlainObject(b) || !str(b.type) || typeof b.payloadHash !== "string" || !HEX_64.test(b.payloadHash)) {
      return bad("body.binding needs type and a hex payloadHash");
    }
    const bExtra = onlyKeys(b, ["type", "payloadHash"], "binding");
    if (bExtra) return bExtra;
  }

  const hold = body.hold;
  if (hold !== undefined) {
    if (!isPlainObject(hold) || !str(hold.ref) || (hold.route !== "human" && hold.route !== "escrow")) {
      return bad("body.hold needs route (human or escrow) and ref");
    }
    const hExtra = onlyKeys(hold, ["route", "ref", "account"], "hold");
    if (hExtra) return hExtra;
    if (hold.account !== undefined && !str(hold.account)) return bad("hold.account must be a string");
    if (hold.route === "escrow" && hold.account === undefined) {
      return bad("hold.account is required when hold.route is escrow");
    }
  }

  // Consistency: what the verdict claims must follow from what it lists.
  const inconsistent = (message: string): KypError => kypError("KYP_INCONSISTENT", message);
  if ((decision === "hold") !== (hold !== undefined)) {
    return inconsistent("hold must be present exactly when decision is hold");
  }
  if (decision === "allow" && failed) {
    return inconsistent("a verdict with a failed check cannot allow (tighten only)");
  }
  if (body.offerHash !== undefined && !types.has("offer.match")) {
    return inconsistent("offerHash requires an offer.match check");
  }
  if (level >= 1 && !types.has("payee.verify")) {
    return inconsistent("level 1 requires a payee.verify check");
  }
  if (level >= 2 && !types.has("intent.match")) {
    return inconsistent("level 2 requires an intent.match check");
  }
  return undefined;
}

export function validateAmount(amount: unknown, where: string): Problem {
  if (!isPlainObject(amount)) return bad(`${where} is required`);
  const extra = onlyKeys(amount, ["value", "asset", "decimals"], where);
  if (extra) return extra;
  if (typeof amount.value !== "string" || !UINT.test(amount.value)) {
    return bad(`${where}.value must be a decimal string of an integer in minor units`);
  }
  if (!str(amount.asset)) return bad(`${where}.asset is required`);
  const d = amount.decimals;
  if (typeof d !== "number" || !Number.isInteger(d) || d < 0 || d > 38) {
    return bad(`${where}.decimals must be an integer between 0 and 38`);
  }
  return undefined;
}

/** Structural check of the envelope. On success the value is safe to treat as a `Verdict`. */
export function validateVerdict(verdict: unknown): Problem {
  if (!isPlainObject(verdict)) return bad("verdict must be an object");
  const extra = onlyKeys(verdict, ["body", "hash", "signature"], "verdict");
  if (extra) return extra;
  if (typeof verdict.hash !== "string" || !HEX_64.test(verdict.hash)) {
    return bad("verdict.hash must be lowercase hex SHA-256");
  }
  if (!str(verdict.signature)) return bad("verdict.signature is required");
  return validateBody(verdict.body);
}

export function isVerdict(verdict: unknown): verdict is Verdict {
  return validateVerdict(verdict) === undefined;
}

export type { VerdictBody };
