import { defineAgent, defineHook, defineModel, definePrompt, defineThreadEndpoint, defineTool } from "@standardagents/spec";
import type { ProviderRequest, ProviderResponse, ThreadState } from "@standardagents/spec";
import { z } from "zod";
import { fixtureProviderStream } from "./fixture-provider-stream";

const key = "TOOL_FIXTURE_SECRET";
const failureId = "fixture-failure";
const successId = "fixture-success";
const nestedId = "fixture-nested";

async function trace(state: ThreadState, step: string) {
  const prior = (await state.getValue("tool-order-trace") as string[] | null) ?? [];
  await state.setValue("tool-order-trace", [...prior, step]);
}

export const toolOrderAgent = defineAgent({ name: "tool_order_probe", description: "Synthetic ordered tool results",
  sideA: { prompt: "tool_order_prompt", stopOnResponse: true, maxSteps: 3 }, sideB: { human: true } });
export const toolOrderPrompt = definePrompt({ name: "tool_order_prompt", model: "tool_order_model",
  toolDescription: "Inspect ordered tool calls", prompt: "Fixture tool order", includeChat: true,
  tools: ["tool_order_throw", "tool_order_follow", "tool_order_nested", "nested_reasoning_keep", "nested_reasoning_omit", "reasoning_echo"],
  hooks: ["order_started", "order_before", "order_failure", "order_success", "order_done", "order_filter"] });

export const rootExtensionAgent = defineAgent({ name: "root_extension_probe", description: "Synthetic root extension history",
  sideA: { prompt: "root_extension_prompt", stopOnResponse: true, maxSteps: 3 }, sideB: { human: true } });
export const rootExtensionPrompt = definePrompt({ name: "root_extension_prompt", model: "tool_order_model",
  toolDescription: "Inspect provider extensions", prompt: "Fixture root extension", includeChat: true,
  includePastTools: true, reasoning: { include: false }, tools: ["reasoning_echo"], hooks: ["root_extension_filter"] });
export const rootExtensionFilter = defineHook({ id: "root_extension_filter", hook: "filter_messages",
  async execute(state, messages) {
    return await state.getValue("root-extension-hide-first")
      ? messages.filter(message => message.tool_call_id !== "fixture-reason-first") : messages;
  } });

export const orderNested = definePrompt({ name: "tool_order_nested", model: "tool_order_model",
  toolDescription: "Inspect nested ordered tool calls", prompt: "Fixture nested tool order",
  includeChat: false, requiredSchema: z.object({}), tools: ["tool_order_throw", "tool_order_nested_follow"],
  hooks: ["order_nested_start", "order_before", "order_nested_error", "order_nested_ok", "order_nested_done"] });
function reasoningPrompt(include: boolean) {
  return definePrompt({ name: include ? "nested_reasoning_keep" : "nested_reasoning_omit",
    model: "tool_order_model", toolDescription: "Synthetic reasoning continuation",
    prompt: "Fixture nested reasoning", includeChat: false,
    reasoning: { include }, requiredSchema: z.object({}),
    tools: ["reasoning_echo"] });
}
export const nestedReasoningKeep = reasoningPrompt(true);
export const nestedReasoningOmit = reasoningPrompt(false);
export const reasoningEcho = defineTool({ description: "Return a synthetic label", args: z.object({ value: z.string() }),
  async execute(_state, { value }) { return { status: "success", result: value }; } });
export const reasoningInspect = defineThreadEndpoint(async (_req, state) =>
  Response.json(await state.getValue("nested-reasoning-requests")));

export const orderNestedFollow = defineTool({ description: "Return a local fixture value", args: z.object({}),
  async execute(state) {
    await trace(state, "execute:" + successId);
    return { status: "success", result: "fixture result: " + await state.env(key) };
  } });
export const orderNestedStart = defineHook({ id: "order_nested_start", hook: "tool_call_started",
  async execute(state, call, _progress, context) {
    const source = context?.source;
    if (source?.kind !== "prompt" || source.promptName !== "tool_order_nested")
      throw Error("Nested start hook resolved under the wrong prompt");
    await trace(state, "nested:start:" + call.id);
    call.id = "ignored start mutation";
  } });
export const orderNestedError = defineHook({ id: "order_nested_error", hook: "after_tool_call_failure",
  async execute(state, call, result) {
    await trace(state, "nested:failure:" + call.id);
    return { ...result, error: "nested handled " + result.error };
  } });
