// Bundles the owner console (src/owner/owner.ts) into owner.js for the browser,
// and the hosted demo's functions (src/api/*.ts) into api/*.js for the host.
// Run `pnpm build` in this folder and commit the output: the host serves files as they are.
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const here = (path) => fileURLToPath(new URL(path, import.meta.url));

const result = await build({
  entryPoints: [here("src/owner/owner.ts")],
  outfile: here("owner.js"),
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  minify: true,
  legalComments: "none",
  define: { global: "globalThis", "process.env.NODE_ENV": '"production"' },
  metafile: true,
  logLevel: "warning",
});
const bytes = Object.values(result.metafile.outputs)[0].bytes;
console.log(`bundled owner.js (${Math.round(bytes / 1024)} kB)`);

// The test bench of the landing page: the real verifier, run in the visitor's browser.
const bench = await build({
  entryPoints: [here("src/bench/bench.ts")],
  outfile: here("bench.js"),
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  minify: true,
  legalComments: "none",
  metafile: true,
  logLevel: "warning",
});
console.log(`bundled bench.js (${Math.round(Object.values(bench.metafile.outputs)[0].bytes / 1024)} kB)`);

// Each function is self-contained: the host installs nothing.
for (const name of ["agent", "evaluator", "store", "escrow", "probe"]) {
  const fn = await build({
    entryPoints: [here(`src/api/${name}.ts`)],
    outfile: here(`api/${name}.js`),
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    minify: true,
    legalComments: "none",
    banner: { js: 'import { createRequire as __kypRequire } from "node:module"; const require = __kypRequire(import.meta.url);' },
    metafile: true,
    logLevel: "warning",
  });
  console.log(`bundled api/${name}.js (${Math.round(Object.values(fn.metafile.outputs)[0].bytes / 1024)} kB)`);
}
