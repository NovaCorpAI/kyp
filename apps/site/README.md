# KYP site

Static site for `kyp.agentposhq.com` (English at `/`, Spanish under `/es`): a home page and one
page per topic (`/how`, `/integrations`, `/agent`, `/connect`, `/status`), plus `/owner`. The
pages are generated: every section lives in `src/template.html`, the `PAGES` list in `build.mjs`
says which sections make each page, and the text is in `src/strings.json`. Edit those, run
`node build.mjs` (no dependencies) and commit the output. Vercel serves the folder as is. `app.js` drives the hero demo, which is an
illustration that runs in the browser and sends nothing. Every claim in the "What exists today" table must match the
repository's README before a deploy.

## Test bench (`/api/probe`, `bench.js`)

The "What it connects" page (`/integrations`) has a button per piece. Each one asks
`/api/probe` (source in `src/api/probe.ts`) to question the public network right now, and prints
the steps under its row:

- Contracts: reads the instance from a mainnet Soroban RPC and compares its WASM hash.
- Reflector: simulates `lastprice` on the mainnet feed. Nothing is sent.
- Transactions: reads the transaction and its operations from Horizon.
- Verdicts: runs the evaluator's `checkPayment` on one of three payments, signed with a key made
  for that request. `bench.js` (source in `src/bench/bench.ts`) then runs the real `verifyVerdict`
  in the visitor's browser, and again on a copy with the amount edited.

The function holds no key, needs no environment variable and sends no transaction. It limits
requests per address. The contract ids and transaction hashes it checks are constants at the top
of `probe.ts`: keep them equal to the ones linked in `src/template.html`.

## Logos (`logos/`)

The table of connected pieces shows each project's own logo, unaltered, as downloaded on
2026-12-18: Stellar from the logo pack on `stellar.org/brand-resources`, Fystack and Trustless Work
from their sites, Model Context Protocol and OpenZeppelin from their GitHub organizations. They are
their owners' trademarks, used only to name what KYP connects to; the page says so and states that
KYP is not affiliated with them. Stellar's brand policy asks for both. Reflector and x402 publish
no logo file that was found, and the FIDO passkey icon has terms this use may not meet, so those
rows carry a text badge. Remove a logo if its owner asks.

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
- A purchase above 2 USDC is held in a Trustless Work escrow until the visitor approves or rejects
  it. The fee key signs that decision: it deployed the account, which is how the evaluator knows
  it speaks for the owner. A wallet would ask for the passkey instead.
- To let the local demo pay from an account made here: `node adopt.ts <account> <rule id>` in
  `examples/owner-passkey`.

## Hosted demo service (`/api/agent`, `/api/evaluator`, `/api/store`, `/api/escrow`)

Four functions that let the console show the agent paying from the visitor's account, on testnet:

| Function | Holds | Does |
|---|---|---|
| `agent` | `KYP_DEMO_AGENT_SECRET` | buys an item (asks the evaluator first), or tries to pay without asking |
| `evaluator` | `KYP_DEMO_EVALUATOR_SECRET` | applies the policy (USDC, demo store only, 5 USDC cap, owner review above 2 USDC), signs the verdict and co-signs the transfer; opens the escrow of a held payment, and closes or refunds it after the owner decided |
| `store` | `KYP_DEMO_STORE_SECRET` | lends test USDC to a visitor's account, and settles only payments that carry a valid verdict: to itself under `allow`, into an escrow that pays it under `hold` |
| `escrow` | `KYP_TRUSTLESSWORK_API_KEY` | asks Trustless Work to build escrow transactions and submits the signed ones; holds no signing key |

Each function reads its own key and no other. Sources are in `src/api/`; `pnpm build` bundles them
into `api/*.js`, which are committed because the host installs nothing.

- Load the keys once: `node demo-env.mjs` writes `.env.demo` (ignored by git) from the testnet
  probe's state; import that file into the host's environment variables and redeploy. Until then
  the functions answer `DEMO_NOT_CONFIGURED` and the console says the service is not live.
- `KYP_TRUSTLESSWORK_API_KEY` is a testnet key from the Trustless Work dApp (Settings, API Keys).
  Without it everything works except held payments, which answer `DEMO_NOT_CONFIGURED`.
- The evaluator's account pays the network fee of each escrow it opens, so it needs testnet lumens
  (friendbot).
- Held payments: every escrow has the same roles. The reviewer approves and releases, the store
  receives, and the evaluator can only resolve a dispute the reviewer opened, sending the money
  back to the paying account. The reviewer must be the key that deployed the account; the
  evaluator checks that against the account's address, so the agent cannot name a reviewer.
- This is a reduced version of `examples/agent-store`: no x402 store and no facilitator. The store
  settles the transfer itself and checks the verdict's signature, parties, amount and offer, but
  not its binding to the authorization, and it does not pin the escrow's contract code.
- Each function limits requests per address (in memory, per instance), and the store lends to
  demo smart accounts only. Testnet play money only: never load mainnet keys here.

