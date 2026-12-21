/**
 * Runs the conformance vectors (`/vectors/kyp-verdict-0.json`) against a verifier.
 *
 *   node scripts/conformance.ts                     the reference verifier of this package
 *   node scripts/conformance.ts --cmd "<command>"   any other implementation, in any language
 *
 * With `--cmd`, the command is started once per vector. It reads one JSON
 * request on stdin and writes one JSON answer on stdout:
 *
 *   { "kind": "canonicalize", "input": <any JSON> }
 *     -> { "canonical": "<RFC 8785 text>", "sha256": "<lowercase hex>" }
 *
 *   { "kind": "verify", "verdict": <any JSON>, "context": { "now", "trustedKeys", "payment",
 *     "minLevel"?, "offer"?, "settledIds"? } }
 *     -> { "ok": true, "decision": "allow" | "hold", "destination": "<account>" }
 *     or { "ok": false, "code": "KYP_…" }
 *
 * `context.now` is the time to verify at, and `settledIds` the verdict ids that
 * have already settled. `scripts/conformance-adapter.ts` is that command for
 * this package, and a template for others.
 *
 * Exit code 0 when every vector passes, 1 otherwise.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { canonicalize, sha256Hex, verifyVerdict, type PresentedPayment } from "../src/index.ts";

export const VECTORS_PATH = fileURLToPath(new URL("../../../vectors/kyp-verdict-0.json", import.meta.url));

export interface VerifyContext {
  now: string;
  trustedKeys: string[];
  payment: PresentedPayment;
  minLevel?: 0 | 1 | 2;
  offer?: string;
  settledIds?: string[];
}
export type VerifyAnswer = { ok: true; decision: string; destination: string } | { ok: false; code: string };
export type ConformanceRequest = { kind: "canonicalize"; input: unknown } | { kind: "verify"; verdict: unknown; context: VerifyContext };

/** The implementation under test: one request in, one answer out. */
export type Implementation = (request: ConformanceRequest) => Promise<unknown>;

interface VectorFile {
  canonicalization: { input: unknown; canonical: string; sha256: string }[];
  cases: { name: string; verdict: unknown; context: VerifyContext; expect: { ok: boolean; code?: string; decision?: string; destination?: string } }[];
}

export interface ConformanceResult {
  name: string;
  pass: boolean;
  expected: string;
  got: string;
}

/** The reference verifier, answering the same requests an external command gets. */
export const reference: Implementation = async (request) => {
  if (request.kind === "canonicalize") {
    const canonical = canonicalize(request.input);
    return { canonical, sha256: await sha256Hex(canonical) };
  }
  const { context } = request;
  const result = await verifyVerdict(request.verdict, {
    now: new Date(context.now),
    trustedKeys: context.trustedKeys,
    payment: context.payment,
    ...(context.minLevel !== undefined && { minLevel: context.minLevel }),
    ...(context.offer !== undefined && { offer: context.offer }),
    hasSettled: (id) => context.settledIds?.includes(id) ?? false,
  });
  return result.ok ? { ok: true, decision: result.decision, destination: result.destination } : { ok: false, code: result.error.code };
};

/** An implementation behind a command: started once per request, JSON on stdin and stdout. */
export function command(line: string): Implementation {
  return async (request) => {
    const run = spawnSync(line, { shell: true, input: JSON.stringify(request), encoding: "utf8", timeout: 30_000 });
    // A command that exits before reading its input makes the write fail with EPIPE.
    // That is not the failure to report: its exit status and output are.
    const closedEarly = (run.error as NodeJS.ErrnoException | undefined)?.code === "EPIPE" && run.status !== null;
    if (run.error && !closedEarly) return { error: run.error.message };
    if (run.status !== 0) return { error: `exit ${run.status}: ${run.stderr.trim().slice(0, 200)}` };
    try {
      return JSON.parse(run.stdout) as unknown;
    } catch {
      return { error: `not JSON: ${run.stdout.trim().slice(0, 200)}` };
    }
  };
}

const show = (value: unknown): string => JSON.stringify(value) ?? "nothing";

/** Runs every vector through `implementation` and says which ones it got right. */
export async function runConformance(implementation: Implementation, path: string = VECTORS_PATH): Promise<ConformanceResult[]> {
  const vectors = JSON.parse(readFileSync(path, "utf8")) as VectorFile;
  const results: ConformanceResult[] = [];
  for (const [index, c] of vectors.canonicalization.entries()) {
    const got = (await implementation({ kind: "canonicalize", input: c.input })) as Record<string, unknown> | null;
    const pass = got?.canonical === c.canonical && got?.sha256 === c.sha256;
    results.push({ name: `canonicalization ${index + 1}`, pass, expected: show({ canonical: c.canonical, sha256: c.sha256 }), got: show(got) });
  }
  for (const c of vectors.cases) {
    const got = (await implementation({ kind: "verify", verdict: c.verdict, context: c.context })) as Record<string, unknown> | null;
    const pass = c.expect.ok
      ? got?.ok === true && got.decision === c.expect.decision && got.destination === c.expect.destination
      : got?.ok === false && got.code === c.expect.code;
    results.push({ name: c.name, pass, expected: show(c.expect), got: show(got) });
  }
  return results;
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  const at = args.indexOf("--cmd");
  const line = at === -1 ? undefined : args[at + 1];
  if (at !== -1 && !line) {
    console.error(JSON.stringify({ code: "USAGE", message: "--cmd needs the command to run", hint: 'node scripts/conformance.ts --cmd "python verify.py"' }));
    process.exit(2);
  }
  const results = await runConformance(line ? command(line) : reference);
  for (const r of results) {
    console.log(`${r.pass ? "pass" : "FAIL"}  ${r.name}`);
    if (!r.pass) console.log(`      expected ${r.expected}\n      got      ${r.got}`);
  }
  const failed = results.filter((r) => !r.pass).length;
  console.log(`\n${results.length - failed} of ${results.length} vectors pass (${line ? line : "reference verifier"})`);
  process.exit(failed === 0 ? 0 : 1);
}
