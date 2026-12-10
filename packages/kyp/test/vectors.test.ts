import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildVectors, VECTORS_PATH } from "../scripts/gen-vectors.ts";
import { canonicalize, sha256Hex, verifyVerdict, type PresentedPayment } from "../src/index.ts";

interface VectorFile {
  canonicalization: { input: unknown; canonical: string; sha256: string }[];
  cases: {
    name: string;
    verdict: unknown;
    context: {
      now: string;
      trustedKeys: string[];
      payment: PresentedPayment;
      minLevel?: 0 | 1 | 2;
      offer?: string;
      settledIds?: string[];
    };
    expect: { ok: boolean; code?: string; decision?: string; destination?: string };
  }[];
}

const vectors = JSON.parse(readFileSync(VECTORS_PATH, "utf8")) as VectorFile;

describe("conformance vectors", () => {
  it("the committed file is what the generator produces", async () => {
    expect(JSON.parse(JSON.stringify(await buildVectors()))).toEqual(vectors);
  });

  it.each(vectors.canonicalization)("canonicalizes $canonical", async (c) => {
    expect(canonicalize(c.input)).toBe(c.canonical);
    expect(await sha256Hex(c.canonical)).toBe(c.sha256);
  });

  it.each(vectors.cases)("$name", async (c) => {
    const { context } = c;
    const result = await verifyVerdict(c.verdict, {
      now: new Date(context.now),
      trustedKeys: context.trustedKeys,
      payment: context.payment,
      ...(context.minLevel !== undefined && { minLevel: context.minLevel }),
      ...(context.offer !== undefined && { offer: context.offer }),
      hasSettled: (id) => context.settledIds?.includes(id) ?? false,
    });
    if (c.expect.ok) {
      expect(result).toMatchObject({ ok: true, decision: c.expect.decision, destination: c.expect.destination });
    } else {
      expect(result).toMatchObject({ ok: false, error: { code: c.expect.code } });
    }
  });
});
