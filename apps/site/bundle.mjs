// Bundles the owner console (src/owner/owner.ts) into owner.js for the browser.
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
