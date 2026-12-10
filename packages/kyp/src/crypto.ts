/**
 * Hashing and signatures through WebCrypto only (Node >= 22, browsers,
 * workers). No cryptography is implemented here.
 */
import { canonicalize } from "./canonical.ts";
import { KYP_VERDICT_VERSION } from "./types.ts";

const encoder = new TextEncoder();
// PKCS#8 header of an Ed25519 private key; the 32 byte seed follows.
const PKCS8_ED25519_PREFIX = Uint8Array.from([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]);

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

/** Strict base64 (standard alphabet, padded). Returns `undefined` when malformed. */
export function fromBase64(text: string): Uint8Array<ArrayBuffer> | undefined {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(text)) {
    return undefined;
  }
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Lowercase hex SHA-256 of a string (as UTF-8) or of raw bytes. */
export async function sha256Hex(data: string | Uint8Array<ArrayBuffer>): Promise<string> {
  const bytes = typeof data === "string" ? encoder.encode(data) : data;
  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}

/** `hash = sha256(JCS(body))`, lowercase hex. */
export function hashBody(body: unknown): Promise<string> {
  return sha256Hex(canonicalize(body));
}

/** The exact bytes an evaluator signs: version tag, line feed, hash. */
export function signingPayload(hash: string): Uint8Array<ArrayBuffer> {
  return encoder.encode(`${KYP_VERDICT_VERSION}\n${hash}`);
}

/** Signs a verdict hash with a 32 byte Ed25519 seed. Returns the base64 signature. */
export async function signHash(hash: string, seed: Uint8Array): Promise<string> {
  if (seed.length !== 32) throw new TypeError("an Ed25519 seed is 32 bytes");
  const pkcs8 = new Uint8Array(PKCS8_ED25519_PREFIX.length + 32);
  pkcs8.set(PKCS8_ED25519_PREFIX);
  pkcs8.set(seed, PKCS8_ED25519_PREFIX.length);
  const key = await crypto.subtle.importKey("pkcs8", pkcs8, "Ed25519", false, ["sign"]);
  return toBase64(new Uint8Array(await crypto.subtle.sign("Ed25519", key, signingPayload(hash))));
}

/** Verifies a base64 signature over a verdict hash. Never throws on bad input. */
export async function verifyHashSignature(
  hash: string,
  signature: string,
  publicKey: string,
): Promise<boolean> {
  const sig = fromBase64(signature);
  const raw = fromBase64(publicKey);
  if (sig === undefined || raw === undefined || sig.length !== 64 || raw.length !== 32) {
    return false;
  }
  try {
    const key = await crypto.subtle.importKey("raw", raw, "Ed25519", false, ["verify"]);
    return await crypto.subtle.verify("Ed25519", key, sig, signingPayload(hash));
  } catch {
    return false;
  }
}

/** Base64 public key for a 32 byte Ed25519 seed. */
export async function publicKeyFromSeed(seed: Uint8Array): Promise<string> {
  if (seed.length !== 32) throw new TypeError("an Ed25519 seed is 32 bytes");
  const pkcs8 = new Uint8Array(PKCS8_ED25519_PREFIX.length + 32);
  pkcs8.set(PKCS8_ED25519_PREFIX);
  pkcs8.set(seed, PKCS8_ED25519_PREFIX.length);
  const key = await crypto.subtle.importKey("pkcs8", pkcs8, "Ed25519", true, ["sign"]);
  const jwk = await crypto.subtle.exportKey("jwk", key);
  if (typeof jwk.x !== "string") throw new TypeError("could not derive the public key");
  const b64 = jwk.x.replace(/-/g, "+").replace(/_/g, "/");
  return b64 + "=".repeat((4 - (b64.length % 4)) % 4);
}
