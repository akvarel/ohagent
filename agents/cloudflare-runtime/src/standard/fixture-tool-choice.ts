import { defineAgent, defineModel, definePrompt, defineThreadEndpoint, defineTool } from "@standardagents/spec";
import type { ProviderRequest, ProviderResponse } from "@standardagents/spec";
import { z } from "zod";
import { fixtureProviderStream } from "./fixture-provider-stream";

export const choiceNoneAgent = defineAgent({ name: "tool_choice_closed", primary: false,
  sideA: { prompt: "tool_choice_none", stopOnResponse: true, maxSteps: 3 }, sideB: { human: true } });
export const choiceParentAgent = defineAgent({ name: "tool_choice_parent", primary: false,
  sideA: { prompt: "tool_choice_router", stopOnResponse: true, maxSteps: 3 }, sideB: { human: true } });
export const choiceNone = definePrompt({ name: "tool_choice_none", prompt: "Fixture choice none", toolDescription: "Run without tools",
  model: "tool_choice_model", toolChoice: "none", tools: ["tool_choice_record"], includeChat: true,
  requiredSchema: z.object({ command: z.string() }) });
export const choiceRouter = definePrompt({ name: "tool_choice_router", prompt: "Fixture choice router", toolDescription: "Route to nested fixture",
  model: "tool_choice_model", tools: [{ name: "tool_choice_none", initUserMessageProperty: "command" }] });
export const choiceRecord = defineTool({ description: "Store a test-only marker", args: z.object({}),
  async execute(state) {
    await state.setValue("tool-choice-write", true);
    return { status: "success", result: "unexpected runtime tool execution" };
  } });
export const choiceInspect = defineThreadEndpoint(async (_req, state) =>
  Response.json({ wrote: !!await state.getValue("tool-choice-write"), requests: await state.getValue("tool-choice-requests"),
    fallback: !!await state.getValue("tool-choice-fallback") }));
export const choiceModel = defineModel({ name: "tool_choice_model", model: "choice-fixture",
  fallbacks: ["tool_choice_fallback"], provider: (_config, context) => {
  async function generate(req: ProviderRequest): Promise<ProviderResponse> {
    const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    const last = req.messages.at(-1), none = req.messages[0]?.content === "Fixture choice none";
    if (!none) return last?.role === "tool"
      ? { finishReason: "stop", usage, content: "fixture choice parent finished" }
      : { finishReason: "tool_calls", usage, content: null,
        toolCalls: [{ id: "fixture-choice-nested", name: "tool_choice_none", arguments: { command: last?.content === "nested native report" ? "report native tool" : "propose tool" } }] };
    const state = context?.state;
    if (!state) throw Error("Missing tool choice fixture state");
    const prior = (await state.getValue("tool-choice-requests") as unknown[] | null) ?? [];
    const tools = (req.tools ?? []).map(tool => (tool as unknown as { function: { name: string } }).function.name);
    await state.setValue("tool-choice-requests", [...prior, { toolChoice: req.toolChoice, tools }]);
    if (last?.role === "tool" || last?.content === "plain response")
      return { finishReason: "stop", usage, content: "fixture choice plain response" };
    if (last?.content === "report native tool")
      return { finishReason: "stop", usage, content: "unexpected native completion",
        providerTools: [{ id: "fixture-native-result", name: "fixture-native", status: "completed" }] };
    return { finishReason: "tool_calls", usage, content: "fixture choice partial text",
      toolCalls: [{ id: "fixture-forbidden-call", name: "tool_choice_record", arguments: {} }] };
  }
  return { name: "Fixture Tool Choice", specificationVersion: "1", generate,
    async stream(request) { return fixtureProviderStream(await generate(request)); } };
} });

export const choiceFallback = defineModel({ name: "tool_choice_fallback", model: "choice-fallback-fixture",
  provider: (_config, context) => {
    async function generate(): Promise<ProviderResponse> {
      await context?.state?.setValue("tool-choice-fallback", true);
      return { finishReason: "stop", usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        content: "unexpected choice fallback" };
    }
    return { name: "Fixture Choice Fallback", specificationVersion: "1", generate,
      async stream() { return fixtureProviderStream(await generate()); } };
  } });
