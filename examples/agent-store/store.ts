/**
 * The merchant: an unmodified AgentPOS store (`@agentpos/site` from npm) that
 * sells three products for USDC over x402. The only KYP specific setting is
 * the facilitator it settles through.
 */
import { Keypair } from "@stellar/stellar-sdk";
import { resolveConfig, usdc, type CatalogItem, type OrderConnector } from "@agentpos/core";
import { createAgentPOS, SiteStorage } from "@agentpos/site";
import { loadState, PORTS, URLS } from "./net.ts";

const state = loadState();
const payTo = Keypair.fromSecret(state.payee).publicKey();

const item = (id: string, title: string, description: string, price: string): CatalogItem => ({
  id,
  externalId: id,
  type: "product",
  title,
  descriptionAgent: description,
  url: `${URLS.store}/product/${id}`,
  attributes: {},
  priceUsdc: usdc(price),
  stockMode: "untracked",
  physical: false,
  status: "published",
  sourceEvidence: [{ source: "demo", locator: "examples/agent-store/store.ts" }],
});

const storage = new SiteStorage(":memory:");
storage.upsertItem(item("coffee", "Coffee beans, 250 g", "Single origin coffee beans, medium roast.", "1"));
storage.upsertItem(item("grinder", "Hand grinder", "Steel burr hand grinder for filter coffee.", "3"));
storage.upsertItem(item("machine", "Espresso machine", "Lever espresso machine.", "8"));

const event = (name: string, detail: Record<string, unknown>): void =>
  console.log(JSON.stringify({ process: "store", event: name, ...detail }));

// What the merchant's own system would do with a paid order.
const connector: OrderConnector = {
  platform: "generic",
  getAvailability: async (items) => items.map((i) => ({ itemId: i.itemId, available: true })),
  createOrder: async (input) => {
    const externalOrderId = `order-${Date.now().toString(36)}`;
    event("order.created", { externalOrderId, txHash: input.payment.txHash });
    return { externalOrderId };
  },
};

const quiet = { debug() {}, info() {}, warn() {}, error() {}, child: () => quiet } as never;
const store = await createAgentPOS({
  site: { siteUrl: URLS.store, displayName: "Demo Coffee Store", payTo, platform: "generic" },
  core: resolveConfig({ network: "testnet", facilitatorUrl: URLS.facilitator }),
  storage,
  connector,
  ...(process.env.STORE_LOGS ? {} : { logger: quiet }),
});
await store.serve(PORTS.store);
event("listening", { url: URLS.store, payTo, facilitator: URLS.facilitator });
