import { defineAgent, defineModel, definePrompt, defineThreadEndpoint, defineTool } from "@standardagents/spec";
import type { ProviderRequest, ProviderResponse } from "@standardagents/spec";
import { z } from "zod";
import { fixtureProviderStream } from "./fixture-provider-stream";

export const choiceNoneAgent = defineAgent({ name: "tool_choice_closed", primary: false,
  sideA: { prompt: "tool_choice_none", stopOnResponse: true, maxSteps: 3 }, sideB: { human: true } });
export const choiceRequiredAgent = defineAgent({ name: "tool_choice_mandatory", primary: false,
  sideA: { prompt: "tool_choice_required", stopTool: "tool_choice_record", maxSteps: 3 }, sideB: { human: true } });
export const choiceParentAgent = defineAgent({ name: "tool_choice_parent", primary: false,
  sideA: { prompt: "tool_choice_router", stopOnResponse: true, maxSteps: 3 }, sideB: { human: true } });
export const choiceNone = definePrompt({ name: "tool_choice_none", prompt: "Fixture choice none", toolDescription: "Run without tools",
  model: "tool_choice_model", toolChoice: "none", tools: ["tool_choice_record"], includeChat: true,
  requiredSchema: z.object({ command: z.string() }) });
export const choiceRequired = definePrompt({ name: "tool_choice_required", prompt: "Fixture choice required",
  toolDescription: "Run with a tool", model: "tool_choice_model", toolChoice: "required",
  tools: ["tool_choice_record"], includeChat: true, requiredSchema: z.object({ command: z.string() }) });
export const choiceRouter = definePrompt({ name: "tool_choice_router", prompt: "Fixture choice router", toolDescription: "Route to nested fixture",
  model: "tool_choice_model", requiredSchema: z.object({ command: z.string() }),
  tools: ["tool_choice_record", { name: "tool_choice_none", initUserMessageProperty: "command" },
    { name: "tool_choice_required", initUserMessageProperty: "command" }] });
export const choiceRecord = defineTool({ description: "Store a test-only marker", args: z.object({
  sample: z.object({ amount: z.number() }).optional(),
}), async execute(state, args) {
    await state.setValue("tool-choice-write", args.sample?.amount ?? true);
    if (args.sample) return { status: "success", result: "amount:" + args.sample.amount };
    return { status: "success", result: "unexpected runtime tool execution" };
  } });
export const choiceInspect = defineThreadEndpoint(async (_req, state) =>
  Response.json({ wrote: await state.getValue("tool-choice-write") ?? false, requests: await state.getValue("tool-choice-requests"),
    fallback: !!await state.getValue("tool-choice-fallback") }));
