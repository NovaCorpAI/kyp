/**
 * The owner's two other doors to a held payment, next to the command line:
 *
 * - a page served on the loopback interface of the machine the evaluator runs
 *   on, where the owner sees what is waiting and approves or rejects it;
 * - a webhook the evaluator calls when it holds a payment, so the owner hears
 *   about it without watching the page.
 *
 * Neither is an MCP tool and neither is reachable through `/mcp`. The page
 * needs a token the evaluator prints when it starts: an agent that can read
 * the evaluator's output or its files already holds the evaluator's key, and
 * no door can help with that (spec 9).
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { decide, ReviewError, type Review, type ReviewStore } from "./reviews.ts";

type Log = (event: Record<string, unknown>) => void;

/** A token for the owner's page: 192 random bits, safe in a URL fragment. */
export const newOwnerToken = (): string => randomBytes(24).toString("base64url");

const digest = (text: string): Buffer => createHash("sha256").update(text).digest();
const sameToken = (given: string, expected: string): boolean => timingSafeEqual(digest(given), digest(expected));

/** Names a browser on this machine uses for the loopback interface. Anything else is a rebinding attempt. */
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
const hostname = (host: string | undefined): string => (host ?? "").replace(/:\d+$/, "");

export interface OwnerConsoleOptions {
  /** What the page must present as `Authorization: Bearer`. */
  token: string;
  now?: () => Date;
  log?: Log;
}

/**
 * Request handler for the owner's page. Serve it on 127.0.0.1 only, on a port
 * of its own: it must not share a listener with `/mcp`.
 *
 *   GET  /                       the page (no data in it)
 *   GET  /reviews                the pending reviews
 *   POST /reviews/<ref>/approve  the owner approves one
 *   POST /reviews/<ref>/reject   the owner rejects one
 */
