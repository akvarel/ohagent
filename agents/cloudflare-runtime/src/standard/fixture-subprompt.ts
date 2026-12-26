import { defineAgent, defineHook, defineModel, definePrompt, defineThreadEndpoint } from "@standardagents/spec";
import type { ProviderRequest, ProviderResponse, ProviderStreamChunk } from "@standardagents/spec";
import { z } from "zod";
import { fixtureProviderStream } from "./fixture-provider-stream";

export const subpromptAgent = defineAgent({ name: "subprompt_probe", description: "Synthetic sub-prompt attachment test",
  sideA: { prompt: "subprompt_parent", stopOnResponse: true, maxSteps: 2 }, sideB: { human: true } });

function config(name: string) {
  return { name, initUserMessageProperty: "question", initAttachmentsProperty: "files" };
}
const args = z.object({ question: z.string().trim().toLowerCase().min(1).default("schema supplied question"),
  files: z.union([z.string(), z.array(z.string())]).optional() });
export const subpromptParent = definePrompt({ name: "subprompt_parent", toolDescription: "Run attachment test",
  prompt: "subprompt parent", model: "subprompt_router_model",
  tools: [config("subprompt_vision"), config("subprompt_text"), { name: "subprompt_relay", initUserMessageProperty: "question" },
    { name: "subprompt_stripped", initUserMessageProperty: "discarded" }] });
export const subpromptRelay = definePrompt({ name: "subprompt_relay", toolDescription: "Relay to another prompt tool",
  prompt: "subprompt relay", model: "subprompt_router_model", includeChat: false, requiredSchema: args,
  tools: [config("subprompt_vision")] });
export const subpromptVision = definePrompt({ name: "subprompt_vision", toolDescription: "Read a synthetic image",
  prompt: "vision fixture", model: "subprompt_vision_model", includeChat: false, requiredSchema: args, hooks: ["nested_trace_create", "nested_trace_created"] });
export const nestedTraceCreate = defineHook({ id: "nested_trace_create", hook: "before_create_message",
  async execute(_state, message, context) {
    return { ...message, metadata: { ...message.metadata, traceHook: context.source.kind === "prompt" ? context.source.promptName : "wrong" } };
  } });
export const nestedTraceCreated = defineHook({ id: "nested_trace_created", hook: "after_create_message",
  async execute(state, message, context) {
    if (context.source.kind !== "prompt" || context.source.promptName !== "subprompt_vision" ||
        !(await state.getMessage(message.id))) throw Error("Missing committed nested trace record");
    const ids = await state.getValue("nested-trace-created") as string[] | null;
    await state.setValue("nested-trace-created", [...(ids ?? []), message.id]);
  } });
export const nestedTraceIds = defineThreadEndpoint(async (_req, state) => Response.json(await state.getValue("nested-trace-created")));
export const subpromptText = definePrompt({ name: "subprompt_text", toolDescription: "Read without vision",
  prompt: "text fixture", model: "subprompt_text_model", includeChat: false, requiredSchema: args });
export const subpromptStripped = definePrompt({ name: "subprompt_stripped", toolDescription: "Observe the validated selected property",
  prompt: "schema fixture", model: "subprompt_text_model", includeChat: false, requiredSchema: args });

const historyPrompt = (name: string, includePastTools: boolean) => definePrompt({ name,
  toolDescription: "Observe the scoped nested history", prompt: "nested history fixture", model: "subprompt_text_model",
  includeChat: true, includePastTools, reasoning: { include: false },
  hooks: ["nested_history_system", "nested_history_filter", "nested_history_prefilter"], requiredSchema: args });
export const subpromptWithTools = historyPrompt("subprompt_with_tools", true);
export const subpromptWithoutTools = historyPrompt("subprompt_without_tools", false);

export const nestedHistorySystem = defineHook({ id: "nested_history_system", hook: "after_system_message",
  async execute(_state, system) { return system + " / rendered"; } });
export const nestedHistoryFilter = defineHook({ id: "nested_history_filter", hook: "filter_messages",
  async execute(state, messages) {
    if (!await state.getValue("nested-history-injected")) {
      await state.setValue("nested-history-injected", true);
      await state.injectMessage({ role: "user", content: "nested late input", silent: true });
    }
    return messages.filter(message => message.content !== "fixture start")
      .map(message => message.content === "a fixture answer 1" ? { ...message, content: "nested filtered answer" } : message);
  } });
export const nestedHistoryPrefilter = defineHook({ id: "nested_history_prefilter", hook: "prefilter_llm_history",
  async execute(_state, messages) {
    return messages.map(message => message.content === "nested filtered answer"
      ? { ...message, content: "nested prefiltered answer" } : message);
  } });

