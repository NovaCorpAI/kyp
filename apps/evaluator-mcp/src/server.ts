/**
 * The MCP face of the evaluator: one tool, `kyp_check_payment` (spec 7.1).
 * Input: payer, payee, amount, rail, the payee's offer and the task context.
 * Output: a signed verdict and, for a Stellar smart account authorization it
 * allowed, that authorization with its signature added. The tool never moves
 * money: the signature is one of the two the account asks for.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { CheckError, evaluatePayment, type EvaluatorConfig } from "./check.ts";

export const TOOL_NAME = "kyp_check_payment";

const inputSchema = {
  payer: z.string().describe("Paying account, CAIP-10 (for example stellar:testnet:C...)"),
  payee: z.string().describe("Account that would receive the payment, CAIP-10"),
  amount: z
    .object({
      value: z.string().describe("Integer in the asset's smallest unit, as a decimal string. Never a fraction."),
      asset: z.string().describe("CAIP-19 asset id, or iso4217:CODE"),
      decimals: z.number().int().describe("Decimals of the asset on that network"),
    })
    .describe("What would be paid"),
  rail: z.object({ protocol: z.string(), network: z.string() }).describe('How it would be paid, for example { "protocol": "x402", "network": "stellar:testnet" }'),
  offer: z.string().optional().describe("The payee's offer exactly as received, if there is one"),
  context: z.string().optional().describe("The task this payment serves, in the agent's words"),
  review: z.string().optional().describe("The hold.ref of an earlier hold verdict for this same payment. Send it to learn what the account's owner decided: allow once approved, block once rejected, hold while pending."),
  authorization: z
    .object({
      entry: z.string().describe("Base64 XDR of the Soroban authorization entry, already signed by the agent"),
      expiration: z.number().int().describe("Ledger the signatures expire at"),
      ruleIds: z.array(z.number().int()).describe("Context rule ids of the smart account the payment is made under"),
    })
    .optional()
    .describe("Stellar smart accounts: the authorization signed for this payment. An allow verdict is then bound to it and returned with the evaluator's signature added."),
};

/** Builds an MCP server that answers `kyp_check_payment` with this evaluator's verdicts. */
export function createEvaluatorServer(config: EvaluatorConfig): McpServer {
  const server = new McpServer({ name: "kyp-evaluator", version: "0.0.1" });
  server.registerTool(
    TOOL_NAME,
    {
      title: "KYP: check a payment before making it",
      description:
        "Ask the account owner's evaluator whether a payment may be made. Returns a signed KYP verdict: allow (pay before it expires), hold (do not pay; the account's owner decides, and you may ask again later with review set to hold.ref) or block (do not pay). Call it before every payment and attach the verdict to the payment. This tool never moves money.",
      inputSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      try {
        const { verdict, authorization } = await evaluatePayment(args, config);
        const result = { decision: verdict.body.decision, verdict, ...(authorization !== undefined && { authorization }) };
        return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
      } catch (error) {
        if (!(error instanceof CheckError)) throw error;
        // No verdict: the agent must treat this as a block (spec 4.2).
        return {
          isError: true,
          content: [{ type: "text", text: JSON.stringify({ code: error.code, message: error.message, hint: error.hint }) }],
        };
      }
    },
  );
  return server;
}
