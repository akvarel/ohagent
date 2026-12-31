// Synthetic, local packed agent; the provider is the unchanged published adapter.
import { defineAgent, defineModel, definePrompt, defineProvider, defineTool, defineThreadEndpoint, providerEnv, providerValue } from "@standardagents/spec";
import { openai } from "@standardagents/openai";
import { z } from "zod";
export const __meta = { packageId: "@ohagent/responses-portability-fixture", version: "1.0.0",
  entryAgents: ["responses_probe", "transport_probe", "required_transport_probe"], packedAt: 0 };
const provider = defineProvider({
  name: "fixture_responses", label: "Synthetic Responses transport", baseProvider: openai,
  config: { apiKey: providerEnv("FIXTURE_RESPONSES_KEY", { valueType: "secret", required: true }),
    baseUrl: providerValue("https://openai-fixture.invalid/v1"),
    timeout: providerEnv("FIXTURE_RESPONSES_TIMEOUT", { valueType: "number", default: 30000 }),
    defaultHeaders: {
      "x-fixture-profile": providerEnv("FIXTURE_PROFILE", { valueType: "text", default: "fixture-header" }),
      "x-fixture-account": providerEnv("FIXTURE_ACCOUNT_SECRET", { valueType: "secret", required: true }),
      "x-fixture-fixed": "fixed", "x-fixture-optional": providerEnv("FIXTURE_MISSING_HEADER"),
    } },
});
// A second extension deliberately has no .config: base slots alone supply
// the synthetic connection. Its transport must still be constructed per call.
const transportBase = Object.assign((config, context) => openai(config, context), {
  configSlots: {
    apiKey: { type: "secret", defaultEnv: "FIXTURE_RESPONSES_KEY", required: true },
    baseUrl: { default: "https://openai-fixture.invalid/v1" },
    defaultHeaders: { default: { "x-fixture-profile": "fixture-header", "x-fixture-fixed": "fixed",
      "x-fixture-account": "synthetic-account-header-secret" } }
  },
  providerOptions: openai.providerOptions
});
let nextTransport = 0;
const transportProvider = defineProvider({
  name: "fixture_transport", baseProvider: transportBase,
  createFetch({ providerName, config, state }) {
    if (providerName !== "fixture_transport" || !state?.threadId ||
        !["synthetic-responses-key", "synthetic-responses-rotated"].includes(config.apiKey))
      throw new Error("Missing request transport context");
    const id = state.threadId + ":" + ++nextTransport;
    let used = false;
    return async (input, init) => {
      if (used) throw new Error("Reused request transport");
      used = true;
      const request = new Request(input, init);
      if (request.url !== "https://openai-fixture.invalid/v1/responses") throw new Error("Unexpected transport destination");
      const headers = new Headers(request.headers);
      headers.set("x-fixture-transport", id);
      headers.set("x-fixture-route", String(await state.getValue("transport-route") ?? "initial"));
      return fetch(new Request(request, { headers }));
    };
  }
});
const brokenTransport = defineProvider({
  name: "fixture_broken_transport", baseProvider: transportBase,
  createFetch({config}) { throw new Error("transport construction failed " + config.apiKey + " public-marker"); }
});
const invalidTransport = defineProvider({
  name: "fixture_invalid_transport", baseProvider: transportBase,
  createFetch() { return null; }
});
export const agents = {
  required_transport_probe: async () => defineAgent({ name: "required_transport_probe", description: "Synthetic required-tool retry",
    sideA: { prompt: "required_transport_prompt", stopTool: "calculate_minor", stopOnResponse: true, maxSteps: 3 }, sideB: { human: true } }),
  transport_probe: async () => defineAgent({ name: "transport_probe", description: "Synthetic per-request transport",
    sideA: { prompt: "transport_prompt", stopOnResponse: true, maxSteps: 3 }, sideB: { human: true } }),
  responses_probe: async () => defineAgent({ name: "responses_probe", description: "Synthetic multimodal Responses fixture",
    sideA: { prompt: "responses_prompt", stopOnResponse: true, maxSteps: 3 }, sideB: { human: true } }),
};
const transportPrompt = (name, model, toolChoice) => definePrompt({name, toolDescription: "Synthetic transport test",
  prompt: "Transport receipt probe.", model, tools: name === "transport_prompt" ? ["calculate_minor", "broken_transport_prompt", "invalid_transport_prompt", "direct_transport_prompt"] : ["calculate_minor"], includeChat: true, reasoning: {level:33}, toolChoice});
