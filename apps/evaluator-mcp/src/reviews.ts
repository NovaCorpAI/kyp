/**
 * Payments held for a person (spec 4.2, `hold` with `route: "human"`).
 *
 * The evaluator records each hold. The account's owner approves or rejects it
 * through a door the agent does not have: the command line of the machine the
 * evaluator runs on, never an MCP tool. The agent then asks again with the
 * hold's `ref` and gets the verdict that supersedes it.
 *
 * An approval covers one payment: it is spent the moment the evaluator issues
 * the `allow`.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { PaymentRequest } from "./policy.ts";

export type ReviewStatus = "pending" | "approved" | "rejected" | "used";

export interface Review extends PaymentRequest {
  /** The `hold.ref` of the verdict that opened this review. */
  ref: string;
  /** Hash of that hold verdict: what the resolving verdict supersedes. */
  hold: string;
  status: ReviewStatus;
  openedAt: string;
  decidedAt?: string;
}

/** Where reviews are kept. Calls are synchronous so that spending an approval cannot interleave. */
export interface ReviewStore {
  get(ref: string): Review | undefined;
  put(review: Review): void;
  list(): Review[];
}

export type ReviewErrorCode = "REVIEW_UNKNOWN" | "REVIEW_NOT_PENDING";

export class ReviewError extends Error {
  readonly code: ReviewErrorCode;
  readonly hint: string;
  constructor(code: ReviewErrorCode, message: string, hint: string) {
    super(message);
    this.name = "ReviewError";
    this.code = code;
    this.hint = hint;
  }
}

/** Reviews in memory: for tests, and lost when the process ends. */
export function memoryReviews(): ReviewStore {
  const reviews = new Map<string, Review>();
  return {
    get: (ref) => reviews.get(ref),
    put: (review) => void reviews.set(review.ref, review),
    list: () => [...reviews.values()],
  };
}

/**
 * Reviews in one JSON file, read on every call so that the owner's command
 * and the running evaluator see each other's writes.
 */
export function fileReviews(path: string): ReviewStore {
  const read = (): Review[] => (existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Review[]) : []);
  return {
    get: (ref) => read().find((r) => r.ref === ref),
    put: (review) => {
      const rest = read().filter((r) => r.ref !== review.ref);
      const next = `${path}.${process.pid}.tmp`;
      writeFileSync(next, `${JSON.stringify([...rest, review], null, 2)}\n`, { mode: 0o600 });
      renameSync(next, path);
    },
    list: read,
  };
}

/** The owner's decision on a pending review. */
export function decide(store: ReviewStore, ref: string, status: "approved" | "rejected", now: Date = new Date()): Review {
  const review = store.get(ref);
  if (!review) throw new ReviewError("REVIEW_UNKNOWN", `no review with ref ${ref}`, "list the pending reviews first");
  if (review.status !== "pending") throw new ReviewError("REVIEW_NOT_PENDING", `this review is already ${review.status}`, "a decision is made once");
  const decided: Review = { ...review, status, decidedAt: now.toISOString() };
  store.put(decided);
  return decided;
}

/** True when the review is about exactly this payment. */
export const samePayment = (review: Review, asked: PaymentRequest): boolean =>
  review.payer === asked.payer &&
  review.payee === asked.payee &&
  review.amount.value === asked.amount.value &&
  review.amount.asset === asked.amount.asset &&
  review.amount.decimals === asked.amount.decimals &&
  review.rail.protocol === asked.rail.protocol &&
  review.rail.network === asked.rail.network;
