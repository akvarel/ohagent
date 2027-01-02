import { defineAgent, defineModel, definePrompt, defineThreadEndpoint, defineTool } from "@standardagents/spec";
import type { ProviderRequest, ProviderResponse } from "@standardagents/spec";
import { z } from "zod";
import { fixtureProviderStream } from "./fixture-provider-stream";

export const perspectivesAgent = defineAgent({ name: "perspectives_probe", description: "Synthetic two-sided history",
  maxSessionTurns: 2, sideA: { prompt: "perspective_a", stopOnResponse: true },
  sideB: { prompt: "perspective_b", stopOnResponse: true } });

export const focusedAgent = defineAgent({ name: "focused_history_probe", description: "Synthetic focused history",
  maxSessionTurns: 1, sideA: { prompt: "perspective_focused", maxSteps: 3, stopOnResponse: true }, sideB: { human: true } });

function perspective(side: "a" | "b", focused = false) {
  return definePrompt({ name: "perspective_" + (focused ? "focused" : side), toolDescription: "Inspect provider history",
    prompt: "fixture side " + side, model: "perspectives_model", tools: ["perspective_" + side + "_tool", ...(side === "a" && !focused ? [
      { name: "subprompt_with_tools", initUserMessageProperty: "question" } as const,
      { name: "subprompt_without_tools", initUserMessageProperty: "question" } as const,
    ] : [])],
    includeChat: !focused, includePastTools: side === "b" });
}
export const perspectiveA = perspective("a");
export const perspectiveB = perspective("b");
export const perspectiveFocused = perspective("a", true);

function tool(side: "a" | "b") {
  return defineTool({ description: "Return a synthetic result", args: z.object({ round: z.number() }),
    async execute(_state, { round }) { return { status: "success", result: `${side} fixture result ${round}` }; } });
}
export const perspectiveATool = tool("a");
export const perspectiveBTool = tool("b");

// Observe the actual request through a separate fixture endpoint. Do not echo
// the request into thread messages, which would add it to the opposite history.
export const perspectivesHistory = defineThreadEndpoint(async (_req, state) =>
  Response.json(await state.getValue("perspectives-requests")));
export const perspectivesModel = defineModel({ name: "perspectives_model", model: "perspectives-fixture",
  provider: (_config, context) => {
    async function generate(req: ProviderRequest): Promise<ProviderResponse> {
      const state = context?.state;
      if (!state) throw Error("Missing fixture thread state");
      const history = (await state.getValue("perspectives-requests") as ProviderRequest["messages"][] | null) ?? [];
      await state.setValue("perspectives-requests", [...history, req.messages]);
      const side = req.messages[0]?.content === "fixture side a" ? "a" : "b";
      const has = (text: string) => req.messages.some(message => message.content === text);
      const round = has("fixture nested without tools") ? 4 : has("fixture nested with tools") ? 3 : has("fixture next") ? 2 : 1;
      const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
      if (req.messages.at(-1)?.role === "tool" || (round >= 3 &&
          req.messages.some(m => m.role === "tool" && m.toolCallId === `${side}-fixture-call-${round}`))) {
        return { finishReason: "stop", usage, content: `${side} fixture answer ${round}` };
      }
      return { finishReason: "tool_calls", usage, content: `${side} fixture progress ${round}`,
        reasoning: `${side} fixture reasoning ${round}`,
        reasoningDetails: [{ type: "encrypted", data: `${side} fixture reasoning detail ${round}` }],
        toolCalls: [{ id: `${side}-fixture-call-${round}`, name: side === "a" && round >= 3
          ? (round === 3 ? "subprompt_with_tools" : "subprompt_without_tools") : `perspective_${side}_tool`,
          arguments: side === "a" && round >= 3 ? { question: "NESTED TASK" } : { round } }] };
    }
    return { name: "Fixture", specificationVersion: "1", generate,
      async stream(req) { return fixtureProviderStream(await generate(req)); } };
  } });