export const prompts = {
  direct_transport_prompt: async () => definePrompt({name:"direct_transport_prompt", toolDescription:"Direct transport test",
    prompt:"Direct transport receipt probe.", model:"transport_model", tools:["calculate_minor"], reasoning:{level:33}}),
  required_transport_prompt: async () => transportPrompt("required_transport_prompt", "transport_model", "required"),
  transport_prompt: async () => transportPrompt("transport_prompt", "transport_model"),
  broken_transport_prompt: async () => transportPrompt("broken_transport_prompt", "broken_transport_model"),
  invalid_transport_prompt: async () => transportPrompt("invalid_transport_prompt", "invalid_transport_model"),
  responses_prompt: async () => definePrompt({ name: "responses_prompt", toolDescription: "Synthetic receipt test",
    prompt: "Read synthetic receipts and use the exact integer calculation.", model: "responses_model",
    tools: ["calculate_minor", "nested_receipt"], includeChat: true, reasoning: { level: 33 } }),
  nested_receipt: async () => definePrompt({ name: "nested_receipt", toolDescription: "Nested synthetic receipt",
    prompt: "Nested receipt probe.", model: "responses_model", tools: ["calculate_minor"], reasoning: { level: 33 } }),
};
const transportModel = (name, provider) => defineModel({name, model:"gpt-6-sol", provider,
  capabilities:{supportsImages:true,supportsToolCalls:true,supportsStreaming:true},providerOptions:{service_tier:"default"}});
export const models = {
  transport_model: async () => transportModel("transport_model", transportProvider),
  broken_transport_model: async () => transportModel("broken_transport_model", brokenTransport),
  invalid_transport_model: async () => transportModel("invalid_transport_model", invalidTransport),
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

// This in-memory test instrumentation records the actual runtime error and log
// events, never provider request headers. It is not part of the production host.
const events = new Map();
export function observeFixtureRuntimeEvent(event) {
  if (event.type !== "log" && event.type !== "error") return;
  const list=events.get(event.threadId)??[];
  if (list.length<32) list.push(structuredClone(event));
  events.set(event.threadId,list);
}
// An authorized test endpoint changes only the synthetic thread credential.
export const threadEndpoints = {
  "test/transport.post": async () => defineThreadEndpoint(async (req,state) => {
    const {route, invalid} = await req.json();
    if (route === "changed") { await state.setValue("transport-route",route); return Response.json({ok:true}); }
    if (!["broken_transport_prompt","invalid_transport_prompt","direct_transport_prompt"].includes(invalid)) return new Response(null,{status:400});
    try { return Response.json(await state.invokeTool(invalid, {})); }
    catch(error) { return Response.json({status:"error",message:error.message,stack:error.stack}); }
  }),
  "test/runtime-errors.get": async () => defineThreadEndpoint(async (_req,state) =>
    Response.json(events.get(state.threadId)??[])),
  "test/nested-error.post": async () => defineThreadEndpoint(async (_req,state) => {
    try { return Response.json(await state.invokeTool("nested_receipt", {})); }
    catch (error) { return Response.json({status:"error",message:error.message,stack:error.stack,cause:error.cause?.message??null}); }
  }),
  "test/calculation-count.get": async () => defineThreadEndpoint(async (_req, state) =>
    Response.json({ count: await state.getValue("calculation-count") ?? 0 })),
  "test/credential.post": async () => defineThreadEndpoint(async (req, state) => {
    const { value, displayType } = await req.json();
    if (!["", "synthetic-responses-rotated"].includes(value)) return new Response(null, {status:400});
    await state.setEnv("FIXTURE_RESPONSES_KEY", value, displayType === "text" ? {type:"text"} : undefined);
    return Response.json({ ok: true });
  }),
};