export function ownerConsole(store: ReviewStore, options: OwnerConsoleOptions): (req: IncomingMessage, res: ServerResponse) => void {
  const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers }).end(JSON.stringify(body));
  };
  const refuse = (res: ServerResponse, status: number, code: string, message: string, hint: string, headers?: Record<string, string>): void =>
    json(res, status, { code, message, hint }, headers);

  return (req, res) => {
    if (!LOOPBACK.has(hostname(req.headers.host))) {
      return refuse(res, 403, "HOST_NOT_LOCAL", "this page answers on the loopback interface only", "open it as http://127.0.0.1 on the machine the evaluator runs on");
    }
    const path = (req.url ?? "/").split("?")[0]!;
    if (path === "/") {
      if (req.method !== "GET") return refuse(res, 405, "METHOD_NOT_ALLOWED", "the page is read with GET", "GET /", { allow: "GET" });
      const nonce = randomBytes(16).toString("base64");
      res
        .writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
          "x-frame-options": "DENY",
          "content-security-policy": `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
        })
        .end(PAGE.replaceAll("{{nonce}}", nonce));
      return;
    }
    const given = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
    if (given === undefined || !sameToken(given, options.token)) {
      return refuse(res, 401, "OWNER_TOKEN_REQUIRED", "this needs the owner's token", "open the address the evaluator printed when it started", { "www-authenticate": "Bearer" });
    }
    if (path === "/reviews") {
      if (req.method !== "GET") return refuse(res, 405, "METHOD_NOT_ALLOWED", "the list is read with GET", "GET /reviews", { allow: "GET" });
      return json(res, 200, { reviews: store.list().filter((review) => review.status === "pending") });
    }
    const action = /^\/reviews\/([\w.-]{1,128})\/(approve|reject)$/.exec(path);
    if (!action) return refuse(res, 404, "NOT_FOUND", "nothing is served at that path", "GET /reviews, POST /reviews/<ref>/approve or /reject");
    if (req.method !== "POST") return refuse(res, 405, "METHOD_NOT_ALLOWED", "a decision is made with POST", `POST ${path}`, { allow: "POST" });
    const [, ref, verb] = action as unknown as [string, string, "approve" | "reject"];
    try {
      const review = decide(store, ref, verb === "approve" ? "approved" : "rejected", options.now?.());
      options.log?.({ process: "evaluator-mcp", event: "review.decided", ref, status: review.status, door: "page" });
      json(res, 200, { review });
    } catch (error) {
      if (!(error instanceof ReviewError)) throw error;
      refuse(res, error.code === "REVIEW_UNKNOWN" ? 404 : 409, error.code, error.message, error.hint);
    }
  };
}

export interface HoldWebhookOptions {
  /** With it, each call carries `x-kyp-signature: sha256=<hex HMAC-SHA256 of the body>`. */
  secret?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  log?: Log;
}

/**
 * Tells the owner's endpoint that a payment is waiting. The call never delays
 * or changes a verdict: it runs after the hold is signed and recorded, and a
 * failure is logged and nothing else. The body carries no secret and cannot
 * approve anything.
 */
export function holdWebhook(url: string, options: HoldWebhookOptions = {}): (review: Review) => void {
  const send = options.fetch ?? fetch;
  return (review) => {
    const { ref, hold, payer, payee, amount, rail, openedAt } = review;
    const body = JSON.stringify({ event: "payment.held", ref, hold, payer, payee, amount, rail, openedAt });
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (options.secret) headers["x-kyp-signature"] = `sha256=${createHmac("sha256", options.secret).update(body).digest("hex")}`;
    const failed = (reason: string): void => options.log?.({ process: "evaluator-mcp", event: "review.webhook_failed", ref, reason });
    send(url, { method: "POST", headers, body, redirect: "error", signal: AbortSignal.timeout(options.timeoutMs ?? 5000) }).then(
      (response) => (response.ok ? options.log?.({ process: "evaluator-mcp", event: "review.webhook_sent", ref }) : failed(`status ${response.status}`)),
      (error: unknown) => failed(error instanceof Error ? error.message : "request failed"),
    );
  };
}

// The page holds no data: it asks for the list with the token from the address's fragment,
// which browsers never send to a server. Everything it shows goes through textContent,
// because payee and asset are text an agent chose.
const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>KYP: payments waiting for you</title>
<style nonce="{{nonce}}">
:root { --paper: #e7f0ea; --sheet: #f8fbf8; --ink: #171b45; --soft: #4d5578; --line: #b5c6bb; --allow: #0e7c4a; --hold: #a86b00; --block: #b4281e; }
* { box-sizing: border-box; }
body { margin: 0; background: var(--paper); color: var(--ink); font: 17px/1.55 "Segoe UI", system-ui, sans-serif; }
main { max-width: 760px; margin: 0 auto; padding: 40px 20px 64px; }
h1 { font-size: clamp(28px, 5vw, 40px); line-height: 1.1; letter-spacing: -0.02em; margin: 0 0 10px; }
.lede { margin: 0 0 28px; color: var(--soft); max-width: 36em; }
#state { margin: 0 0 16px; font-weight: 600; }
#state[data-kind="error"] { color: var(--block); }
ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 16px; }
li { background: var(--sheet); border: 1.5px solid var(--ink); border-left: 8px solid var(--hold); border-radius: 14px; padding: 18px 20px; }
li[data-done="approved"] { border-left-color: var(--allow); }
li[data-done="rejected"] { border-left-color: var(--block); }
.sum { font-size: 26px; font-weight: 700; line-height: 1.2; margin: 0 0 12px; overflow-wrap: anywhere; }
dl { margin: 0 0 16px; display: grid; gap: 4px; font-size: 14.5px; }
dl div { display: grid; grid-template-columns: 6.5em minmax(0, 1fr); gap: 10px; }
dt { color: var(--soft); }
dd { margin: 0; font-family: ui-monospace, Consolas, monospace; font-size: 13px; line-height: 1.7; overflow-wrap: anywhere; }
.acts { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
button { font: 600 15px/1 inherit; border-radius: 10px; padding: 12px 18px; cursor: pointer; border: 1.5px solid var(--ink); }
button.yes { background: var(--ink); color: var(--sheet); }
button.no { background: transparent; color: var(--block); border-color: var(--block); }
button:disabled { opacity: 0.45; cursor: default; }
button:focus-visible { outline: 3px solid var(--ink); outline-offset: 3px; }
.said { font-weight: 600; }
footer { margin-top: 32px; color: var(--soft); font-size: 14.5px; }
</style>
</head>
<body>
<main>
<h1 id="t-title"></h1>
<p class="lede" id="t-lede"></p>
<p id="state" aria-live="polite"></p>
<ul id="list"></ul>
<footer id="t-foot"></footer>
</main>
<script nonce="{{nonce}}">
(() => {
  const es = (navigator.language || "en").toLowerCase().startsWith("es");
  document.documentElement.lang = es ? "es" : "en";
  const T = es ? {
    title: "Pagos que esperan tu decisión",
    lede: "Tu agente quiso hacer estos pagos y el evaluador los retuvo. Nada se mueve hasta que apruebes. Una aprobación sirve para ese pago y una sola vez.",
    foot: "Esta página solo responde en esta máquina. El agente no tiene esta puerta: pregunta de nuevo y recibe lo que decidiste.",
    none: "No hay pagos esperando.", count: (n) => n === 1 ? "1 pago esperando" : n + " pagos esperando",
    noToken: "Falta el token. Abre la dirección completa que imprimió el evaluador al iniciar.",
    badToken: "El token no sirve. El evaluador imprime uno nuevo cada vez que inicia.",
    offline: "No se pudo hablar con el evaluador. ¿Sigue corriendo?",
    to: "Para", asset: "Activo", network: "Red", from: "Desde", opened: "Retenido", ref: "Referencia",
    approve: "Aprobar pago", reject: "Rechazar pago", approved: "Aprobado. El agente recibirá un allow cuando vuelva a preguntar.",
    rejected: "Rechazado. El agente recibirá un block cuando vuelva a preguntar.", gone: "Este pago ya fue decidido por otra vía.",
  } : {
    title: "Payments waiting for your decision",
    lede: "Your agent tried to make these payments and the evaluator held them. Nothing moves until you approve. An approval covers that one payment, once.",
    foot: "This page answers on this machine only. The agent does not have this door: it asks again and gets what you decided.",
    none: "No payments are waiting.", count: (n) => n === 1 ? "1 payment waiting" : n + " payments waiting",
    noToken: "The token is missing. Open the full address the evaluator printed when it started.",
    badToken: "That token does not work. The evaluator prints a new one every time it starts.",
    offline: "Could not reach the evaluator. Is it still running?",
    to: "To", asset: "Asset", network: "Network", from: "From", opened: "Held", ref: "Reference",
    approve: "Approve payment", reject: "Reject payment", approved: "Approved. The agent gets an allow the next time it asks.",
    rejected: "Rejected. The agent gets a block the next time it asks.", gone: "This payment was already decided through another door.",
  };
  const $ = (id) => document.getElementById(id);
  $("t-title").textContent = T.title; $("t-lede").textContent = T.lede; $("t-foot").textContent = T.foot; document.title = "KYP: " + T.title;

  // The token arrives in the fragment and leaves the address bar at once.
  const KEY = "kyp.owner.token";
  const fromHash = location.hash.slice(1);
  if (fromHash) { sessionStorage.setItem(KEY, fromHash); history.replaceState(null, "", location.pathname); }
  const token = sessionStorage.getItem(KEY);
  const state = (text, kind) => { $("state").textContent = text; $("state").dataset.kind = kind || ""; };

  // Integer arithmetic on the digits: an amount is never turned into a float.
  const units = (value, decimals) => {
    const digits = value.padStart(decimals + 1, "0");
    const whole = digits.slice(0, digits.length - decimals).replace(/\\B(?=(\\d{3})+(?!\\d))/g, es ? "." : ",");
    const cents = decimals ? digits.slice(-decimals).replace(/0+$/, "") : "";
    return cents ? whole + (es ? "," : ".") + cents : whole;
  };
  const tail = (id) => id.slice(id.lastIndexOf(":") + 1);
  const short = (text) => text.length > 24 ? text.slice(0, 10) + "…" + text.slice(-8) : text;
  const el = (tag, text, cls) => { const n = document.createElement(tag); if (text !== undefined) n.textContent = text; if (cls) n.className = cls; return n; };
  const call = (path, method) => fetch(path, { method, headers: { authorization: "Bearer " + token }, cache: "no-store" });

  const decided = new Map();
  function card(review) {
    const li = el("li");
    li.append(el("p", units(review.amount.value, review.amount.decimals) + " " + T.to.toLowerCase() + " " + short(tail(review.payee)), "sum"));
    const dl = el("dl");
    for (const [k, v] of [[T.to, review.payee], [T.asset, review.amount.asset], [T.network, review.rail.protocol + " / " + review.rail.network], [T.from, review.payer], [T.opened, new Date(review.openedAt).toLocaleString()], [T.ref, review.ref]]) {
      const row = el("div"); row.append(el("dt", k), el("dd", v)); dl.append(row);
    }
    const acts = el("div", undefined, "acts");
    const yes = el("button", T.approve, "yes"), no = el("button", T.reject, "no");
    const said = el("span", "", "said");
    const act = (verb) => async () => {
      yes.disabled = no.disabled = true;
      try {
        const res = await call("/reviews/" + encodeURIComponent(review.ref) + "/" + verb, "POST");
        const done = res.ok ? (verb === "approve" ? "approved" : "rejected") : res.status === 409 || res.status === 404 ? "gone" : "";
        if (!done) { yes.disabled = no.disabled = false; return state(res.status === 401 ? T.badToken : T.offline, "error"); }
        decided.set(review.ref, done); li.dataset.done = done; said.textContent = T[done]; yes.remove(); no.remove();
      } catch { yes.disabled = no.disabled = false; state(T.offline, "error"); }
    };
    yes.addEventListener("click", act("approve")); no.addEventListener("click", act("reject"));
    acts.append(yes, no, said); li.append(dl, acts); li.dataset.ref = review.ref;
    return li;
  }

  async function refresh() {
    let res;
    try { res = await call("/reviews", "GET"); } catch { return state(T.offline, "error"); }
    if (res.status === 401) { sessionStorage.removeItem(KEY); return state(T.badToken, "error"); }
    if (!res.ok) return state(T.offline, "error");
    const { reviews } = await res.json();
    const list = $("list"), seen = new Set(reviews.map((r) => r.ref));
    for (const li of [...list.children]) if (!seen.has(li.dataset.ref) && !decided.has(li.dataset.ref)) li.remove();
    const shown = new Set([...list.children].map((li) => li.dataset.ref));
    for (const review of reviews) if (!shown.has(review.ref)) list.append(card(review));
    state(reviews.length ? T.count(reviews.length) : T.none);
  }

  if (!token) return state(T.noToken, "error");
  refresh(); setInterval(refresh, 4000);
})();
</script>
</body>
</html>
`;
