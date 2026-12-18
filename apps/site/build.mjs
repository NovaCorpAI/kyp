// Builds the pages (index and owner, in English and Spanish) from the templates in src/ and src/strings.json.
// No dependencies: run `node build.mjs` and commit the output.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

const here = new URL(".", import.meta.url);
const read = (name) => readFileSync(new URL(`src/${name}`, here), "utf8");
const templates = { index: read("template.html"), owner: read("owner.html") };
const strings = JSON.parse(readFileSync(new URL("src/strings.json", here), "utf8"));

const escapeHtml = (value) =>
  String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function lookup(tree, path) {
  const value = path.split(".").reduce((node, key) => (node == null ? undefined : node[key]), tree);
  if (typeof value !== "string") throw new Error(`Missing string "${path}" for "${tree.lang}"`);
  return value;
}

// JSON inside a script tag: only "<" needs escaping to keep it from closing the tag.
const embed = (value) => JSON.stringify(value).replace(/</g, "\\u003c");

function render(template, tree) {
  const json = { demoJson: embed(tree.demoData), ownerJson: embed(tree.owner.js), benchJson: embed(tree.bench.js) };
  return template.replace(/\{\{([\w.]+)\}\}/g, (_, path) => json[path] ?? escapeHtml(lookup(tree, path)));
}

mkdirSync(new URL("es/", here), { recursive: true });
for (const [name, template] of Object.entries(templates)) {
  writeFileSync(new URL(`${name}.html`, here), render(template, strings.en));
  writeFileSync(new URL(`es/${name}.html`, here), render(template, strings.es));
}
console.log("built index.html, owner.html and their es/ versions");
