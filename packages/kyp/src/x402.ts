/**
 * KYP as an x402 v2 extension (spec 7.2). x402 extensions live in an optional
 * `extensions` map, each entry shaped `{ info, schema }`. These helpers only
 * build and read that entry; verify and settle stay with the official x402
 * packages.
 */
import { isPlainObject } from "./canonical.ts";
import type { Level, Verdict } from "./types.ts";

/** Key of the KYP entry in an x402 `extensions` map. */
export const KYP_EXTENSION_KEY = "kyp";

/** What a server states in `PaymentRequired.extensions.kyp.info`. */
export interface KypRequirement {
  required: boolean;
  minLevel: Level;
  /** Base64 keys (or ids) of the evaluators the server accepts. */
  evaluators: string[];
}

export interface X402Extension<T> {
  info: T;
  schema: Record<string, unknown>;
}

const REQUIREMENT_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  properties: {
    required: { type: "boolean" },
    minLevel: { type: "integer", enum: [0, 1, 2] },
    evaluators: { type: "array", items: { type: "string" }, minItems: 1 },
  },
  required: ["required", "minLevel", "evaluators"],
  additionalProperties: false,
} as const;

const VERDICT_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  properties: {
    verdict: {
      type: "object",
      properties: {
        body: { type: "object" },
        hash: { type: "string", pattern: "^[0-9a-f]{64}$" },
        signature: { type: "string" },
      },
      required: ["body", "hash", "signature"],
      additionalProperties: false,
    },
  },
  required: ["verdict"],
  additionalProperties: false,
} as const;

/** The entry a server adds under `extensions.kyp` of its `PaymentRequired`. */
export function kypRequirementExtension(requirement: KypRequirement): X402Extension<KypRequirement> {
  if (requirement.evaluators.length === 0) {
    throw new TypeError("a server that asks for KYP must name at least one evaluator");
  }
  return { info: { ...requirement, evaluators: [...requirement.evaluators] }, schema: REQUIREMENT_SCHEMA };
}

/** The entry a client adds under `extensions.kyp` of its `PaymentPayload`. */
export function kypVerdictExtension(verdict: Verdict): X402Extension<{ verdict: Verdict }> {
  return { info: { verdict }, schema: VERDICT_SCHEMA };
}

/** Reads the server's KYP requirement from a `PaymentRequired`, if it states one. */
export function readKypRequirement(paymentRequired: unknown): KypRequirement | undefined {
  const info = extensionInfo(paymentRequired);
  if (!info) return undefined;
  const { required, minLevel, evaluators } = info;
  if (typeof required !== "boolean") return undefined;
  if (minLevel !== 0 && minLevel !== 1 && minLevel !== 2) return undefined;
  if (!Array.isArray(evaluators) || !evaluators.every((e) => typeof e === "string")) return undefined;
  return { required, minLevel, evaluators: evaluators as string[] };
}

/**
 * Reads the verdict a client attached to a `PaymentPayload`. The value is
 * untrusted: pass it to `verifyVerdict`.
 */
export function readKypVerdict(paymentPayload: unknown): unknown {
  return extensionInfo(paymentPayload)?.verdict;
}

function extensionInfo(message: unknown): Record<string, unknown> | undefined {
  if (!isPlainObject(message) || !isPlainObject(message.extensions)) return undefined;
  const entry = message.extensions[KYP_EXTENSION_KEY];
  if (!isPlainObject(entry) || !isPlainObject(entry.info)) return undefined;
  return entry.info;
}
