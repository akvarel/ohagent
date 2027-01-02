import { defineAgent, defineHook, defineModel, definePrompt, defineThreadEndpoint, defineTool } from "@standardagents/spec";
import type { ProviderRequest, ProviderResponse } from "@standardagents/spec";
import { z } from "zod";
import { fixtureProviderStream } from "./fixture-provider-stream";

export const skillProjectionAgent = defineAgent({ name: "skill_projection_probe", description: "Synthetic skill projection",
  primary: false, sideA: { prompt: "skill_projection_root", stopOnResponse: true, maxSteps: 3 }, sideB: { human: true } });
export const skillProjectionRoot = definePrompt({ name: "skill_projection_root", toolDescription: "Observe root skill metadata",
  prompt: "skill root fixture", model: "skill_projection_model", tools: ["skill_projection_nested"],
  hooks: ["skill_projection_system"] });
export const skillProjectionNested = definePrompt({ name: "skill_projection_nested", toolDescription: "Observe nested skill metadata",
  prompt: "skill nested fixture", model: "skill_projection_model", requiredSchema: z.object({}), includeChat: false,
  tools: ["skill_projection_read"], hooks: ["skill_projection_system"] });
export const skillProjectionHook = defineHook({ id: "skill_projection_system", hook: "after_system_message",
  async execute(state, system) {
    const earlier = await state.getValue("skill-projection-hooks") as string[] | null;
    await state.setValue("skill-projection-hooks", [...(earlier ?? []), system]);
    return system + "\nfixture-hook";
  } });
export const skillProjectionRead = defineTool({ description: "Read a selected installed skill and its script",
  args: z.object({}), async execute(state) {
    const skill = await state.skills.get("invoice-check");
    const file = await state.skills.readFile("invoice-check", "scripts/check.js");
    return { status: "success", result: JSON.stringify({ skillMd: skill?.skillMd ?? null, file }) };
  } });
export const skillProjectionModel = defineModel({ name: "skill_projection_model", model: "skill-metadata-fixture",
  provider: (_config, context) => {
    async function generate(req: ProviderRequest): Promise<ProviderResponse> {
      const state = context?.state;
      if (!state) throw Error("Missing fixture state");
      const system = req.messages.find(message => message.role === "system")?.content;
      const nested = typeof system === "string" && system.startsWith("skill nested fixture");
      const last = req.messages.at(-1);
      const trace = (await state.getValue("skill-projection-trace") as unknown[] | null) ?? [];
      const names = (req.tools ?? []).map(tool => (tool as unknown as { function: { name: string } }).function.name);
      await state.setValue("skill-projection-trace", [...trace, { nested, system, tools: names,
        ...(last?.role === "tool" ? { toolResult: last.content } : {}) }]);
      const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
      if (last?.role !== "tool" && (nested || String(last?.content).includes("nested-load"))) {
        const name = nested ? "skill_projection_read" : "skill_projection_nested";
        return { finishReason: "tool_calls", usage, content: null,
          toolCalls: [{ id: crypto.randomUUID(), name, arguments: {} }] };
      }
      return { finishReason: "stop", usage, content: nested ? "nested skill read" : "projection done" };
    }
    return { name: "Fixture", specificationVersion: "1", generate,
      async stream(req) { return fixtureProviderStream(await generate(req)); } };
  } });
export const skillProjectionInspect = defineThreadEndpoint(async (_req, state) => Response.json({
  hooks: await state.getValue("skill-projection-hooks") ?? [],
  trace: await state.getValue("skill-projection-trace") ?? []
}));
export const skillProjectionInvoke = defineThreadEndpoint(async (_req, state) =>
  Response.json(await state.invokeTool("skill_projection_root", {})));
