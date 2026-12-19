/**
 * Builds the conformance vectors in /vectors. Every implementation of KYP, in
 * any language, must produce the expected result for each case.
 *
 * The evaluator keys are derived from public strings, so anyone can rebuild
 * the file byte for byte. They are test keys: never trust them anywhere.
 */
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  canonicalize,
  hashBody,
  publicKeyFromSeed,
  sha256Hex,
  signVerdict,
  type Amount,
  type PresentedPayment,
  type Verdict,
  type VerdictBody,
} from "../src/index.ts";
import { signHash } from "../src/crypto.ts";

const hexToBytes = (hex: string): Uint8Array =>
  Uint8Array.from(hex.match(/../g) ?? [], (b) => parseInt(b, 16));

interface Case {
  name: string;
  description: string;
  verdict: unknown;
  context: {
    now: string;
    trustedKeys: string[];
    payment: PresentedPayment;
    minLevel?: 0 | 1 | 2;
    offer?: string;
    settledIds?: string[];
  };
  expect: { ok: true; decision: "allow" | "hold"; destination: string } | { ok: false; code: string };
}

export async function buildVectors(): Promise<unknown> {
  const seedHex = await sha256Hex("kyp-verdict-0 test evaluator 1");
  const otherSeedHex = await sha256Hex("kyp-verdict-0 test evaluator 2");
  const seed = hexToBytes(seedHex);
  const otherSeed = hexToBytes(otherSeedHex);
  const key = await publicKeyFromSeed(seed);
  const otherKey = await publicKeyFromSeed(otherSeed);

  // Synthetic accounts: well formed for reading, not real.
  const PAYER = "stellar:pubnet:CPAYERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
  const PAYEE = "stellar:pubnet:GPAYEEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
  const ESCROW = "stellar:pubnet:CESCROWAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
  const USDC = "stellar:pubnet/sep41:CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75";
  const amount: Amount = { value: "12500000", asset: USDC, decimals: 7 };
  const rail = { protocol: "x402", network: "stellar:pubnet" };
  const offer = '{"x402Version":2,"accepts":[{"scheme":"exact","amount":"12500000"}]}';
  const offerHash = await sha256Hex(offer);
  const policyHash = await sha256Hex("test operator policy");
  const now = "2026-12-10T15:05:00Z";

  const base: VerdictBody = {
    v: "kyp-verdict-0",
    id: "AAAAAAAAAAAAAAAAAAAAAA",
    issuedAt: "2026-12-10T15:00:00Z",
    expiresAt: "2026-12-10T15:10:00Z",
    decision: "allow",
    level: 0,
    checks: [
      { type: "policy.limits", result: "pass" },
      { type: "policy.payee", result: "pass" },
      { type: "offer.match", result: "pass" },
    ],
    evaluator: { id: "https://evaluator.example", alg: "ed25519", key },
    payer: PAYER,
    payee: { account: PAYEE, domain: "store.example" },
    amount,
    rail,
    policyHash,
    offerHash,
  };
  const payment: PresentedPayment = { payer: PAYER, payee: PAYEE, amount, rail };
  const ctx = { now, trustedKeys: [key], payment };
  const id = (n: number): string => `AAAAAAAAAAAAAAAAAAAAA${"ABCDEFGHIJKLMNOPQRSTUVWXYZ"[n]}`;
  /** Signs any body, valid or not, the way a careless or hostile issuer could. */
  const rawSign = async (body: unknown, withSeed = seed): Promise<Verdict> => {
    const hash = await hashBody(body);
    return { body: body as VerdictBody, hash, signature: await signHash(hash, withSeed) };
  };

  const allow = await signVerdict(base, seed);
  const cases: Case[] = [];
  const add = (c: Case): void => void cases.push(c);

  add({
    name: "allow-valid",
    description: "A level 0 allow for exactly the payment presented.",
    verdict: allow,
    context: { ...ctx, offer },
    expect: { ok: true, decision: "allow", destination: PAYEE },
  });
  add({
    name: "allow-key-order-irrelevant",
    description: "Same verdict with body members in another order: canonical JSON makes the order irrelevant.",
    verdict: { signature: allow.signature, hash: allow.hash, body: Object.fromEntries(Object.entries(base).reverse()) },
    context: ctx,
    expect: { ok: true, decision: "allow", destination: PAYEE },
  });
  add({
    name: "tampered-amount",
    description: "The amount in the body was raised after signing. The hash no longer matches.",
    verdict: { ...allow, body: { ...base, amount: { ...amount, value: "99900000" } } },
    context: ctx,
    expect: { ok: false, code: "KYP_HASH_MISMATCH" },
  });
  const tampered = { ...base, payee: { account: ESCROW } };
  add({
    name: "tampered-rehashed",
    description: "Payee replaced and hash recomputed by the attacker, signature left as it was.",
    verdict: { body: tampered, hash: await hashBody(tampered), signature: allow.signature },
    context: { ...ctx, payment: { ...payment, payee: ESCROW } },
    expect: { ok: false, code: "KYP_BAD_SIGNATURE" },
  });
  add({
    name: "untrusted-evaluator",
    description: "Correctly signed by a key the relying party does not trust. Carrying a key grants no trust.",
    verdict: await signVerdict({ ...base, id: id(1), evaluator: { ...base.evaluator, key: otherKey } }, otherSeed),
    context: ctx,
    expect: { ok: false, code: "KYP_UNTRUSTED_EVALUATOR" },
  });
  add({
    name: "claims-trusted-key-signed-by-other",
    description: "Names a trusted key but was signed with a different one.",
    verdict: await rawSign({ ...base, id: id(2) }, otherSeed),
    context: ctx,
    expect: { ok: false, code: "KYP_BAD_SIGNATURE" },
  });
  add({
    name: "expired",
    description: "Presented exactly 60 seconds after expiresAt: the skew ends there, and the verdict has expired.",
    verdict: allow,
    context: { ...ctx, now: "2026-12-10T15:11:00Z" },
    expect: { ok: false, code: "KYP_EXPIRED" },
  });
  add({
    name: "within-clock-skew",
    description: "Presented 59 seconds after expiresAt: inside the allowed skew.",
    verdict: allow,
    context: { ...ctx, now: "2026-12-10T15:10:59Z" },
    expect: { ok: true, decision: "allow", destination: PAYEE },
  });
  add({
    name: "issued-in-the-future",
    description: "issuedAt is more than 60 seconds ahead of the verifier's clock.",
    verdict: allow,
    context: { ...ctx, now: "2026-12-10T14:58:00Z" },
    expect: { ok: false, code: "KYP_NOT_YET_VALID" },
  });
  add({
    name: "wrong-payee",
    description: "A valid allow replayed for another payee. A verdict is not a bearer token.",
    verdict: allow,
    context: { ...ctx, payment: { ...payment, payee: ESCROW } },
    expect: { ok: false, code: "KYP_PAYMENT_MISMATCH" },
  });
  add({
    name: "wrong-payer",
    description: "A valid allow presented by another payer.",
    verdict: allow,
    context: { ...ctx, payment: { ...payment, payer: ESCROW } },
    expect: { ok: false, code: "KYP_PAYMENT_MISMATCH" },
  });
  add({
    name: "higher-amount",
    description: "The payment is for more than the verdict approved.",
    verdict: allow,
    context: { ...ctx, payment: { ...payment, amount: { ...amount, value: "12500001" } } },
    expect: { ok: false, code: "KYP_PAYMENT_MISMATCH" },
  });
  add({
    name: "wrong-decimals",
    description: "Same digits, other decimals (USDC is 7 on Stellar, 6 on EVM). No conversion by rounding.",
    verdict: allow,
    context: { ...ctx, payment: { ...payment, amount: { ...amount, decimals: 6 } } },
    expect: { ok: false, code: "KYP_PAYMENT_MISMATCH" },
  });
  add({
    name: "wrong-network",
    description: "A verdict for mainnet presented on testnet.",
    verdict: allow,
    context: { ...ctx, payment: { ...payment, rail: { ...rail, network: "stellar:testnet" } } },
    expect: { ok: false, code: "KYP_PAYMENT_MISMATCH" },
  });
  add({
    name: "offer-changed",
    description: "The store changed the price between quote and payment: the offer no longer hashes to offerHash.",
    verdict: allow,
    context: { ...ctx, offer: offer.replace("12500000", "99900000") },
    expect: { ok: false, code: "KYP_OFFER_MISMATCH" },
  });
  const { offerHash: _omit, ...noOfferBody } = base;
  add({
    name: "offer-held-but-not-bound",
    description: "The relying party holds a signed offer and the verdict carries no offerHash.",
    verdict: await signVerdict(
      { ...noOfferBody, id: id(3), checks: [{ type: "policy.limits", result: "pass" }] },
      seed,
    ),
    context: { ...ctx, offer },
    expect: { ok: false, code: "KYP_OFFER_MISMATCH" },
  });
  add({
    name: "level-too-low",
    description: "The relying party requires level 1 and the verdict reached level 0.",
    verdict: allow,
    context: { ...ctx, minLevel: 1 },
    expect: { ok: false, code: "KYP_LEVEL_TOO_LOW" },
  });
  add({
    name: "level-1-accepted",
    description: "A level 1 verdict with payee.verify satisfies a minimum of 1.",
    verdict: await signVerdict(
      { ...base, id: id(4), level: 1, checks: [...base.checks, { type: "payee.verify", result: "pass" }] },
      seed,
    ),
    context: { ...ctx, minLevel: 1 },
    expect: { ok: true, decision: "allow", destination: PAYEE },
  });
  add({
    name: "block",
    description: "A block is evidence, never an authorization.",
    verdict: await signVerdict(
      {
        ...base,
        id: id(5),
        decision: "block",
        checks: [
          { type: "policy.limits", result: "pass" },
          { type: "offer.match", result: "fail", code: "OFFER_AMOUNT_CHANGED" },
        ],
      },
      seed,
    ),
    context: ctx,
    expect: { ok: false, code: "KYP_BLOCKED" },
  });
  const holdEscrow = await signVerdict(
    {
      ...base,
      id: id(6),
      decision: "hold",
      checks: [
        { type: "policy.limits", result: "pass" },
        { type: "policy.payee", result: "flag", code: "NEW_PAYEE" },
        { type: "offer.match", result: "pass" },
      ],
      hold: { route: "escrow", ref: "escrow-0001", account: ESCROW },
    },
    seed,
  );
  add({
    name: "hold-escrow-to-escrow",
    description: "Held with escrow: the funds may move to the escrow account.",
    verdict: holdEscrow,
    context: { ...ctx, payment: { ...payment, payee: ESCROW } },
    expect: { ok: true, decision: "hold", destination: ESCROW },
  });
  add({
    name: "hold-escrow-to-payee",
    description: "Held with escrow: paying the payee directly is refused.",
    verdict: holdEscrow,
    context: ctx,
    expect: { ok: false, code: "KYP_PAYMENT_MISMATCH" },
  });
  add({
    name: "hold-human",
    description: "Held for human approval: nothing moves until a superseding allow exists.",
    verdict: await signVerdict(
      {
        ...base,
        id: id(7),
        decision: "hold",
        checks: [{ type: "policy.limits", result: "flag", code: "ABOVE_REVIEW_THRESHOLD" }, base.checks[2]!],
        hold: { route: "human", ref: "approval-0001" },
      },
      seed,
    ),
    context: ctx,
    expect: { ok: false, code: "KYP_HOLD_PENDING" },
  });
  const blocked = await signVerdict(
    {
      ...base,
      id: id(8),
      decision: "block",
      checks: [{ type: "policy.limits", result: "fail", code: "OVER_LIMIT" }, base.checks[2]!],
    },
    seed,
  );
  add({
    name: "block-for-another-payment",
    description: "A block shown with a payment it does not describe is still reported as a block (6, step 5).",
    verdict: blocked,
    context: { ...ctx, payment: { ...payment, payee: ESCROW } },
    expect: { ok: false, code: "KYP_BLOCKED" },
  });
  add({
    name: "block-below-minimum-level",
    description: "A block below the relying party's minimum level is still reported as a block.",
    verdict: blocked,
    context: { ...ctx, minLevel: 2 },
    expect: { ok: false, code: "KYP_BLOCKED" },
  });
  add({
    name: "hold-human-for-another-payment",
    description: "A hold waiting for a human authorizes nothing, whatever payment it is shown with.",
    verdict: await signVerdict(
      {
        ...base,
        id: id(9),
        decision: "hold",
        checks: [{ type: "policy.limits", result: "flag", code: "ABOVE_REVIEW_THRESHOLD" }, base.checks[2]!],
        hold: { route: "human", ref: "approval-0002" },
      },
      seed,
    ),
    context: { ...ctx, payment: { ...payment, payee: ESCROW } },
    expect: { ok: false, code: "KYP_HOLD_PENDING" },
  });
  add({
    name: "replayed",
    description: "The verdict id has already settled a payment.",
    verdict: allow,
    context: { ...ctx, settledIds: [base.id] },
    expect: { ok: false, code: "KYP_REPLAYED" },
  });
  add({
    name: "unsupported-version",
    description: "A correctly signed verdict of a version this verifier does not implement.",
    verdict: await rawSign({ ...base, v: "kyp-verdict-9" }),
    context: ctx,
    expect: { ok: false, code: "KYP_UNSUPPORTED_VERSION" },
  });
  add({
    name: "allow-with-failed-check",
    description: "Signed allow that lists a failed check. Tighten only: a verifier rejects it.",
    verdict: await rawSign({
      ...base,
      checks: [{ type: "policy.limits", result: "fail", code: "OVER_LIMIT" }, base.checks[2]],
    }),
    context: ctx,
    expect: { ok: false, code: "KYP_INCONSISTENT" },
  });
  add({
    name: "level-2-without-intent-check",
    description: "Claims level 2 without an intent.match check.",
    verdict: await rawSign({
      ...base,
      level: 2,
      checks: [...base.checks, { type: "payee.verify", result: "pass" }],
    }),
    context: ctx,
    expect: { ok: false, code: "KYP_INCONSISTENT" },
  });
  add({
    name: "float-amount",
    description: "Amount given as a JSON number. Amounts are decimal strings of integers.",
    verdict: { ...allow, body: { ...base, amount: { ...amount, value: 1.25 } } },
    context: ctx,
    expect: { ok: false, code: "KYP_MALFORMED" },
  });
  add({
    name: "empty-checks",
    description: "A verdict that lists no checks says nothing and is rejected.",
    verdict: await rawSign({ ...noOfferBody, checks: [] }),
    context: ctx,
    expect: { ok: false, code: "KYP_MALFORMED" },
  });
  add({
    name: "expires-not-after-issued",
    description: "expiresAt equal to issuedAt: a verdict with no validity window is not a verdict.",
    verdict: await rawSign({ ...base, id: id(10), expiresAt: base.issuedAt }),
    context: ctx,
    expect: { ok: false, code: "KYP_MALFORMED" },
  });
  add({
    name: "duplicate-check-type",
    description: "The same check type listed twice: which result counts would be the reader's guess.",
    verdict: await rawSign({ ...base, id: id(11), checks: [...base.checks, { type: "policy.limits", result: "pass" }] }),
    context: ctx,
    expect: { ok: false, code: "KYP_MALFORMED" },
  });
  add({
    name: "impossible-date",
    description: "issuedAt on 30 February. Well formed text, but not a moment in time.",
    verdict: await rawSign({ ...base, id: id(12), issuedAt: "2026-02-30T15:00:00Z", expiresAt: "2026-03-02T15:10:00Z" }),
    context: { ...ctx, now: "2026-03-02T15:05:00Z" },
    expect: { ok: false, code: "KYP_MALFORMED" },
  });
  add({
    name: "missing-verdict",
    description: "No verdict at all. An absent verdict is not an allow.",
    verdict: null,
    context: ctx,
    expect: { ok: false, code: "KYP_MALFORMED" },
  });

  const canonical = [
    { input: { b: 1, a: "x" }, description: "members sorted, no whitespace" },
    { input: { a: { z: [3, 2, 1], y: true }, "": "empty key" }, description: "nested; arrays keep order" },
    { input: { "€": "euro", "\r": "cr", é: "e acute", A: "upper" }, description: "sorted by UTF-16 code units" },
    { input: { text: 'quote " backslash \\ newline \n tab \t unit \u001f' }, description: "string escaping" },
  ];

  return {
    format: "kyp-vectors-0",
    spec: "kyp-verdict-0",
    warning: "Test keys derived from public strings. Never trust them outside these vectors.",
    keys: {
      evaluator1: { seedDerivation: 'sha256("kyp-verdict-0 test evaluator 1")', seedHex, publicKey: key },
      evaluator2: { seedDerivation: 'sha256("kyp-verdict-0 test evaluator 2")', seedHex: otherSeedHex, publicKey: otherKey },
    },
    canonicalization: await Promise.all(
      canonical.map(async (c) => ({ ...c, canonical: canonicalize(c.input), sha256: await sha256Hex(canonicalize(c.input)) })),
    ),
    cases,
  };
}

export const VECTORS_PATH = fileURLToPath(new URL("../../../vectors/kyp-verdict-0.json", import.meta.url));

if (import.meta.main) {
  const vectors = await buildVectors();
  writeFileSync(VECTORS_PATH, `${JSON.stringify(vectors, null, 2)}\n`);
  console.log(`wrote ${VECTORS_PATH}`);
}
