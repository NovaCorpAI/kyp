/**
 * An ordinary x402 facilitator, with no KYP in it: the official
 * `@x402/stellar` scheme and nothing else. It is what the attacker's store
 * settles through, so that in this demo the only thing between the agent's
 * key and the attacker's wallet is the smart account itself.
 */
import { x402Facilitator } from "@x402/core/facilitator";
import { createEd25519Signer } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/facilitator";
import { createFacilitatorServer } from "@kyp/facilitator";
import { NETWORK } from "./net.ts";

const secret = process.env.FEE_PAYER_SECRET;
if (!secret) throw new Error("set FEE_PAYER_SECRET");
const facilitator = new x402Facilitator().register(NETWORK, new ExactStellarScheme([createEd25519Signer(secret, NETWORK)]));
createFacilitatorServer(facilitator, { log: () => {} }).listen(Number(process.env.PORT), () => {
  console.log(JSON.stringify({ process: "plain-facilitator", event: "listening", port: Number(process.env.PORT) }));
});
