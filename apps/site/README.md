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
- The fourth step, "watch your agent shop", calls the hosted demo service below.
- To let the local demo pay from an account made here: `node adopt.ts <account> <rule id>` in
  `examples/owner-passkey`.

## Hosted demo service (`/api/agent`, `/api/evaluator`, `/api/store`)

Three functions that let the console show the agent paying from the visitor's account, on testnet:

| Function | Holds | Does |
|---|---|---|
| `agent` | `KYP_DEMO_AGENT_SECRET` | buys an item (asks the evaluator first), or tries to pay without asking |
| `evaluator` | `KYP_DEMO_EVALUATOR_SECRET` | applies the policy (USDC, demo store only, 5 USDC cap), signs the verdict and co-signs the transfer |
| `store` | `KYP_DEMO_STORE_SECRET` | lends test USDC to a visitor's account, and settles only payments that carry a valid allow verdict |

Each function reads its own key and no other. Sources are in `src/api/`; `pnpm build` bundles them
into `api/*.js`, which are committed because the host installs nothing.

- Load the keys once: `node demo-env.mjs` writes `.env.demo` (ignored by git) from the testnet
  probe's state; import that file into the host's environment variables and redeploy. Until then
  the functions answer `DEMO_NOT_CONFIGURED` and the console says the service is not live.
- This is a reduced version of `examples/agent-store`: no x402 store, no facilitator and no held
  payments in escrow. The store settles the transfer itself and checks the verdict's signature,
  parties, amount and offer, but not its binding to the authorization.
- There is no rate limit. Testnet play money only: never load mainnet keys here.

