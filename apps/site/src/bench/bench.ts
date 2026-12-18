/**
 * The test bench of the "connected pieces" section. Each button asks
 * `/api/probe` to question the network about one piece and prints what came
 * back under its row. Verdicts are checked here, in the visitor's browser, with
 * the same verifier a store or a wallet would run.
 */
import { verifyVerdict, type PresentedPayment } from "../../../../packages/kyp/src/index.ts";

interface Step {
  ask: string;
  got: string;
  ok: boolean;
}
interface Text {
  run: string;
  again: string;
  running: string;
  summary: string;
  unreachable: string;
  askEvaluator: string;
  verifyHere: string;
  verified: string;
  refusedAsExpected: string;
  tamper: string;
  tamperRefused: string;
  tamperAccepted: string;
}

const text = JSON.parse(document.getElementById("kyp-bench")!.textContent!) as Text;
const table = document.querySelector<HTMLTableElement>(".proofs")!;
const summary = document.getElementById("bench-sum")!;
const all = document.getElementById("bench-all") as HTMLButtonElement;
const results = new Map<string, boolean>();

const clock = (): string => new Date().toLocaleTimeString("en-GB", { hour12: false });
const short = (value: string): string => (value.length > 16 ? `${value.slice(0, 8)}…${value.slice(-4)}` : value);

/** The log under a row, created the first time that row runs. */
function logOf(row: HTMLTableRowElement): HTMLElement {
  const next = row.nextElementSibling;
  if (next instanceof HTMLTableRowElement && next.classList.contains("out")) return next.querySelector(".log")!;
  const out = table.ownerDocument.createElement("tr");
  out.className = "out";
  const cell = out.insertCell();
  cell.colSpan = 4;
  const log = document.createElement("div");
  log.className = "log";
  log.setAttribute("role", "log");
  cell.append(log);
  row.after(out);
  return log;
}

function print(log: HTMLElement, step: Step): void {
  const line = document.createElement("div");
  line.className = `line ${step.ok ? "ok" : "bad"}`;
  const time = document.createElement("time");
  time.textContent = clock();
  const mark = document.createElement("b");
  mark.textContent = step.ok ? "✓" : "✗";
  const ask = document.createElement("span");
  ask.className = "q";
  ask.textContent = step.ask;
  const got = document.createElement("span");
  got.className = "a";
  got.textContent = step.got;
  line.append(time, mark, ask, got);
  log.append(line);
}

async function probe(body: Record<string, unknown>): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetch("/api/probe", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  } catch {
    throw new Error(text.unreachable);
  }
  const answer = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) throw new Error(typeof answer.code === "string" ? `${answer.code}: ${String(answer.message)}. ${String(answer.hint)}` : text.unreachable);
  return answer;
}

/** One network check: the steps come from the server, each naming the public endpoint it asked. */
async function check(id: string): Promise<Step[]> {
  const answer = await probe({ op: "check", id });
  return answer.steps as Step[];
}

/** One verdict: issued by the evaluator, then verified and tampered with here. */
async function verdict(name: string, log: HTMLElement): Promise<boolean> {
  const started = performance.now();
  const answer = await probe({ op: "verdict", case: name });
  const signed = answer.verdict as { hash: string; body: { decision: string; checks: { type: string; result: string; code?: string }[]; amount: { value: string } } };
  const payment = answer.payment as PresentedPayment;
  const key = String(answer.key);
  const decision = signed.body.decision;
  print(log, {
    ask: `${text.askEvaluator} (${Math.round(performance.now() - started)} ms)`,
    got: `${decision}  ·  ${signed.body.checks.map((c) => `${c.type} ${c.result}${c.code ? ` ${c.code}` : ""}`).join(", ")}  ·  hash ${short(signed.hash)}`,
    ok: decision === name,
  });

  const checked = await verifyVerdict(signed, { trustedKeys: [key], payment });
  const verified = checked.ok
    ? { ok: decision === "allow", got: `${text.verified}: ${checked.decision}, ${short(checked.destination.split(":").pop() ?? "")}` }
    : { ok: decision !== "allow", got: `${text.refusedAsExpected}: ${checked.error.code} (${checked.error.message})` };
  print(log, { ask: text.verifyHere, ...verified });

  // The same verdict with ten times the amount: the signature no longer covers it.
  const edited = { ...signed, body: { ...signed.body, amount: { ...signed.body.amount, value: `${signed.body.amount.value}0` } } };
  const forged = await verifyVerdict(edited, { trustedKeys: [key], payment: { ...payment, amount: { ...payment.amount, value: `${payment.amount.value}0` } } });
  const caught = !forged.ok && forged.error.code === "KYP_HASH_MISMATCH";
  print(log, { ask: text.tamper, got: caught ? `${text.tamperRefused}: KYP_HASH_MISMATCH` : text.tamperAccepted, ok: caught });
  return decision === name && verified.ok && caught;
}

async function run(button: HTMLButtonElement): Promise<void> {
  const row = button.closest("tr")!;
  const log = logOf(row);
  const id = button.dataset.check ?? `verdict:${button.dataset.verdict}`;
  const label = button.dataset.label ?? (button.dataset.label = button.textContent ?? "");
  button.disabled = true;
  button.textContent = text.running;
  let ok = false;
  try {
    if (button.dataset.check) {
      const steps = await check(button.dataset.check);
      steps.forEach((step) => print(log, step));
      ok = steps.every((step) => step.ok);
    } else {
      ok = await verdict(button.dataset.verdict!, log);
    }
  } catch (error) {
    print(log, { ask: "POST /api/probe", got: (error as Error).message, ok: false });
  }
  results.set(id, ok);
  button.dataset.state = ok ? "ok" : "bad";
  button.textContent = button.dataset.verdict ? label : text.again;
  button.disabled = false;
  log.scrollTop = log.scrollHeight;
  const passed = [...results.values()].filter(Boolean).length;
  summary.textContent = text.summary.replace("{ok}", String(passed)).replace("{n}", String(results.size));
}

const buttons = Array.from(table.querySelectorAll<HTMLButtonElement>("button.run"));
buttons.forEach((button) => button.addEventListener("click", () => void run(button)));
all.addEventListener("click", () => {
  void (async () => {
    all.disabled = true;
    // One after another: the visitor can read each answer as it arrives.
    for (const button of buttons) await run(button);
    all.disabled = false;
  })();
});