export const orderNestedOk = defineHook({ id: "order_nested_ok", hook: "after_tool_call_success",
  async execute(state, call, result) {
    await trace(state, "nested:success:" + call.id);
    return { ...result, result: "nested handled " + result.result };
  } });
export const orderNestedDone = defineHook({ id: "order_nested_done", hook: "tool_call_done",
  async execute(state, call, result) {
    const { messages } = await state.getMessages();
    const text = result.result ?? result.error ?? "";
    const masked = text.startsWith("nested handled ") && text.includes("[redacted:" + key + "]");
    const expected = masked &&
      messages.some(message => message.depth === 1 && message.tool_call_id === call.id &&
        message.tool_status === result.status && message.content === text);
    const outcome = expected ? result.status : masked && !messages.length ? "direct:" + result.status : "unexpected";
    await trace(state, "nested:done:" + call.id + ":" + outcome);
    // Observers cannot rewrite what the next provider receives.
    result.result = "ignored observer mutation";
  } });

export const orderThrow = defineTool({ description: "Throw a local fixture exception", args: z.object({}),
  async execute(state) {
    await trace(state, "execute:" + failureId);
    const secret = "synthetic-" + crypto.randomUUID();
    await state.setEnv(key, secret, { type: "secret" });
    if (await state.getValue("tool-order-interleave"))
      await state.injectMessage({ role: "user", silent: true, content: "fixture silent first" });
    throw Error("fixture exception: " + secret);
  } });
export const orderFollow = defineTool({ description: "Verify the prior result before returning", args: z.object({}),
  async execute(state) {
    await trace(state, "execute:" + successId);
    const { messages } = await state.getMessages();
    const previous = messages.find(message => message.tool_call_id === failureId);
    const calls = messages.find(message => message.tool_calls?.includes(successId));
    if (previous?.tool_status !== "error" || !calls) throw Error("Previous call was not committed");
    if (await state.getValue("tool-order-interleave"))
      await state.injectMessage({ role: "user", silent: true, content: "fixture silent second" });
    return { status: "success", result: "fixture result: " + await state.env(key) };
  } });

export const orderStarted = defineHook({ id: "order_started", hook: "tool_call_started",
  async execute(state, call) { await trace(state, "start:" + call.id); } });
export const orderBefore = defineHook({ id: "order_before", hook: "before_store_tool_result",
  async execute(state, call, result) {
    await trace(state, "before:" + call.id);
    return result;
  } });
export const orderFailure = defineHook({ id: "order_failure", hook: "after_tool_call_failure",
  async execute(state, call, result) {
    await trace(state, "failure:" + call.id);
    return { ...result, error: "handled " + result.error };
  } });
export const orderSuccess = defineHook({ id: "order_success", hook: "after_tool_call_success",
  async execute(state, call, result) {
    await trace(state, "success:" + call.id);
    return { ...result, result: "handled " + result.result };
  } });
export const orderDone = defineHook({ id: "order_done", hook: "tool_call_done",
  async execute(state, call, result) {
    const { messages } = await state.getMessages();
    const saved = messages.find(message => message.tool_call_id === call.id);
    await trace(state, "done:" + call.id + ":" + (saved?.tool_status === result.status ? result.status : "uncommitted"));
  } });

export const orderFilter = defineHook({ id: "order_filter", hook: "filter_messages",
  async execute(state, messages) {
    const mode = messages.find(row => row.role === "user")?.content;
    const index = messages.findIndex(row => row.tool_calls);
    if (index >= 0 && typeof mode === "string" && mode.startsWith("fixture pairing ")) {
      const row = messages[index]!;
      const calls = JSON.parse(row.tool_calls!);
      const copy = { ...row, id: "copy", content: "second request", tool_calls: JSON.stringify([calls[0]]) };
      if (mode.endsWith("duplicate"))
        return messages.map(m => m === row ? { ...row, tool_calls: JSON.stringify([...calls, calls[0]]) } : m);
      if (mode.endsWith("sequential")) {
        const answer = messages.find(m => m.tool_call_id === failureId);
        return answer ? [...messages, copy, { ...answer, id: "second-answer", content: "new result" }] : messages;
      }
      return [...messages.slice(0, index + 1), copy, ...messages.slice(index + 1)];
    }
    return await state.getValue("tool-order-hide-success")
      ? messages.filter(message => message.tool_call_id !== successId)
      : messages;
  } });

