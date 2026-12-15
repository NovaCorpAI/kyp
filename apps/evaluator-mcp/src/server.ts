/**
 * The MCP face of the evaluator: one tool, `kyp_check_payment` (spec 7.1).
 * Input: payer, payee, amount, rail, the payee's offer and the task context.
 * Output: a signed verdict. The tool never moves money.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { CheckError, checkPayment, type EvaluatorConfig } from "./check.ts";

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
};

/** Builds an MCP server that answers `kyp_check_payment` with this evaluator's verdicts. */
export function createEvaluatorServer(config: EvaluatorConfig): McpServer {
  const server = new McpServer({ name: "kyp-evaluator", version: "0.0.1" });
  server.registerTool(
    TOOL_NAME,
    {
      title: "KYP: check a payment before making it",
      description:
        "Ask the account owner's evaluator whether a payment may be made. Returns a signed KYP verdict: allow (pay before it expires), hold (do not pay; a person decides) or block (do not pay). Call it before every payment and attach the verdict to the payment. This tool never moves money.",
      inputSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      try {
        const verdict = await checkPayment(args, config);
        return {
          content: [{ type: "text", text: JSON.stringify({ decision: verdict.body.decision, verdict }) }],
          structuredContent: { decision: verdict.body.decision, verdict },
        };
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