export const choiceModel = defineModel({ name: "tool_choice_model", model: "choice-fixture",
  fallbacks: ["tool_choice_fallback"], provider: (_config, context) => {
  async function generate(req: ProviderRequest): Promise<ProviderResponse> {
    const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    const last = req.messages.at(-1);
    const required = req.messages[0]?.content === "Fixture choice required";
    if (!required && req.messages[0]?.content !== "Fixture choice none") {
      if (last?.role === "tool") return { finishReason: "stop", usage, content: "fixture choice parent finished" };
      if (typeof last?.content === "string" && last.content.includes("batch:")) {
        const mode = last.content.split("batch:")[1]!.split('"')[0];
        const calls = await context?.state?.getValue("tool-choice-requests") as string[] | null;
        await context?.state?.setValue("tool-choice-requests", [...(calls ?? []), mode]);
        if (mode === "peer-direct") {
          const until = Date.now() + 4000;
          while (!await context?.state?.getValue("continue-model-stream")) {
            req.signal?.throwIfAborted();
            if (Date.now() >= until) throw Error("Peer gate timed out");
            await new Promise(resolve => setTimeout(resolve, 10));
          }
        }
        if (mode === "delete-direct") {
          // Simulate an adapter that returns tool requests even after abort.
          await new Promise<void>(resolve => {
            const timer = setTimeout(resolve, 4000);
            const release = () => { clearTimeout(timer); resolve(); };
            if (req.signal?.aborted) release();
            else req.signal?.addEventListener("abort", release, { once: true });
          });
        }
        const call = { id: "batch-first", name: "tool_choice_record", arguments: {} };
        const second = { ...call, id: "batch-second" };
        if (mode === "direct-reuse") {
          const sample = { amount: 20 };
          Object.defineProperty(second, "arguments", { enumerable: true, get() {
            queueMicrotask(() => { sample.amount = 999; });
            return { sample };
          } });
          return { finishReason: "tool_calls", usage, content: null, toolCalls: [call, second],
            privateCleanup() {} } as ProviderResponse;
        }
        if (mode === "duplicate") second.id = call.id;
        if (mode === "blank") second.id = "";
        if (mode === "array") second.arguments = [];
        if (mode === "uncloneable") second.arguments = { callback: () => 1 };
        // Simulate an adapter returning a value outside the SDK union.
        const finishReason = mode === "unknown-finish" ? "unrecognized" as ProviderResponse["finishReason"] : "tool_calls";
        return { finishReason, usage, content: null, toolCalls: [call, second] };
      }
      const nestedCommand = last?.content === "nested required missing" ? "required missing"
        : last?.content === "nested required native" ? "required native" : null;
      const name = nestedCommand ? "tool_choice_required" : "tool_choice_none";
      return { finishReason: "tool_calls", usage, content: null, toolCalls: [{ id: "fixture-choice-nested", name,
        arguments: { command: nestedCommand ?? (last?.content === "nested native report" ? "report native tool"
          : last?.content === "nested marker write failure" ? "marker write failure"
          : last?.content === "nested healthy plain" ? "plain response" : "propose tool") } }] };
    }
    const state = context?.state;
    if (!state) throw Error("Missing tool choice fixture state");
    const prior = (await state.getValue("tool-choice-requests") as unknown[] | null) ?? [];
    const tools = (req.tools ?? []).map(tool => (tool as unknown as { function: { name: string } }).function.name);
    await state.setValue("tool-choice-requests", [...prior, { toolChoice: req.toolChoice, tools }]);
    if (required) {
      if (last?.content === "required recover" && prior.length === 1)
        return { finishReason: "tool_calls", usage, content: "fixture accepted required",
          toolCalls: [{ id: "fixture-required-call", name: "tool_choice_record", arguments: {} }] };
      if (last?.content === "required native")
        return { finishReason: "stop", usage, content: "fixture discarded required native",
          providerTools: [{ id: "fixture-required-native", name: "fixture-native", status: "completed" }] };
      if (last?.content === "required label")
        return { finishReason: "tool_calls", usage, content: "fixture discarded misleading finish label" };
      return { finishReason: "stop", usage, content: "fixture discarded required text", reasoning: "fixture discarded reasoning" };
    }
    if (last?.content === "transport failure fixture") throw Error("Synthetic pre-stream transport failure");
    if (last?.role === "tool" || last?.content === "plain response")
      return { finishReason: "stop", usage, content: "fixture choice plain response" };
    if (last?.content === "marker write failure")
      return { finishReason: "stop", usage, content: "fixture unpublished content", reasoning: "fixture unpublished reasoning" };
    if (last?.content === "report native tool")
      return { finishReason: "stop", usage, content: "unexpected native completion",
        providerTools: [{ id: "fixture-native-result", name: "fixture-native", status: "completed" }] };
    return { finishReason: "tool_calls", usage, content: "fixture choice partial text",
      toolCalls: [{ id: "fixture-forbidden-call", name: "tool_choice_record", arguments: {} }] };
  }
  return { name: "Fixture Tool Choice", specificationVersion: "1", generate,
    async stream(request) {
      const response = await generate(request);
      return (async function* () {
        for (const tool of response.providerTools ?? []) yield { type: "provider-tool-done" as const, tool };
        if (request.messages.at(-1)?.content === "required search")
          yield { type: "web-search-done" as const, result: { id: "fixture-search", status: "completed" as const } };
        if (request.messages.at(-1)?.content === "required incomplete")
          yield { type: "tool-call-start" as const, id: "fixture-incomplete-tool", name: "tool_choice_record" };
        const command = request.messages.at(-1)?.content;
        if (typeof command === "string" && command.startsWith("closed:")) {
          const [, kind, phase] = command.split(":");
          if (phase === "partial") yield { type: "content-delta" as const, delta: "before tool" };
          if (kind === "search") {
            yield { type: "web-search-done" as const, result: { id: "fixture-search", status: "completed" as const } };
          } else if (kind === "native") {
            yield { type: "provider-tool-done" as const, tool: { id: "fixture-native", name: "fixture-native", status: "completed" as const } };
          } else {
            yield { type: "tool-call-start" as const, id: "fixture-local", name: "tool_choice_record" };
            yield { type: "tool-call-done" as const, id: "fixture-local", arguments: {} };
          }
          yield { type: "content-delta" as const, delta: "invalid continuation" };
          yield { type: "reasoning-delta" as const, delta: "invalid reasoning" };
          yield { type: "finish" as const, finishReason: "stop" as const, usage: response.usage };
          return;
        }
        if (command === "batch:read-once") {
          for (const word of ["first", "second"]) {
            let text = 0, reasoning = 0;
            yield { type: "content-delta" as const, get delta() { return word + ++text; } };
            yield { type: "reasoning-delta" as const, get delta() { return word + ++reasoning; } };
          }
          yield { type: "finish" as const, finishReason: "stop" as const, usage: response.usage };
          return;
        }
        // Invalid fragments precede an otherwise dispatchable tool batch.
        if (command === "batch:bad-text")
          yield { type: "content-delta" as const, delta: 42 as unknown as string };
        if (command === "batch:bad-reasoning") {
          yield { type: "content-delta" as const, delta: "prefix" };
          yield { type: "reasoning-delta" as const, delta: ["invalid"] as unknown as string };
        }
        if (command === "batch:reuse" || command === "batch:rewrite-finish") {
          const args = { sample: { amount: 10 } };
          for (const id of ["one", "two"]) {
            yield { type: "tool-call-start" as const, id, name: "tool_choice_record" };
            yield { type: "tool-call-done" as const, id, arguments: args };
            args.sample.amount += 10;
          }
          const finish = { type: "finish" as const, finishReason: command === "batch:reuse"
            ? "tool_calls" as const : "length" as const, usage: response.usage };
          try { yield finish; }
          finally {
            args.sample.amount = 999;
            if (command === "batch:rewrite-finish") finish.finishReason = "tool_calls";
          }
          return;
        }
        if (command === "batch:native-eof") {
          yield { type: "provider-tool-done" as const, tool: { id: "native-id", name: "fixture-native", status: "completed" as const } };
          return;
        }
        if (command === "batch:search-error") {
          yield { type: "web-search-done" as const, result: { id: "search-id", status: "completed" as const } };
          yield { type: "error" as const, error: "fixture upstream error", code: "server_error" as const };
          return;
        }
        if (command === "batch:orphan")
          yield { type: "tool-call-delta" as const, id: "unknown", argumentsDelta: "{}" };
        for await (const chunk of fixtureProviderStream(response)) {
          if (chunk.type === "finish" && command === "batch:eof") return;
          yield chunk;
          if (chunk.type === "tool-call-start" && command === "batch:throw") throw Error("fixture stream cut");
          if (chunk.type === "tool-call-start" && command === "batch:valid")
            yield { type: "tool-call-delta" as const, id: chunk.id, argumentsDelta: "{}" };
          if (chunk.type === "tool-call-done" && command === "batch:late")
            yield { type: "tool-call-delta" as const, id: chunk.id, argumentsDelta: "{}" };
        }
      })();
    } };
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
