# KYP site

Static page for `kyp.agentposhq.com` (English at `/`, Spanish at `/es`). The two pages are generated:
edit `src/template.html` and `src/strings.json`, run `node build.mjs` (no dependencies) and
commit the output. Vercel serves the folder as is. `app.js` drives the hero demo, which is an
illustration that runs in the browser and sends nothing. Every claim in the "What exists today" table must match the
repository's README before a deploy.

## Owner console (`/owner`, `/es/owner`)

A page where a visitor creates a testnet smart account with a passkey, gives the demo agent one
capped rule and revokes it. It has no server: `src/owner/owner.ts` runs in the browser and is
bundled into `owner.js`. Edit `src/owner.html`, the `owner` strings or the TypeScript, run
`pnpm build` in this folder (pages, then the bundle) and commit the output.

- The passkey is bound to the host name it was created on (`kyp.agentposhq.com` in production,
  `localhost` in a local preview), so accounts do not carry over between them.
- The page keeps public values and one throwaway testnet fee key in `localStorage`. It must never
  be pointed at mainnet in this form.
- To let the local demo pay from an account made here: `node adopt.ts <account> <rule id>` in
  `examples/owner-passkey`.
