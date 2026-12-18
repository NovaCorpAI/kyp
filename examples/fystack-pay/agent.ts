/**
 * The agent's side: it holds the Fystack credential, and before every payment
 * it asks the evaluator and checks the answer itself.
 *
 * The check is the same one a store or a wallet would run (`verifyVerdict`):
 * right evaluator, right signature, not expired, and for this exact payment.
 * Only an `allow` reaches Fystack.
 *
 * What this does not give: the wallet itself does not know about KYP. An agent
 * that skipped this function could still call Fystack. `gate-demo.ts` closes
 * that by taking the credential away from the agent (`apps/fystack-gate`).
 */
import { verifyVerdict, type PresentedPayment } from "kyp-protocol";
import { requestWithdrawal, toDecimal, type FystackConfig, type Withdrawal } from "@kyp/fystack-gate";

export interface PayConfig {
  fystack: FystackConfig;
  walletId: string;
  /** Fystack's id of the asset, and the same asset as KYP names it. */
  assetId: string;
  asset: { id: string; decimals: number };
  network: string;
  /** The wallet's own address on that network. */
  payer: string;
  evaluatorUrl: string;
  /** Base64 public keys of the evaluators the owner chose. Configured, never taken from a verdict. */
  trustedKeys: readonly string[];
}

export type PayResult =
  | { paid: true; verdict: string; withdrawal: Withdrawal }
  | { paid: false; code: string; message: string; hint?: string; verdict?: string };

export async function pay(config: PayConfig, to: string, units: bigint): Promise<PayResult> {
  const payment: PresentedPayment = {
    payer: `${config.network}:${config.payer}`,
    payee: `${config.network}:${to}`,
    amount: { value: units.toString(), asset: config.asset.id, decimals: config.asset.decimals },
    rail: { protocol: "stellar", network: config.network },
  };
  let answer: { verdict?: unknown; error?: { code: string; message: string; hint?: string } };
  try {
    const response = await fetch(`${config.evaluatorUrl}/check`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payment) });
    answer = (await response.json()) as typeof answer;
  } catch {
    // No answer is not an allow.
    return { paid: false, code: "EVALUATOR_UNREACHABLE", message: "the evaluator did not answer", hint: "nothing was paid; try again when it is back" };
  }
  if (answer.error) return { paid: false, ...answer.error };

  const checked = await verifyVerdict(answer.verdict, { trustedKeys: config.trustedKeys, payment });
  const hash = (answer.verdict as { hash?: string } | undefined)?.hash;
  if (!checked.ok) return { paid: false, ...checked.error, ...(hash && { verdict: hash }) };
  if (checked.decision !== "allow") {
    return { paid: false, code: "KYP_HOLD_ESCROW_UNSUPPORTED", message: "the verdict routes the payment to an escrow", hint: "this example pays only on allow", verdict: checked.verdict.hash };
  }
  const withdrawal = await requestWithdrawal(config.fystack, {
    walletId: config.walletId,
    assetId: config.assetId,
    amount: toDecimal(units, config.asset.decimals),
    recipient: to,
    // One verdict, one payment: a retry with the same verdict cannot pay twice.
    idempotency: checked.verdict.hash,
  });
  return { paid: true, verdict: checked.verdict.hash, withdrawal };
}
