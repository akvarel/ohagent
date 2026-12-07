import { defineThreadEndpoint, defineAgent, defineModel, definePrompt, defineTool, defineHook, defineEffect } from "@standardagents/spec";
import type { ParentHookRequirement, ProviderRequest, ProviderResponse } from "@standardagents/spec";
import { z } from "zod";
import type { PackedModule } from "./registry";

const requires: ParentHookRequirement[] = [{ hook: "foreign_system", stage: "after_parent", reason: "Test namespace isolation" }];
const probe = defineAgent({ name: "probe", description: "Foreign entry probe", toolDescription: "Invoke the foreign probe", exposeAsTool: true, parentHooks: requires,
  sideA: { prompt: "probe_prompt", maxSteps: 3, stopOnResponse: true }, sideB: { human: true } });
const privateProbe = defineAgent({ name: "private_probe", description: "Internal implementation detail",
  sideA: { prompt: "probe_prompt", maxSteps: 3, stopOnResponse: true }, sideB: { human: true } });
const prompt = definePrompt({ name: "probe_prompt", toolDescription: "Foreign prompt with same local name",
  prompt: "SECOND package system", model: "scripted", includeChat: true, tools: ["record"] });
const model = defineModel({ name: "scripted", model: "secondary-model", provider: () => {
  async function generate(req: ProviderRequest): Promise<ProviderResponse> {
    const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    if (!req.messages.some(m => m.role === "system" && JSON.stringify(m.content).includes("SECOND package")))
      throw Error("Foreign prompt resolved in wrong package");
    return req.messages.at(-1)?.role === "tool"
      ? { finishReason: "stop", usage, content: "secondary-ok" }
      : { finishReason: "tool_calls", usage, content: null,
        toolCalls: [{ id: "secondary-" + crypto.randomUUID(), name: "record", arguments: {} }] };
  }
  return { name: "Secondary", specificationVersion: "1", generate, async stream(request) {
    const result = await generate(request);
    return (async function* () {
      if (result.content) yield { type: "content-delta" as const, delta: result.content };
      yield { type: "content-done" as const };
    })();
  } };
} });
const record = defineTool({ description: "Foreign private record implementation", args: z.object({}),
  async execute() { return { status: "success", result: "recorded-in-secondary" }; } });
const hook = defineHook({
  id: "foreign_system", hook: "after_system_message",
  async execute(state, message) {
    const own = await state.loadModel("scripted");
    if ((own as { model?: unknown }).model !== "secondary-model") throw Error("Foreign parent hook used wrong registry");
    return message + " / foreign-hook-verified";
  },
});
const privateEffect = defineEffect("Fixture effect private to the secondary package", z.object({}), async () => {});
export const secondaryFixture: PackedModule = {
  __meta: { packageId: "@fixtures/secondary", version: "1.0.0", entryAgents: ["probe"], packedAt: 0,
    parentHooks: { probe: requires } },
  agents: { probe: async () => probe, private_probe: async () => privateProbe },
  prompts: { probe_prompt: async () => prompt },
  models: { scripted: async () => model },
  hooks: { foreign_system: async () => hook },
  tools: { record: async () => record },
  effects: { private_effect: async () => privateEffect },
  threadEndpoints: {
    "foreign.get": async () => defineThreadEndpoint(async (_req, state) => {
      const resolved = await state.loadModel("scripted");
      return Response.json({ model: (resolved as { model?: unknown }).model, thread: state.threadId });
    }),
  },
};
