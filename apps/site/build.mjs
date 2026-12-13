// Builds index.html and es/index.html from src/template.html and src/strings.json.
// No dependencies: run `node build.mjs` and commit the output.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

const here = new URL(".", import.meta.url);
const template = readFileSync(new URL("src/template.html", here), "utf8");
const strings = JSON.parse(readFileSync(new URL("src/strings.json", here), "utf8"));

const escapeHtml = (value) =>
  String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function lookup(tree, path) {
  const value = path.split(".").reduce((node, key) => (node == null ? undefined : node[key]), tree);
  if (typeof value !== "string") throw new Error(`Missing string "${path}" for "${tree.lang}"`);
  return value;
}

function render(tree) {
  // JSON inside a script tag: only "<" needs escaping to keep it from closing the tag.
  const demoJson = JSON.stringify(tree.demoData).replace(/</g, "\\u003c");
  return template.replace(/\{\{([\w.]+)\}\}/g, (_, path) =>
    path === "demoJson" ? demoJson : escapeHtml(lookup(tree, path)),
  );
}

writeFileSync(new URL("index.html", here), render(strings.en));
mkdirSync(new URL("es/", here), { recursive: true });
writeFileSync(new URL("es/index.html", here), render(strings.es));
console.log("built index.html and es/index.html");
