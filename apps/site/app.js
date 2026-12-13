// Hero demo: an illustration of the verdict flow. It runs in the browser and sends nothing.
(() => {
  const data = JSON.parse(document.getElementById("kyp-demo").textContent);
  const desk = document.getElementById("desk");
  const coin = document.getElementById("coin");
  const stamp = document.getElementById("stamp");
  const checks = document.getElementById("checks");
  const result = document.getElementById("result");
  const hash = document.getElementById("hash");
  const go = document.getElementById("go");
  const tabs = [...desk.querySelectorAll(".picker button")];
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const CHECK_KEYS = ["limits", "payee", "offer"];
  let current = "allow";
  let run = 0;

  // Banknote-style background lines.
  const waves = document.getElementById("waves");
  if (waves) {
    let paths = "";
    for (let i = 0; i < 26; i++) {
      let d = "";
      for (let x = 0; x <= 1200; x += 20) {
        const y = 40 + i * 18 + Math.sin(x / 95 + i * 0.42) * 22 + Math.sin(x / 37 + i) * 5;
        d += `${x === 0 ? "M" : "L"}${x} ${y.toFixed(1)}`;
      }
      paths += `<path d="${d}"/>`;
    }
    waves.innerHTML = paths;
  }

  function fill(name) {
    const s = data[name];
    document.getElementById("f-payee").textContent = s.payee;
    document.getElementById("f-quoted").textContent = s.quoted;
    document.getElementById("f-asked").textContent = s.asked;
    checks.replaceChildren(
      ...CHECK_KEYS.map((key) => {
        const li = document.createElement("li");
        const label = document.createElement("span");
        label.textContent = data.checks[key];
        const mark = document.createElement("b");
        li.append(label, mark);
        return li;
      }),
    );
    desk.dataset.outcome = "idle";
    stamp.classList.remove("down");
    result.textContent = "";
    hash.textContent = "…";
    coin.setAttribute("cx", "14");
    coin.setAttribute("cy", "75");
  }

  async function digest(name) {
    if (!globalThis.crypto?.subtle) return "…";
    const s = data[name];
    const body = JSON.stringify({ v: "kyp-verdict-0", decision: name, payee: s.payee, asked: s.asked, checks: s.checks });
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
    return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32) + "…";
  }

  const wait = (ms) => new Promise((done) => setTimeout(done, still ? 0 : ms));

  function travel(path, from, to, ms) {
    const length = path.getTotalLength();
    return new Promise((done) => {
      if (still) ms = 0;
      const start = performance.now();
      const step = (now) => {
        const t = ms === 0 ? 1 : Math.min(1, (now - start) / ms);
        const eased = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
        const p = path.getPointAtLength(length * (from + (to - from) * eased));
        coin.setAttribute("cx", p.x);
        coin.setAttribute("cy", p.y);
        if (t < 1) requestAnimationFrame(step);
        else done();
      };
      requestAnimationFrame(step);
    });
  }

  async function play(name) {
    const mine = ++run;
    const stale = () => mine !== run;
    fill(name);
    go.disabled = true;
    const s = data[name];
    const path = document.getElementById(`p-${name}`);
    const gateAt = 136 / path.getTotalLength();

    desk.dataset.outcome = "thinking";
    await travel(path, 0, gateAt, 700);
    if (stale()) return;
    const rows = [...checks.children];
    for (let i = 0; i < rows.length; i++) {
      await wait(380);
      if (stale()) return;
      rows[i].dataset.r = s.checks[i];
      rows[i].lastChild.textContent = data.labels[s.checks[i]];
    }
    await wait(300);
    if (stale()) return;
    document.getElementById("stamp-word").textContent = name;
    document.getElementById("stamp-sub").textContent = s.sub;
    desk.dataset.outcome = name;
    stamp.classList.add("down");
    hash.textContent = await digest(name);
    if (stale()) return;
    // A blocked payment stops at the gate: nothing travels on.
    if (name !== "block") await travel(path, gateAt, 1, 800);
    if (stale()) return;
    result.textContent = s.result;
    go.disabled = false;
  }

  tabs.forEach((tab) =>
    tab.addEventListener("click", () => {
      current = tab.dataset.s;
      tabs.forEach((t) => t.setAttribute("aria-pressed", String(t === tab)));
      play(current);
    }),
  );
  go.addEventListener("click", () => play(current));

  fill(current);
  setTimeout(() => play(current), still ? 0 : 600);
})();