const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
function provider(generate: (request: ProviderRequest) => Promise<ProviderResponse>) {
  return { name: "Fixture", specificationVersion: "1" as const, generate,
    async stream(request: ProviderRequest) { return fixtureProviderStream(await generate(request)); } };
}
export const subpromptRouterModel = defineModel({ name: "subprompt_router_model", model: "subprompt-router-fixture",
  provider: () => provider(async request => {
    if (request.messages.at(-1)?.role === "tool") return { finishReason: "stop", usage, content: "fixture done" };
    const user = request.messages.at(-1)?.content;
    const task = request.messages[0]?.content === "subprompt relay"
      ? { name: "subprompt_vision", question: user, files: "/one.png" } : JSON.parse(String(user));
    return { finishReason: "tool_calls", usage, content: null,
      toolCalls: [{ id: String(task.question).startsWith("delete trace ") ? "fixture-reused-id" : crypto.randomUUID(), name: task.name,
        arguments: { question: task.question, ...(task.files === undefined ? {} : { files: task.files }),
          ...(task.discarded === undefined ? {} : { discarded: task.discarded }) } }] };
  }) });
function reader(name: string, supportsImages: boolean) {
  return defineModel({ name, model: name, capabilities: { supportsImages },
    provider: (_config, context) => {
      const base = provider(async request => {
        const state = context?.state;
        if (!state) throw Error("Missing synthetic provider context");
        const history = (await state.getValue("subprompt-observed") as ProviderRequest["messages"][] | null) ?? [];
        await state.setValue("subprompt-observed", [...history, request.messages]);
        return { finishReason: "stop", usage, content: JSON.stringify(request.messages.at(-1)?.content).includes("secret stream trace input")
          ? "fixture nested private: " + await state.env("NESTED_STREAM_FIXTURE") : "fixture read",
          ...(JSON.stringify(request.messages.at(-1)?.content).includes("trace input") ? {
            reasoning: "fixture nested reasoning", reasoningDetails: [{ type: "encrypted" as const, id: "trace-detail", data: "fixture nested opaque" }],
          } : {}) };
      });
      return { ...base, async stream(request: ProviderRequest) {
        const response = await base.generate(request);
        if (!JSON.stringify(request.messages.at(-1)?.content).includes("stream trace input"))
          return fixtureProviderStream(response);
        return (async function* (): AsyncGenerator<ProviderStreamChunk> {
          yield { type: "content-delta", delta: "fixture " };
          yield { type: "reasoning-delta", delta: "fixture nested " };
          if (JSON.stringify(request.messages.at(-1)?.content).includes("parked stream trace input")) {
            await new Promise<void>(resolve => {
              if (request.signal?.aborted) resolve();
              else request.signal?.addEventListener("abort", () => resolve(), { once: true });
            });
          }
          const until = Date.now() + 3000;
          while (!await context?.state?.getValue("continue-model-stream")) {
            request.signal?.throwIfAborted();
            if (Date.now() >= until) throw Error("Nested stream fixture gate timed out");
            await new Promise(resolve => setTimeout(resolve, 10));
          }
          if (JSON.stringify(request.messages.at(-1)?.content).includes("failed stream trace input")) {
            yield { type: "error", error: "fixture nested failure" };
            return;
          }
          yield { type: "content-delta", delta: "read" };
          yield { type: "reasoning-delta", delta: "reasoning" };
          yield { type: "finish", finishReason: "stop", usage, reasoningDetails: response.reasoningDetails };
        })();
      } };
    } });
}
export const subpromptVisionModel = reader("subprompt_vision_model", true);
export const subpromptTextModel = reader("subprompt_text_model", false);

export const subpromptObserved = defineThreadEndpoint(async (_req, state) =>
  Response.json(await state.getValue("subprompt-observed")));
export const subpromptSeed = defineThreadEndpoint(async (req, state) => {
  if (new URL(req.url).searchParams.has("secret")) {
    await state.setEnv("NESTED_STREAM_FIXTURE", "synthetic-only-nested-stream-value", { type: "secret" });
  }
  if (new URL(req.url).searchParams.has("foreign")) {
    await state.writeFile("/foreign.png", Uint8Array.of(255, 0).buffer, "image/png");
  } else {
    await state.writeFile("/one.png", Uint8Array.of(0, 255, 3).buffer, "image/png");
    await state.writeFile("/two.png", Uint8Array.of(2, 0, 255).buffer, "image/png");
    await state.writeFile("/docs/receipt.pdf", "not a real PDF", "application/pdf");
  }
  return Response.json({ ok: true });
});
