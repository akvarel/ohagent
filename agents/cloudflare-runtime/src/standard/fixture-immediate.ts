import { defineAgent, defineModel, definePrompt, defineThreadEndpoint } from "@standardagents/spec";
import type { ProviderRequest, ProviderResponse } from "@standardagents/spec";
import { fixtureProviderStream } from "./fixture-provider-stream";

export const immediateParent = defineAgent({ name: "immediate_object_probe", description: "Synthetic scoped child bootstrap",
  sideA: { prompt: "immediate_parent_prompt", stopOnResponse: true, subagents: [
    { agent: "immediate_child_probe", as: "internal", hidden: true, optional: "IMMEDIATE_OBJECT_ENABLED",
      immediate: { nameEnv: "IMMEDIATE_OBJECT_NAME", descriptionEnv: "IMMEDIATE_OBJECT_DESCRIPTION",
        scopedEnv: ["IMMEDIATE_OBJECT_VALUE"] } },
    { agent: "child_probe", as: "peer", immediate: true },
  ] }, sideB: { human: true } });
export const immediateChild = defineAgent({ name: "immediate_child_probe", description: "Synthetic immediate child",
  sideA: { prompt: "immediate_child_prompt", stopOnResponse: true }, sideB: { human: true } });
export const immediateParentPrompt = definePrompt({ name: "immediate_parent_prompt", toolDescription: "Inspect child surface",
  prompt: "fixture parent", model: "immediate_model", includeChat: true });
export const immediateChildPrompt = definePrompt({ name: "immediate_child_prompt", toolDescription: "Inspect scoped environment",
  prompt: [
    { type: "text", content: "fixture child {{env.IMMEDIATE_OBJECT_VALUE}} / " },
    { type: "env", property: "IMMEDIATE_OBJECT_VALUE" },
  ], variables: [{ name: "IMMEDIATE_OBJECT_VALUE", description: "Synthetic per-child value", type: "secret", required: false, scoped: true }],
  model: "immediate_model", includeChat: true });
export const immediateModel = defineModel({ name: "immediate_model", model: "immediate-fixture", provider: (_config, context) => {
  async function generate(req: ProviderRequest): Promise<ProviderResponse> {
    const state = context?.state;
    if (!state) throw Error("Missing fixture thread state");
    const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    const parent = req.messages[0]?.content === "fixture parent";
    const tools = JSON.stringify(req.tools ?? []);
    const toolResult = req.messages.find(message => message.role === "tool" && message.toolName === "subagents");
    if (parent && !toolResult)
      return { finishReason: "tool_calls", usage, content: null,
        toolCalls: [{ id: "fixture-list-immediate", name: "subagents", arguments: {} }] };
    const name = "IMMEDIATE_OBJECT_VALUE";
    const value = await state.env(name).catch(() => undefined);
    // Persist only booleans. A fixture reporting a leak must not echo the value.
    await state.setValue("immediate-observed", {
      secretInRequest: value !== undefined && (JSON.stringify(req.messages) + tools).includes(value),
      hiddenInTools: tools.includes('"internal"') || tools.includes("internal:"),
      listed: toolResult && typeof toolResult.content === "string" ?
        (JSON.parse(toolResult.content) as { relationship: string }[]).map(row => row.relationship) : [],
    });
    return { finishReason: "stop", usage, content: "fixture-observed-immediate" };
  }
  return { name: "Fixture", specificationVersion: "1", generate,
    async stream(req) { return fixtureProviderStream(await generate(req)); } };
} });

export const immediateInspection = defineThreadEndpoint(async (_req, state) => {
  const value = await state.env("IMMEDIATE_OBJECT_VALUE").catch(() => undefined);
  const digest = value === undefined ? null : Array.from(new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))),
  ).map(byte => byte.toString(16).padStart(2, "0")).join("");
  return Response.json({
    digest,
    observed: await state.getValue("immediate-observed"),
    shared: await state.env("IMMEDIATE_SHARED_LABEL").catch(() => null),
    children: state.children.map(entry => ({ id: entry.reference, relationship: entry.relationship,
      name: entry.threadName, description: entry.description, arguments: entry.initialArguments })),
  });
});

export const immediateUpdate = defineThreadEndpoint(async (req, state) => {
  const { value } = await req.json<{ value: string }>();
  await state.setEnv("IMMEDIATE_OBJECT_VALUE", value);
  await state.setEnv("IMMEDIATE_SHARED_LABEL", "fixture-shared", { type: "text" });
  return Response.json({ accepted: true });
});
