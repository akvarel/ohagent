import { fixtureProviderStream } from "./fixture-provider-stream";
import { defineThreadEndpoint, defineAgent, defineModel, definePrompt, defineTool, defineHook, defineEffect } from "@standardagents/spec";
import type { ParentHookRequirement, ProviderRequest, ProviderResponse } from "@standardagents/spec";
import { z } from "zod";
import type { PackedModule } from "./registry";

const requires: ParentHookRequirement[] = [
  { hook: "foreign_before_system", stage: "before_parent", reason: "Test parent hook ordering" },
  { hook: "foreign_system", reason: "Test namespace isolation" },
];
const probe = defineAgent({ name: "probe", description: "Foreign entry probe", primary: false, toolDescription: "Invoke the foreign probe", exposeAsTool: true, parentHooks: requires,
  sideA: { prompt: "probe_prompt", maxSteps: 3, stopOnResponse: true }, sideB: { human: true } });
const probeB = defineAgent({ name: "probe_b", primary: false, toolDescription: "Invoke the reverse foreign probe",
  exposeAsTool: true, sideA: { human: true }, sideB: { prompt: "probe_prompt", maxSteps: 3, stopOnResponse: true } });
const privateProbe = defineAgent({ name: "private_probe", description: "Internal implementation detail",
  sideA: { prompt: "probe_prompt", maxSteps: 3, stopOnResponse: true }, sideB: { human: true } });
const prompt = definePrompt({ name: "probe_prompt", toolDescription: "Foreign prompt with same local name",
  prompt: "SECOND package system", model: "scripted", includeChat: true, tools: ["record"],
  variables: [{ name: "FIXTURE_GRAPH_FOREIGN", type: "secret", description: "Synthetic foreign scoped variable", required: false, scoped: true }],
  hooks: ["queued_prompt_trace_before", "queued_prompt_trace_after"],
  requiredSchema: z.object({ task: z.string().optional(), question: z.string().trim().min(1).optional(),
    paths: z.union([z.string(), z.array(z.string())]).optional() }) });
const bridgePrompt = definePrompt({ name: "bridge_prompt", toolDescription: "Nested queue fixture",
  prompt: "SECOND package bridge", model: "scripted", tools: ["fallback_prompt"],
  requiredSchema: z.object({ question: z.string() }) });
const fallbackPrompt = definePrompt({ name: "fallback_prompt", toolDescription: "Test owner hook fallback",
  prompt: "SECOND package system", model: "scripted", requiredSchema: z.object({ question: z.string().trim() }) });
const traceBefore = defineHook({ id: "queued_prompt_trace_before", hook: "before_create_message",
  async execute(state, message, context) {
    if ((message.depth ?? 0) === 0) return message;
    const model = await state.loadModel("scripted");
    return { ...message, metadata: { ...message.metadata, queuedTraceModel: (model as { model?: unknown }).model,
      queuedTracePrompt: context.source.kind === "prompt" ? context.source.promptName : "wrong" } };
  } });
const traceAfter = defineHook({ id: "queued_prompt_trace_after", hook: "after_create_message",
  async execute(state, message) {
    if ((message.depth ?? 0) === 0) return;
    const saved = await state.getMessage(message.id);
    if (saved?.metadata?.queuedTraceModel !== "secondary-model") throw Error("Missing scoped persisted trace");
    const ids = await state.getValue("queued-prompt-record-ids") as string[] | null;
    await state.setValue("queued-prompt-record-ids", [...(ids ?? []), message.id]);
  } });
