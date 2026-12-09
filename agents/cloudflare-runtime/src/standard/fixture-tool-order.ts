import { defineAgent, defineHook, defineModel, definePrompt, defineThreadEndpoint, defineTool } from "@standardagents/spec";
import type { ProviderRequest, ProviderResponse, ThreadState } from "@standardagents/spec";
import { z } from "zod";
import { fixtureProviderStream } from "./fixture-provider-stream";

const key = "TOOL_FIXTURE_SECRET";
const failureId = "fixture-failure";
const successId = "fixture-success";

async function trace(state: ThreadState, step: string) {
  const prior = (await state.getValue("tool-order-trace") as string[] | null) ?? [];
  await state.setValue("tool-order-trace", [...prior, step]);
}

export const toolOrderAgent = defineAgent({ name: "tool_order_probe", description: "Synthetic ordered tool results",
  sideA: { prompt: "tool_order_prompt", stopOnResponse: true, maxSteps: 3 }, sideB: { human: true } });
export const toolOrderPrompt = definePrompt({ name: "tool_order_prompt", model: "tool_order_model",
  toolDescription: "Inspect ordered tool calls", prompt: "Fixture tool order", includeChat: true,
  tools: ["tool_order_throw", "tool_order_follow"],
  hooks: ["order_started", "order_before", "order_failure", "order_success", "order_done", "order_filter"] });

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
    return await state.getValue("tool-order-hide-success")
      ? messages.filter(message => message.tool_call_id !== successId)
      : messages;
  } });

export const toolOrderModel = defineModel({ name: "tool_order_model", model: "tool-order-fixture",
  provider: (_config, context) => {
    async function generate(req: ProviderRequest): Promise<ProviderResponse> {
      const state = context?.state;
      if (!state) throw Error("Fixture missing thread state");
      const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
      const results = req.messages.filter(message => message.role === "tool");
      if (results.length) {
        await trace(state, "provider:results");
        await state.setValue("tool-order-provider", results);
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
      const latest = req.messages.at(-1)?.content;
      await state.setValue("tool-order-interleave", latest === "fixture interleave");
      await state.setValue("tool-order-hide-success", latest === "fixture filter result");
      await trace(state, "provider:calls");
      return { finishReason: "tool_calls", usage, content: null, toolCalls: [
        { id: failureId, name: "tool_order_throw", arguments: {} },
        { id: successId, name: "tool_order_follow", arguments: {} },
      ] };
    }
    return { name: "Fixture", specificationVersion: "1", generate,
      async stream(req) { return fixtureProviderStream(await generate(req)); } };
  } });

export const toolOrderInspect = defineThreadEndpoint(async (_req, state) => {
  const projection = await state.getValue("tool-order-projection");
  return Response.json({ trace: await state.getValue("tool-order-trace"), provider: await state.getValue("tool-order-provider"),
    ...(Array.isArray(projection) ? { projection } : {}) });
});