export const toolOrderModel = defineModel({ name: "tool_order_model", model: "tool-order-fixture",
  fallbacks: ["tool_order_fallback"],
  provider: (config, context) => {
    async function generate(req: ProviderRequest, transport = "generate"): Promise<ProviderResponse> {
      const state = context?.state;
      if (!state) throw Error("Fixture missing thread state");
      const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
      const results = req.messages.filter(message => message.role === "tool");
      const current = req.messages.filter(m => m.role === "user").at(-1)?.content;
      if (typeof current === "string" && current.startsWith("root provider origin ")) {
        const observed = (await state.getValue("nested-reasoning-requests") as unknown[] | null) ?? [];
        await state.setValue("nested-reasoning-requests", [...observed, { transport, messages: req.messages }]);
        if (current.endsWith("inspect") || results.some(m => m.toolCallId === "fixture-origin-healthy-call"))
          return { finishReason: "stop", usage, content: "fixture origin healthy done" };
        const mode = current.endsWith("rollback") ? "rollback" : "healthy";
        return { finishReason: "tool_calls", usage, content: "fixture origin " + mode + " assistant",
          reasoningDetails: [{ type: "encrypted", data: "fixture origin " + mode + " detail" }],
          toolCalls: [{ id: "fixture-origin-" + mode + "-call", name: "reasoning_echo", arguments: { value: mode },
            extraContent: { token: "fixture-origin-" + mode + "-token" } }] };
      }
      const extensionOnly = req.messages.some(m => m.role === "user" && m.content === "run root extension fallback");
      const rootReasoning = extensionOnly || req.messages.some(m => m.role === "user" && m.content === "run root reasoning fallback");
      if (rootReasoning && ["root reasoning after restart", "root extension filtered resume", "root reasoning after route change"].includes(String(req.messages.at(-1)?.content))) {
        const observed = (await state.getValue("nested-reasoning-requests") as unknown[] | null) ?? [];
        await state.setValue("nested-reasoning-requests", [...observed, { transport, messages: req.messages, route: config.baseUrl }]);
        await state.setEnv("FIXTURE_REASONING_ROUTE", "https://changed.invalid", { type: "text" });
        if (extensionOnly) await state.setValue("root-extension-hide-first", true);
        return { finishReason: "stop", usage, content: "fixture root resumed " + String(req.messages.at(-1)?.content) };
      }
      if (rootReasoning || req.messages[0]?.content === "Fixture nested reasoning") {
        const observed = (await state.getValue("nested-reasoning-requests") as unknown[] | null) ?? [];
        await state.setValue("nested-reasoning-requests", [...observed, { transport, messages: req.messages }]);
        if (results.length === 2 && (rootReasoning || await state.getValue("nested-reasoning-fallback")))
          throw Error("synthetic transport failure before response");
        if (results.length) return { finishReason: "stop", usage, content: "fixture nested reasoning done" };
        const opaque = (await state.getValue("nested-reasoning-opaque")) === true;
        return { finishReason: "tool_calls", usage, content: "fixture one assistant",
          ...(opaque || extensionOnly ? {} : { reasoning: "fixture reasoning text" }),
          ...(extensionOnly ? {} : { reasoningDetails: [{ type: "encrypted" as const, id: "fixture-opaque-id", data: "fixture-opaque-data", format: "fixture-v1" }] }),
          toolCalls: ["first", "second"].map(value => ({ id: "fixture-reason-" + value,
            name: "reasoning_echo", arguments: { value }, extraContent: { token: "fixture-" + value } })) };
      }
      const latest = req.messages.at(-1)?.content;
      if (results.some(m => m.toolCallId === "fixture-reason-parent"))
        return { finishReason: "stop", usage, content: "fixture reasoning parent done" };
      if (typeof latest === "string" && latest.startsWith("run nested reasoning ")) {
        if (latest.endsWith("generate")) await state.setEnv(key, "fixture-unused-secret", { type: "secret" });
        await state.setValue("nested-reasoning-opaque", latest.endsWith("generate"));
        await state.setValue("nested-reasoning-fallback", latest.includes("fallback"));
        return { finishReason: "tool_calls", usage, content: null,
          toolCalls: [{ id: "fixture-reason-parent", name: latest.includes("omit") ? "nested_reasoning_omit" : "nested_reasoning_keep", arguments: {} }] };
      }
      const nested = req.messages[0]?.content === "Fixture nested tool order";
      if (nested && results.length) {
        await trace(state, "nested:provider:results");
        await state.setValue("tool-order-provider", results);
        return { finishReason: "stop", usage, content: "fixture nested function results" };
      }
      if (nested) {
        await trace(state, "nested:provider:calls");
        return { finishReason: "tool_calls", usage, content: null, toolCalls: [
          { id: failureId, name: "tool_order_throw", arguments: {} },
          { id: successId, name: "tool_order_nested_follow", arguments: {} },
        ] };
      }
      if (results.some(m => m.toolCallId === nestedId)) {
        await trace(state, "parent:provider:results");
        return { finishReason: "stop", usage, content: "fixture finished nested tools" };
      }
      if (req.messages.at(-1)?.content === "run nested tools") {
        await trace(state, "parent:provider:call");
        return { finishReason: "tool_calls", usage, content: null,
          toolCalls: [{ id: nestedId, name: "tool_order_nested", arguments: {} }] };
      }
      if (results.length) {
        await trace(state, "provider:results");
        await state.setValue("tool-order-provider", results);
        if (typeof current === "string" && current.startsWith("fixture pairing ")) {
          await state.setValue("tool-order-projection", req.messages);
          return { finishReason: "stop", usage, content: "fixture pairing complete" };
        }
        if (await state.getValue("tool-order-interleave")) {
          await state.setValue("tool-order-projection", req.messages);
          return { finishReason: "stop", usage, content: "fixture finished interleaved tools" };
        }
        if (await state.getValue("tool-order-hide-success")) {
          await state.setValue("tool-order-projection", req.messages);
          return { finishReason: "stop", usage, content: "fixture finished with one visible result" };
        }
        return { finishReason: "stop", usage, content: "fixture finished after both tools" };
      }
      if (req.messages.at(-1)?.content === "fixture silent second") {
        await state.setValue("tool-order-projection", req.messages);
        return { finishReason: "stop", usage, content: "fixture lost tool pairs" };
      }
      await state.setValue("tool-order-interleave", latest === "fixture interleave");
      await state.setValue("tool-order-hide-success", latest === "fixture filter result");
      await trace(state, "provider:calls");
      return { finishReason: "tool_calls", usage, content: null, toolCalls: [
        { id: failureId, name: "tool_order_throw", arguments: {} },
        { id: successId, name: "tool_order_follow", arguments: {} },
      ] };
    }
    return { name: "Fixture", specificationVersion: "1", generate,
      async stream(req) { return fixtureProviderStream(await generate(req, "stream")); } };
  } });

