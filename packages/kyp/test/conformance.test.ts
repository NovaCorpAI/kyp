import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { command, reference, runConformance, VECTORS_PATH } from "../scripts/conformance.ts";
import { kypRequirementExtension, kypVerdictExtension, type Verdict } from "../src/index.ts";

const file = (name: string): Record<string, unknown> => JSON.parse(readFileSync(fileURLToPath(new URL(`../../../spec/schema/${name}`, import.meta.url)), "utf8")) as Record<string, unknown>;
const vectors = JSON.parse(readFileSync(VECTORS_PATH, "utf8")) as { cases: { name: string; verdict: unknown; expect: { ok: boolean; code?: string } }[] };

describe("conformance runner", () => {
  it("the reference verifier passes every vector", async () => {
    const results = await runConformance(reference);
    expect(results.filter((r) => !r.pass)).toEqual([]);
    expect(results.length).toBeGreaterThan(vectors.cases.length);
  });

  it("an implementation that accepts everything fails, and the report names the vectors", async () => {
    const results = await runConformance(async (request) => (request.kind === "verify" ? { ok: true, decision: "allow", destination: request.context.payment.payee } : { canonical: "", sha256: "" }));
    const failed = results.filter((r) => !r.pass).map((r) => r.name);
    expect(failed).toContain("tampered-amount");
    expect(failed).toContain("block");
    expect(failed).not.toContain("allow-valid");
  });

  it("drives an implementation behind a command", async () => {
    const adapter = fileURLToPath(new URL("../scripts/conformance-adapter.ts", import.meta.url));
    const run = command(`"${process.execPath}" "${adapter}"`);
    expect(await run({ kind: "canonicalize", input: { b: 1, a: "x" } })).toEqual({ canonical: '{"a":"x","b":1}', sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    const first = vectors.cases[0]!;
    expect(await run({ kind: "verify", verdict: first.verdict, context: (first as unknown as { context: never }).context })).toMatchObject({ ok: true });
    expect(await command("exit 3")({ kind: "canonicalize", input: 1 })).toMatchObject({ error: expect.stringContaining("exit 3") });
  }, 30_000);
});

describe("published JSON Schema", () => {
  const ajv = new Ajv2020({ allErrors: true });
  const verdictSchema = file("kyp-verdict-0.schema.json");
  const valid = ajv.compile(verdictSchema);
  // What a verifier refuses before it looks at hash, key, time or payment (spec 6, step 0 and 2).
  const SHAPE = new Set(["KYP_MALFORMED", "KYP_INCONSISTENT", "KYP_UNSUPPORTED_VERSION"]);

  // Rules of section 4 that compare two fields or need a calendar: a schema cannot state them.
  const BEYOND_SCHEMA = new Set(["expires-not-after-issued", "duplicate-check-type", "impossible-date"]);

  it.each(vectors.cases.filter((c) => !BEYOND_SCHEMA.has(c.name)))("agrees with the verifier on the shape of $name", (c) => {
    expect(valid(c.verdict)).toBe(!SHAPE.has(c.expect.code ?? ""));
  });

  it.each(vectors.cases.filter((c) => BEYOND_SCHEMA.has(c.name)))("passes $name, which only a verifier can refuse", (c) => {
    expect(valid(c.verdict)).toBe(true);
    expect(c.expect.code).toBe("KYP_MALFORMED");
  });

  it("covers the x402 extension shapes the package emits", () => {
    const extension = ajv.addSchema(verdictSchema, "kyp-verdict-0.schema.json").compile(file("kyp-x402-extension-0.schema.json"));
    expect(extension(kypRequirementExtension({ required: true, minLevel: 0, evaluators: ["key"] }).info)).toBe(true);
    expect(extension(kypVerdictExtension(vectors.cases[0]!.verdict as Verdict).info)).toBe(true);
    expect(extension({ required: true, minLevel: 0, evaluators: [] })).toBe(false);
    expect(extension({ verdict: { body: {}, hash: "x", signature: "y" } })).toBe(false);
  });
});
