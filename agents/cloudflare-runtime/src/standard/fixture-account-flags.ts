import { defineAgent, defineHook, defineModel, definePrompt, defineThreadEndpoint, defineTool } from "@standardagents/spec";
import type { ProviderRequest, ProviderResponse } from "@standardagents/spec";
import { z } from "zod";
import { fixtureProviderStream } from "./fixture-provider-stream";

export const accountFlagsAgent = defineAgent({ name: "account_flags_probe", primary: false, description: "Synthetic account flag coordinator",
  env: { FIXTURE_FLAG_AGENT: "1" }, sideA: { prompt: "account_flags_prompt", maxSteps: 5, stopOnResponse: true, subagents: [
    { agent: "account_flags_child", as: "account_immediate", immediate: true, optional: "FIXTURE_FLAG_ACCOUNT", parentCommunication: "explicit" },
    { agent: "account_flags_child", as: "account_visible", optional: "FIXTURE_FLAG_ACCOUNT", parentCommunication: "explicit" },
    { agent: "account_flags_child", as: "account_hidden", hidden: true, optional: "FIXTURE_FLAG_ACCOUNT", parentCommunication: "explicit" },
    { agent: "account_flags_child", as: "account_veto", optional: "FIXTURE_FLAG_VETO", parentCommunication: "explicit" },
    { agent: "account_flags_child", as: "agent_enabled", optional: "FIXTURE_FLAG_AGENT", parentCommunication: "explicit" },
    { agent: "account_flags_child", as: "prompt_enabled", optional: "FIXTURE_FLAG_PROMPT", parentCommunication: "explicit" },
  ] }, sideB: { human: true } });

export const accountFlagsChild = defineAgent({ name: "account_flags_child", primary: false, exposeAsTool: true,
  description: "Synthetic child contributing a hook", toolDescription: "Synthetic composed child", parentHooks: [
    { hook: "account_flags_hook", reason: "Mark each enabled relationship", stage: "before_parent" },
    { hook: "account_flags_creation_hook", reason: "Mark at-rest relationship selection" },
    { hook: "account_flags_child_created", reason: "Require a parent creation hook" },
  ], sideA: { handler: "mirror" }, sideB: { human: true } });
export const accountFlagsHook = defineHook({ id: "account_flags_hook", hook: "after_system_message",
  execute(_state, system, context) {
    if (context.source.kind !== "child") throw Error("Missing child hook provenance");
    return system + "|" + context.source.relationshipName;
  } });
export const accountFlagsCreationHook = defineHook({ id: "account_flags_creation_hook", hook: "after_thread_created",
  async execute(state, context) {
    if (context.source.kind !== "child") throw Error("Missing child hook provenance");
    const prior = await state.getValue("account-creation-hooks") as string[] | null;
    await state.setValue("account-creation-hooks", [...(prior ?? []), context.source.relationshipName]);
  } });
export const accountFlagsChildCreated = defineHook({ id: "account_flags_child_created", hook: "after_subagent_created",
  async execute(state) { await state.setValue("account-child-hook-executed", true); } });
export const accountFlagsSet = defineThreadEndpoint(async (req, state) => {
  const name = new URL(req.url).searchParams.has("enable-hook") ? "FIXTURE_FLAG_DEFERRED_HOOK" : "FIXTURE_FLAG_ACCOUNT";
  await state.setEnv(name, name === "FIXTURE_FLAG_DEFERRED_HOOK" ? "yes" : "false");
  return Response.json({ accepted: true });
});
export const accountFlagsPrompt = definePrompt({ name: "account_flags_prompt", toolDescription: "Account flag fixture", model: "account_flags_model",
  prompt: "Account flags", env: { FIXTURE_FLAG_PROMPT: "YES" }, includeChat: true, includePastTools: false,
  tools: ["account_flags_flip", "account_flags_nested"] });
export const accountFlagsNested = definePrompt({ name: "account_flags_nested", toolDescription: "Nested flag scope",
  model: "account_flags_model", prompt: "Nested flags", requiredSchema: z.object({}), env: { FIXTURE_FLAG_PROMPT: "false" } });
export const accountFlagsFlip = defineTool({ description: "Disable one flag after code creates a hidden child and queues a child", args: z.object({}),
  uses: ["subagent_create"], async execute(state) {
    const direct = await state.invokeTool("subagent_create", { agent: "account_hidden", name: "direct hidden" });
    state.queueTool("subagent_create", { agent: "account_visible", name: "queued rejected" });
    await state.setEnv("FIXTURE_FLAG_ACCOUNT", "false");
    return { status: "success", result: "direct:" + direct.status };
  } });
export const accountFlagsModel = defineModel({ name: "account_flags_model", model: "account-flags-fixture", provider: (_config, context) => {
  async function generate(req: ProviderRequest): Promise<ProviderResponse> {
    const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    const system = String(req.messages[0]?.content);
    const hooks = system.split("|").slice(1);
    const create = req.tools?.find(tool => tool.function.name === "subagent_create");
    const visible = (create?.function.parameters as { properties?: { agent?: { enum?: string[] } } })?.properties?.agent?.enum ?? [];
    const last = req.messages.at(-1);
    if (system.startsWith("Nested flags"))
      return { finishReason: "stop", usage, content: JSON.stringify({ hooks, visible }) };
    if (last?.role === "user" && last.content === "flip account flags") {
      // Record the actual first provider schema, not what the fixture expects.
      await context!.state!.setValue("account-before-flip", { hooks, visible });
      return { finishReason: "tool_calls", usage, content: null, toolCalls: [
        { id: "account-nested", name: "account_flags_nested", arguments: {} },
        { id: "account-flip", name: "account_flags_flip", arguments: {} },
        { id: "account-stale", name: "subagent_create", arguments: { agent: "account_visible", name: "stale model" } },
      ] };
    }
    return { finishReason: "stop", usage, content: JSON.stringify({ hooks, visible }) };
  }
  return { name: "Fixture", specificationVersion: "1", generate, async stream(req) { return fixtureProviderStream(await generate(req)); } };
} });
export const accountFlagsInspect = defineThreadEndpoint(async (_req, state) => Response.json({
  creationHooks: await state.getValue("account-creation-hooks"), beforeFlip: await state.getValue("account-before-flip"),
  children: state.children.map(child => ({ relationship: child.relationship, reference: child.reference })),
  queuedClaims: (await state.getMessages({ includeSilent: true })).messages.filter(m => m.metadata?.queued_tool)
    .flatMap(m => JSON.parse(m.tool_calls ?? "[]").map((call: { id: string; function: { arguments: string } }) =>
      ({ id: call.id, arguments: JSON.parse(call.function.arguments) }))),
}));
