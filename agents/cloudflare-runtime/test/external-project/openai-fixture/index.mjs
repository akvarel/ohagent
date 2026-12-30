// Synthetic, local packed agent; the provider is the unchanged published adapter.
import { defineAgent, defineModel, definePrompt, defineProvider, defineTool, defineThreadEndpoint, providerEnv, providerValue } from "@standardagents/spec";
import { openai } from "@standardagents/openai";
import { z } from "zod";
export const __meta = { packageId: "@ohagent/responses-portability-fixture", version: "1.0.0",
  entryAgents: ["responses_probe"], packedAt: 0 };
const provider = defineProvider({
  name: "fixture_responses", label: "Synthetic Responses transport", baseProvider: openai,
  config: { apiKey: providerEnv("FIXTURE_RESPONSES_KEY", { valueType: "secret", required: true }),
    baseUrl: providerValue("https://openai-fixture.invalid/v1"),
    timeout: providerEnv("FIXTURE_RESPONSES_TIMEOUT", { valueType: "number", default: 30000 }),
    defaultHeaders: {
      "x-fixture-profile": providerEnv("FIXTURE_PROFILE", { valueType: "text", default: "fixture-header" }),
      "x-fixture-fixed": "fixed", "x-fixture-optional": providerEnv("FIXTURE_MISSING_HEADER"),
    } },
});
export const agents = {
  responses_probe: async () => defineAgent({ name: "responses_probe", description: "Synthetic multimodal Responses fixture",
    sideA: { prompt: "responses_prompt", stopOnResponse: true, maxSteps: 3 }, sideB: { human: true } }),
};
export const prompts = {
  responses_prompt: async () => definePrompt({ name: "responses_prompt", toolDescription: "Synthetic receipt test",
    prompt: "Read synthetic receipts and use the exact integer calculation.", model: "responses_model",
    tools: ["calculate_minor"], includeChat: true, reasoning: { level: 33 } }),
};
export const models = {
  responses_model: async () => defineModel({ name: "responses_model", model: "gpt-6-sol", provider,
    capabilities: { supportsImages: true, supportsToolCalls: true, supportsStreaming: true },
    providerOptions: { service_tier: "default" } }),
};
export const tools = {
  calculate_minor: async () => defineTool({ description: "Multiply synthetic integer minor units by count",
    args: z.object({ unit: z.number().int(), count: z.number().int() }),
    async execute(state, args) {
      const guest = await state.runCode("export default unit * count;", { language: "javascript",
        globals: { unit: args.unit, count: args.count } });
      if (guest.status !== "success") return { status: "error", error: "Calculation failed" };
      await state.setValue("calculation-count", Number(await state.getValue("calculation-count") ?? 0) + 1);
      return { status: "success", result: JSON.stringify({ total: guest.result }) };
    } }),
};

// An authorized test endpoint changes only the synthetic thread credential.
export const threadEndpoints = {
  "test/calculation-count.get": async () => defineThreadEndpoint(async (_req, state) =>
    Response.json({ count: await state.getValue("calculation-count") ?? 0 })),
  "test/credential.post": async () => defineThreadEndpoint(async (req, state) => {
    const { value } = await req.json();
    if (!["", "synthetic-responses-rotated"].includes(value)) return new Response(null, {status:400});
    await state.setEnv("FIXTURE_RESPONSES_KEY", value);
    return Response.json({ ok: true });
  }),
};