const model = defineModel({ name: "scripted", model: "secondary-model", capabilities: { supportsImages: true }, provider: (_config, context) => {
  async function generate(req: ProviderRequest): Promise<ProviderResponse> {
    const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    if (!req.messages.some(m => m.role === "system" && JSON.stringify(m.content).includes("SECOND package")))
      throw Error("Foreign prompt resolved in wrong package");
    if (req.messages.some(m => m.role === "system" && JSON.stringify(m.content).includes("foreign-hook-verified")))
      throw Error("Parent requirement leaked after ownership transfer");
    const last = req.messages.at(-1);
    if (last?.role === "user" && typeof last.content === "string" && last.content.startsWith('{"question":"queued prompt ')) {
      const input = JSON.parse(last.content);
      const state = context?.state;
      if (!state) throw Error("Missing queued prompt state");
      const calls = (await state.getValue("queued-prompt-observed") as unknown[] | null) ?? [];
      await state.setValue("queued-prompt-observed", [...calls, { input, model: req.model, thread: state.threadId }]);
      if (input.question === "queued prompt bridge")
        return { finishReason: "tool_calls", usage, content: null, toolCalls: [
          { id: "bridge-call", name: "fallback_prompt", arguments: { question: "queued prompt gated" } },
        ] };
      if (input.question === "queued prompt park") {
        await state.injectMessage({ role: "assistant", content: "queued-prompt:provider-entered" });
        await new Promise<void>(resolve => {
          if (req.signal?.aborted) resolve();
          else req.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
      }
      if (input.question === "queued prompt collision") {
        const { messages } = await state.getMessages({ maxDepth: 0, includeSilent: true });
        const claim = messages.find(message => message.metadata?.queued_tool && message.tool_calls?.includes("queued prompt collision"));
        const id = claim?.tool_calls ? JSON.parse(claim.tool_calls)[0].id : null;
        if (!id) throw Error("Missing durable queue claim");
        await state.setValue("collision-call-id", id);
        return { finishReason: "tool_calls", usage, content: null,
          toolCalls: [{ id, name: "record", arguments: {} }] };
      }
      if (input.question === "queued prompt next") {
        return { finishReason: "tool_calls", usage, content: null,
          toolCalls: [{ id: "queued-prompt-private-record", name: "record", arguments: {} }] };
      }
      return { finishReason: "stop", usage, content: "secondary:" + input.question };
    }
    if (last?.role === "tool" && last.toolCallId && last.toolCallId === await context?.state?.getValue("collision-call-id")) {
      const state = context!.state!;
      const calls = (await state.getValue("queued-prompt-observed") as unknown[] | null) ?? [];
      await state.setValue("queued-prompt-observed", [...calls, { toolResult: last.content, model: req.model, thread: state.threadId }]);
      await state.injectMessage({ role: "assistant", content: "queued-prompt:collision-result-committed" });
      await new Promise<void>(resolve => {
        if (req.signal?.aborted) resolve();
        else req.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      return { finishReason: "stop", usage, content: "unexpected resumed collision" };
    }
    if (last?.role === "tool" && last.toolCallId === "queued-prompt-private-record") {
      const state = context?.state;
      if (!state) throw Error("Missing queued prompt state");
      const calls = (await state.getValue("queued-prompt-observed") as unknown[] | null) ?? [];
      await state.setValue("queued-prompt-observed", [...calls, { toolResult: last.content, model: req.model, thread: state.threadId }]);
      return { finishReason: "stop", usage, content: "secondary:queued prompt next" };
    }
    if (last?.role === "user" && (JSON.stringify(last.content).includes("Handoff:") || Array.isArray(last.content))) {
      return { finishReason: "stop", usage, content: JSON.stringify({ fixture: "handoff-target",
        thread: context?.state?.threadId, agent: context?.state?.agentId, input: last,
        history: req.messages.slice(1, -1).map(entry => entry.role) }) };
    }
    return req.messages.at(-1)?.role === "tool"
      ? { finishReason: "stop", usage, content: "secondary-ok" }
      : { finishReason: "tool_calls", usage, content: null,
        toolCalls: [{ id: "secondary-" + crypto.randomUUID(), name: "record", arguments: {} }] };
  }
  return { name: "Secondary", specificationVersion: "1", generate, async stream(request) {
    const response = await generate(request);
    if (response.content === "secondary:queued prompt gated") {
      return (async function* () {
        yield { type: "content-delta" as const, delta: "first " };
        yield { type: "reasoning-delta" as const, delta: "step " };
        while (!await context?.state?.getValue("continue-model-stream")) {
          if (request.signal?.aborted) throw Error("Gated stream stopped");
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        yield { type: "reasoning-delta" as const, delta: "two" };
        yield { type: "content-delta" as const, delta: "last" };
        yield { type: "finish" as const, finishReason: "stop" as const, usage: response.usage };
      })();
    }
    if (response.content === "secondary:queued prompt partial") {
      return (async function* () {
        yield { type: "content-delta" as const, delta: "partial" };
        yield { type: "reasoning-delta" as const, delta: "unfinished" };
        // Deliberately ignore cancellation until the isolate is discarded.
        await new Promise(resolve => setTimeout(resolve, 60000));
        yield* fixtureProviderStream(response);
      })();
    }
    return fixtureProviderStream(response);
  } };
} });
const record = defineTool({ description: "Foreign private record implementation", args: z.object({}),
  async execute() { return { status: "success", result: "recorded-in-secondary" }; } });
const queuePromptCaller = defineTool({ description: "Queue the private prompt by its declared name", args: z.object({}),
  uses: ["probe_prompt"], async execute(state) {
    state.queueTool("probe_prompt", { question: "  queued prompt park  ", discarded: true });
    state.queueTool("probe_prompt", { question: 42 });
    state.queueTool("probe_prompt", { question: "  queued prompt next  ", discarded: true });
    return { status: "success", result: "queued" };
  } });
const beforeHook = defineHook({
  id: "foreign_before_system", hook: "after_system_message",
  async execute(state, message, context) {
    if (!state.agentId.endsWith("/handoff_only")) return message;
    const source = context?.source;
    if (source?.kind !== "child" || source.relationshipName !== "probe" ||
        source.agentName !== "probe" || source.package?.packageId !== "@fixtures/secondary")
      throw Error("Unexpected foreign handoff hook provenance");
    // Hook resolves its own resources while operating on the parent thread.
    if (!state.threadId) throw Error("Required hook did not receive the parent thread");
    return message + " / foreign-before";
  },
});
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
  __meta: { packageId: "@fixtures/secondary", version: "1.0.0", entryAgents: ["probe", "probe_b"], packedAt: 0,
    parentHooks: { probe: requires } },
  agents: { probe: async () => probe, probe_b: async () => probeB, private_probe: async () => privateProbe },
  prompts: { bridge_prompt: async () => bridgePrompt, probe_prompt: async () => prompt, fallback_prompt: async () => fallbackPrompt },
  models: { scripted: async () => model },
  hooks: { foreign_before_system: async () => beforeHook, foreign_system: async () => hook, queued_prompt_trace_before: async () => traceBefore, queued_prompt_trace_after: async () => traceAfter },
  tools: { record: async () => record, queue_prompt_caller: async () => queuePromptCaller },
  effects: { private_effect: async () => privateEffect },
  threadEndpoints: {
    "foreign/queue.post": async () => defineThreadEndpoint((_req, state) => {
      state.queueTool("record", {});
      state.queueTool("ohagent-standard-fixture/record", {});
      return Response.json({ queued: true });
    }),
    "foreign/queue-deep.post": async () => defineThreadEndpoint((_req, state) => {
      state.queueTool("bridge_prompt", { question: "queued prompt bridge" });
      state.queueTool("fallback_prompt", { question: "queued prompt fallback" });
      return Response.json({ queued: true });
    }),
    "foreign/queue-gated.post": async () => defineThreadEndpoint((_req, state) => {
      state.queueTool("fallback_prompt", { question: "queued prompt gated" });
      state.queueTool("fallback_prompt", { question: "queued prompt fallback" });
      return Response.json({ queued: true });
    }),
    "foreign/queue-stream.post": async () => defineThreadEndpoint((_req, state) => {
      state.queueTool("fallback_prompt", { question: "queued prompt partial" });
      state.queueTool("fallback_prompt", { question: "queued prompt fallback" });
      return Response.json({ queued: true });
    }),
    "foreign/queue-fallback.post": async () => defineThreadEndpoint((_req, state) => {
      state.queueTool("fallback_prompt", { question: "queued prompt fallback" });
      return Response.json({ queued: true });
    }),
    "foreign/queue-collision.post": async () => defineThreadEndpoint((_req, state) => {
      state.queueTool("probe_prompt", { question: "queued prompt collision" });
      state.queueTool("fallback_prompt", { question: "queued prompt fallback" });
      return Response.json({ queued: true });
    }),
    "foreign/queue-prompt.post": async () => defineThreadEndpoint(async (_req, state) =>
      Response.json(await state.invokeTool("queue_prompt_caller", {}))),
    "foreign/queue-prompt.get": async () => defineThreadEndpoint(async (req, state) =>
      Response.json(await state.getValue(new URL(req.url).searchParams.has("records") ? "queued-prompt-record-ids" : "queued-prompt-observed"))),
    "foreign/global.get": async () => defineThreadEndpoint(async (_req, state) => {
      let visible = true;
      try { await state.loadAgent("~global/local_probe"); } catch { visible = false; }
      return Response.json({ visible, hiddenTool: (await state.invokeTool("~global/record", {})).status,
        ownTool: (await state.invokeTool("record", {})).result });
    }),
    "foreign.get": async () => defineThreadEndpoint(async (_req, state) => {
      const resolved = await state.loadModel("scripted");
      return Response.json({ model: (resolved as { model?: unknown }).model, thread: state.threadId });
    }),
  },
};
