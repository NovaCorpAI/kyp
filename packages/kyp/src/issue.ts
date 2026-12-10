import { hashBody, signHash } from "./crypto.ts";
import { KypIssueError } from "./errors.ts";
import type { Verdict, VerdictBody } from "./types.ts";
import { validateBody } from "./validate.ts";

/**
 * Hashes and signs a verdict body with the evaluator's 32 byte Ed25519 seed.
 * Refuses to sign a body that a verifier would reject as malformed.
 *
 * The evaluator must run where the agent's model cannot execute code: a key
 * the model can reach makes every verdict meaningless (spec 9).
 */
export async function signVerdict(body: VerdictBody, seed: Uint8Array): Promise<Verdict> {
  const problem = validateBody(body);
  if (problem) throw new KypIssueError(problem);
  const hash = await hashBody(body);
  return { body, hash, signature: await signHash(hash, seed) };
}

/** A fresh verdict id: 128 bits of entropy, base64url. */
export function newVerdictId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
