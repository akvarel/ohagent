// Synthetic, local packed agent; the provider is the unchanged published adapter.
import { ProviderError, defineAgent, defineModel, definePrompt, defineProvider, defineTool, defineThreadEndpoint, providerEnv, providerValue } from "@standardagents/spec";
import { openrouter } from "@standardagents/openrouter";
import { openai } from "@standardagents/openai";
import { z } from "zod";
export const __meta = { packageId: "@ohagent/responses-portability-fixture", version: "1.0.0",
  entryAgents: ["responses_probe", "transport_probe", "required_transport_probe", "metadata_probe", "router_chat", "router_responses"], packedAt: 0 };
const provider = defineProvider({
  overrides:{
    async generate({state,config},next) {
      const mode=await state.getValue("diagnostic-mode");
      if (!mode) return next();
      const error=new ProviderError("auth_error is just prose: "+config.apiKey, "rate_limit",429,7,
        {origin:"provider:fixture-router", upstream:"lab-west", cause:new Error(config.apiKey)});
      if(mode==="invalid")Object.assign(error,{code:"not-a-code",statusCode:1.5,retryAfter:-4,
        origin:"provider:"+config.apiKey,upstream:config.defaultHeaders["x-fixture-account"]});
      if(mode==="router")Object.assign(error,{origin:"platform-router",upstream:"lab-east",code:"timeout"});
      Object.defineProperty(error,"isRetryable",{get(){throw Error("Do not read foreign retry getter");}});
      if(mode==="plain")throw new Error("rate_limit 429 provider:wrong "+config.apiKey);
      throw error;
    }
  },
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
// Exercise provider extension hooks without sending any metadata to a network.
const probes = new Map();
function probe(id) {
  if (!probes.has(id)) probes.set(id, { summaries: [], aborted: false });
  return probes.get(id);
}
const metadataProvider = defineProvider({
  name: "fixture_metadata", baseProvider: transportBase,
  overrides: {
    async stream(_ctx, next) {
      const stream = await next();
      return (async function* () {
        for await (const chunk of stream) yield chunk.type === "finish"
          ? {...chunk, responseId:"stream-"+chunk.finishReason} : chunk;
      })();
    },
    async generate(_ctx, next) {
      const result = await next();
      return {...result, metadata:{provider:"openrouter",requestId:"generate-fixture"}};
    },
    async getResponseMetadata({state,summary,signal,config}) {
      const p=probe(state.threadId);
      p.summaries.push(structuredClone(summary));
      if (p.mode === "direct") return {actual_provider:config.apiKey, generation_cost:0.02};
      if (p.mode === "failure") throw Error("synthetic metadata failure " + config.apiKey);
      if (p.mode === "null") return null;
      if (summary.finishReason === "tool_calls") {
        signal.addEventListener("abort",()=>{p.aborted=true;},{once:true});
        await new Promise(resolve=>{p.release=resolve;});
      }
      return {generation_cost:summary.finishReason==="tool_calls"?0.005:0, actual_provider:"fixture-lab",
        native_tokens_prompt:103, native_tokens_completion:11, generation_latency:27,
        unsafe:config.apiKey, nested:{value:config.apiKey}};
    },
  }
});
const router = defineProvider({
  name: "fixture_router", baseProvider: openrouter,
  config: {apiKey:providerEnv("FIXTURE_RESPONSES_KEY",{valueType:"secret",required:true}),
    baseUrl:providerValue("https://router-fixture.invalid/v1")}
});
const routerAgent = name => defineAgent({name,description:"Synthetic router metadata probe",
  sideA:{prompt:name+"_prompt",stopOnResponse:true,maxSteps:2},sideB:{human:true}});
const routerPrompt = name => definePrompt({name:name+"_prompt",toolDescription:"Router probe",
  prompt:"Synthetic router test.",model:name+"_model",includeChat:true});
const routerModel = (name,useResponsesApi) => defineModel({name:name+"_model",model:"fixture/portable",
  provider:router,providerOptions:{useResponsesApi},capabilities:{supportsStreaming:true}});
export const agents = {
  router_chat: async()=>routerAgent("router_chat"),
  router_responses: async()=>routerAgent("router_responses"),
  metadata_probe: async () => defineAgent({name:"metadata_probe",description:"Metadata collection fixture",
    sideA:{prompt:"metadata_prompt",stopOnResponse:true,maxSteps:3},sideB:{human:true}}),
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
  router_chat_prompt: async()=>routerPrompt("router_chat"),
  router_responses_prompt: async()=>routerPrompt("router_responses"),
  metadata_prompt: async () => definePrompt({name:"metadata_prompt",toolDescription:"Metadata root",
    prompt:"Metadata fixture.", model:"metadata_model", tools:["calculate_minor","metadata_direct"],includeChat:true,reasoning:{level:33}}),
  metadata_direct: async () => definePrompt({name:"metadata_direct",toolDescription:"Metadata direct",
    prompt:"Direct transport receipt probe.", model:"metadata_model",tools:["calculate_minor"],reasoning:{level:33}}),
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
  router_chat_model: async()=>routerModel("router_chat",false),
  router_responses_model: async()=>routerModel("router_responses",true),
  metadata_model: async () => transportModel("metadata_model",metadataProvider),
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
  if (event.type !== "log" && event.type !== "error" && event.type !== "provider_failure") return;
  const list=events.get(event.threadId)??[];
  if (list.length<32) list.push(structuredClone(event));
  events.set(event.threadId,list);
}
// An authorized test endpoint changes only the synthetic thread credential.
export const threadEndpoints = {
  "test/metadata.post": async () => defineThreadEndpoint(async (req,state) => {
    const p=probe(state.threadId), {mode,release}=await req.json();
    if (mode === "terminate-now") await state.terminate();
    if (mode) p.mode=mode;
    if (mode === "direct") return Response.json(await state.invokeTool("metadata_direct",{}));
    if (release) p.release?.();
    return Response.json({summaries:p.summaries,aborted:p.aborted});
  }),
  "test/transport.post": async () => defineThreadEndpoint(async (req,state) => {
    const {route, invalid} = await req.json();
    if (route === "changed") { await state.setValue("transport-route",route); return Response.json({ok:true}); }
    if (!["broken_transport_prompt","invalid_transport_prompt","direct_transport_prompt"].includes(invalid)) return new Response(null,{status:400});
    try { return Response.json(await state.invokeTool(invalid, {})); }
    catch(error) { return Response.json({status:"error",message:error.message,stack:error.stack}); }
  }),
  "test/runtime-errors.get": async () => defineThreadEndpoint(async (_req,state) =>
    Response.json(events.get(state.threadId)??[])),
  "test/nested-error.post": async () => defineThreadEndpoint(async (req,state) => {
    const {mode}=await req.json();
    if (["typed","invalid","router","plain"].includes(mode)) await state.setValue("diagnostic-mode",mode);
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
