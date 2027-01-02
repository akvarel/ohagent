import { defineAgent, defineHandler, defineModel, definePrompt, defineTool } from "@standardagents/spec";
import type { ProviderRequest, ProviderResponse } from "@standardagents/spec";
import { z } from "zod";
import { fixtureProviderStream } from "./fixture-provider-stream";

export const lifecycleQueueAgent = defineAgent({ name: "lifecycle_queue_probe", description: "Synthetic named lifecycle calls",
  primary: false, sideA: { prompt: "lifecycle_queue_prompt", maxSteps: 4, stopOnResponse: true, subagents: [
    { agent: "child_probe", as: "private_direct", hidden: true, maxInstances: 1, initUserMessageProperty: "task" },
    { agent: "child_probe", as: "private_queued", hidden: true, maxInstances: 1, initUserMessageProperty: "task" },
    { agent: "child_probe", as: "visible_child", maxInstances: 1, initUserMessageProperty: "task" },
    { agent: "child_probe", as: "disabled_child", hidden: true, optional: "LIFECYCLE_DISABLED_FIXTURE" },
  ] }, sideB: { human: true } });

export const lifecycleQueuePrompt = definePrompt({ name: "lifecycle_queue_prompt", toolDescription: "Synthetic lifecycle probe",
  prompt: "Run the fixture.", model: "lifecycle_queue_model", tools: ["queue_lifecycle"], includeChat: true });

export const lifecycleQueueTool = defineTool({ description: "Invoke and queue internal lifecycle calls", args: z.object({}),
  uses: ["subagent_create", "subagent_message", "subagents"], async execute(state) {
    const direct = await state.invokeTool("subagent_create",
      { agent: "private_direct", name: "direct", arguments: { task: "direct-initial" } });
    if (direct.status !== "success") return direct;
    state.queueTool("subagent_create", { agent: "private_queued", name: "queued", arguments: { task: "queue-initial" } });
    state.queueTool("subagent_message", { agent: "private_queued", message: "queue-next" });
    state.queueTool("subagent_create", { agent: "visible_child", name: "visible", arguments: { task: "visible-initial" } });
    state.queueTool("subagents", {});
    state.queueTool("subagent_create", { agent: "disabled_child", name: "disabled" });
    state.queueTool("subagent_create", { agent: "private_queued", name: "duplicate" });
    return { status: "success", result: direct.result };
  } });

export const lifecycleQueueModel = defineModel({ name: "lifecycle_queue_model", model: "fixture-lifecycle", provider: () => {
  async function generate(req: ProviderRequest): Promise<ProviderResponse> {
    const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    const tools = JSON.stringify(req.tools ?? []);
    if (!tools.includes("visible_child") || /private_direct|private_queued|disabled_child/.test(tools))
      throw Error("Hidden or disabled lifecycle relationship exposed to a model");
    const last = req.messages.at(-1);
    if (last?.role === "user" && last.content === "lifecycle-queue")
      return { finishReason: "tool_calls", usage, content: null,
        toolCalls: [{ id: "fixture-queue-lifecycle", name: "queue_lifecycle", arguments: {} }] };
    if (last?.role === "user" && last.content === "lifecycle-guess")
      return { finishReason: "tool_calls", usage, content: null, toolCalls: [
        { id: "fixture-guess-create", name: "subagent_create", arguments: { agent: "private_queued", name: "spoof" } },
        { id: "fixture-guess-message", name: "subagent_message", arguments: { agent: "private_queued", message: "spoof" } },
        { id: "fixture-model-list", name: "subagents", arguments: {} },
      ] };
    return { finishReason: "stop", usage, content: "lifecycle-fixture-done" };
  }
  return { name: "Fixture", specificationVersion: "1", generate, async stream(req) {
    return fixtureProviderStream(await generate(req));
  } };
} });

export const lifecycleQueueHandlerAgent = defineAgent({ name: "lifecycle_queue_handler", description: "Synthetic handler queued lifecycle",
  primary: false, sideA: { handler: "lifecycle_queue_handler", subagents: [
    { agent: "child_probe", as: "handler_hidden", hidden: true, maxInstances: 1, initUserMessageProperty: "task" },
  ] }, sideB: { human: true } });

export const lifecycleQueueHandler = defineHandler({ description: "Park after accepting queued lifecycle calls",
  async execute(state, input) {
    if (input.content !== "handler-lifecycle-park") return;
    state.queueTool("subagent_create", { agent: "handler_hidden", name: "hidden", arguments: { task: "handler-first" } });
    state.queueTool("subagent_message", { agent: "handler_hidden", message: "handler-next" });
    state.queueTool("subagents", {});
    state.emit("fixture_lifecycle_queued", { count: 3 });
    await new Promise<void>(() => {});
  } });
