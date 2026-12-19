// Builds the site from the templates in src/ and src/strings.json, in English and Spanish:
// the home page, one page per topic (how, integrations, agent, connect, status) and the owner page.
// No dependencies: run `node build.mjs` and commit the output.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

const here = new URL(".", import.meta.url);
const read = (name) => readFileSync(new URL(`src/${name}`, here), "utf8");
const strings = JSON.parse(readFileSync(new URL("src/strings.json", here), "utf8"));

// Each page is a list of the sections of src/template.html, named by the class after "wrap"
// (or "hero"). `nav` is the key of its label in strings.nav and of its summary in strings.dir.
const PAGES = [
  { file: "index", sections: ["hero", "twice", "outcomes", "dir"] },
  { file: "how", nav: "how", sections: ["how", "principles"] },
  { file: "integrations", nav: "connected", sections: ["connected"] },
  { file: "agent", nav: "agent", sections: ["wallets"] },
  { file: "connect", nav: "start", sections: ["start"] },
  { file: "status", nav: "status", sections: ["status"] },
];

const escapeHtml = (value) =>
  String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function lookup(tree, path) {
  const value = path.split(".").reduce((node, key) => (node == null ? undefined : node[key]), tree);
  if (typeof value !== "string") throw new Error(`Missing string "${path}" for "${tree.lang}"`);
  return value;
}

// JSON inside a script tag: only "<" needs escaping to keep it from closing the tag.
const embed = (value) => JSON.stringify(value).replace(/</g, "\\u003c");

/** `raw` values are trusted markup or JSON built here; everything else is escaped text from strings.json. */
function render(template, tree, raw = {}) {
  const json = { demoJson: embed(tree.demoData), ownerJson: embed(tree.owner.js), benchJson: embed(tree.bench.js), ...raw };
  return template.replace(/\{\{([\w.]+)\}\}/g, (_, path) => json[path] ?? escapeHtml(lookup(tree, path)));
}

// Split the one template into head, sections and tail.
const template = read("template.html");
const [head, rest] = template.split(/(?<=<main id="main">\r?\n)/);
const [body, tail] = rest.split(/(?= {4}<\/main>)/);
const sections = new Map();
for (const html of body.split(/(?<= {6}<\/section>\r?\n)\r?\n?/)) {
  const name = /<section class="(?:wrap )?([\w-]+)"/.exec(html)?.[1];
  if (!name) throw new Error("A block of the template is not a section");
  sections.set(name, [...(sections.get(name) ?? []), html]);
}
const used = new Set(PAGES.flatMap((p) => p.sections));
for (const name of sections.keys()) if (!used.has(name)) throw new Error(`Section "${name}" is on no page`);

const DEMO = / {4}<script type="application\/json" id="kyp-demo">[^\n]*\n {4}<script src="\/app\.js" defer><\/script>\r?\n/;
const BENCH = / {4}<script type="application\/json" id="kyp-bench">[^\n]*\n {4}<script type="module" src="\/bench\.js"><\/script>\r?\n/;
if (!DEMO.test(tail) || !BENCH.test(tail)) throw new Error("The script tags of the template moved");

const url = (lang, file) => `${lang === "es" ? "/es" : ""}${file === "index" ? "" : `/${file}`}` || "/";

function page(def, tree) {
  const { lang } = tree;
  const blocks = def.sections.flatMap((name) => {
    const found = sections.get(name);
    if (!found) throw new Error(`No section "${name}" in the template`);
    return found;
  });
  let main = blocks.join("\n");
  // A topic page opens with its own heading: the first h2 becomes the h1.
  if (def.nav) main = main.replace(/<h2>([\s\S]*?)<\/h2>/, '<h1 class="title">$1</h1>');
  let end = tail;
  if (!def.sections.includes("hero")) end = end.replace(DEMO, "");
  if (!def.sections.includes("connected")) end = end.replace(BENCH, "");

  const raw = {
    "page.title": escapeHtml(def.nav ? `KYP: ${lookup(tree, `nav.${def.nav}`)}` : "KYP: Know Your Payment"),
    "page.description": escapeHtml(def.nav ? lookup(tree, `dir.${def.nav}`) : lookup(tree, "meta.description")),
    "page.path": url(lang, def.file),
    "page.en": url("en", def.file),
    "page.es": url("es", def.file),
    "page.other": url(lang === "es" ? "en" : "es", def.file),
  };
  for (const other of PAGES.filter((p) => p.nav)) {
    raw[`href.${other.nav}`] = url(lang, other.file);
    raw[`cur.${other.nav}`] = other === def ? ' aria-current="page"' : "";
  }
  return render(head + main + end, tree, raw);
}

mkdirSync(new URL("es/", here), { recursive: true });
for (const def of PAGES) {
  writeFileSync(new URL(`${def.file}.html`, here), page(def, strings.en));
  writeFileSync(new URL(`es/${def.file}.html`, here), page(def, strings.es));
}
const owner = read("owner.html");
writeFileSync(new URL("owner.html", here), render(owner, strings.en));
writeFileSync(new URL("es/owner.html", here), render(owner, strings.es));
console.log(`built ${PAGES.map((p) => p.file).join(", ")} and owner, each in English and Spanish`);