Object.assign(toolOrderModel.provider, { configSlots: { baseUrl: { type: "url", defaultEnv: "FIXTURE_REASONING_ROUTE", default: "https://original.invalid" } } });

export const toolOrderInspect = defineThreadEndpoint(async (_req, state) => {
  const projection = await state.getValue("tool-order-projection");
  return Response.json({ trace: await state.getValue("tool-order-trace"), provider: await state.getValue("tool-order-provider"),
    ...(Array.isArray(projection) ? { projection } : {}) });
});

export const toolOrderFallback = defineModel({ name: "tool_order_fallback", model: "tool-order-fallback-fixture",
  provider: (_config, context) => {
    async function generate(req: ProviderRequest, transport = "generate"): Promise<ProviderResponse> {
      const state = context?.state;
      if (!state || (req.messages[0]?.content !== "Fixture nested reasoning" && !req.messages.some(m => m.role === "user" && ["run root reasoning fallback", "run root extension fallback"].includes(String(m.content))))) throw Error("Unexpected fallback");
      const observed = (await state.getValue("nested-reasoning-requests") as unknown[] | null) ?? [];
      await state.setValue("nested-reasoning-requests", [...observed, { transport, fallback: true, messages: req.messages }]);
      return { finishReason: "tool_calls", usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        content: "fixture fallback assistant", reasoning: "fixture fallback reasoning",
        reasoningDetails: [{ type: "encrypted", id: "fixture-fallback-id", data: "fixture-fallback-data", format: "fallback-v1" }],
        toolCalls: [{ id: "fixture-fallback-call", name: "reasoning_echo", arguments: { value: "fallback" },
          extraContent: { token: "fixture-fallback-token" } }] };
    }
    return { name: "FixtureFallback", specificationVersion: "1", generate,
      async stream(req) { return fixtureProviderStream(await generate(req, "stream")); } };
  } });
