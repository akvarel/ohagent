import { defineAgent, defineModel, definePrompt } from "@standardagents/spec";
import type { ProviderRequest, ProviderResponse } from "@standardagents/spec";
import { z } from "zod";
import { fixtureProviderStream } from "./fixture-provider-stream";

export const scopedParent = defineAgent({ name: "scoped_bootstrap_parent", description: "Synthetic scoped bootstrap caller",
  sideA: { prompt: "scoped_bootstrap_parent_prompt", stopOnResponse: true, subagents: [
    { agent: "scoped_bootstrap_child", as: "worker", scopedEnv: ["FIXTURE_SCOPED_Z", "FIXTURE_SCOPED_A"],
      parentCommunication: "explicit", initUserMessageProperty: "task" },
    { agent: "scoped_bootstrap_child", as: "waiting_worker", scopedEnv: ["FIXTURE_SCOPED_Z", "FIXTURE_SCOPED_A"],
      blocking: true, parentCommunication: "explicit", initUserMessageProperty: "task" },
  ] }, sideB: { human: true } });
export const scopedChild = defineAgent({ name: "scoped_bootstrap_child", description: "Synthetic child needing scoped variables",
  sideA: { prompt: "scoped_bootstrap_child_prompt", stopOnResponse: true }, sideB: { human: true } });
export const scopedParentPrompt = definePrompt({ name: "scoped_bootstrap_parent_prompt", toolDescription: "Request a child",
  prompt: "fixture scoped request", model: "scoped_bootstrap_model", includeChat: true });
export const scopedChildPrompt = definePrompt({ name: "scoped_bootstrap_child_prompt", toolDescription: "Check scoped inputs",
  prompt: "fixture scoped child {{env.FIXTURE_SCOPED_A}} {{env.FIXTURE_SCOPED_DEFAULT}}",
  model: "scoped_bootstrap_model", includeChat: true, requiredSchema: z.object({ task: z.string().min(1) }),
  variables: [
    { name: "FIXTURE_SCOPED_Z", type: "secret", description: "Required synthetic value", required: true, scoped: true },
    { name: "FIXTURE_SCOPED_A", type: "secret", description: "Required synthetic value", required: true, scoped: true },
    { name: "FIXTURE_SCOPED_DEFAULT", type: "secret", description: "Synthetic value with a prompt default", required: true, scoped: true },
    { name: "FIXTURE_SCOPED_OPTIONAL", type: "secret", description: "Optional synthetic value", required: false, scoped: true },
    { name: "FIXTURE_NOT_SCOPED", type: "secret", description: "Unrelated synthetic requirement", required: true },
  ], env: { FIXTURE_SCOPED_DEFAULT: "fixture-bootstrap-default-value" } });
export const scopedModel = defineModel({ name: "scoped_bootstrap_model", model: "scoped-fixture", provider: (_config, context) => {
  async function generate(req: ProviderRequest): Promise<ProviderResponse> {
    const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    const last = req.messages.at(-1);
    if (req.messages[0]?.content === "fixture scoped request") {
      if (last?.role !== "tool")
        return { finishReason: "tool_calls", usage, content: null, toolCalls: [{
          id: "fixture-create-scoped", name: "subagent_create", arguments: { agent: last?.content === "blocking" ? "waiting_worker" : "worker", name: "Fixture scoped worker",
            arguments: last?.content === "missing-arguments" ? {} : { task: last?.content === "rollback"
              ? "scoped-task-rollback-fixture" : "scoped-task-original" } },
        }] };
      return { finishReason: "stop", usage, content: "fixture scoped parent finished" };
    }
    const values = await Promise.all(["FIXTURE_SCOPED_A", "FIXTURE_SCOPED_Z", "FIXTURE_SCOPED_DEFAULT"]
      .map(name => context?.state?.env(name)));
    const rendered = JSON.stringify(req.messages);
    const valid = values.every(value => value && !rendered.includes(value)) &&
      values[2] === "fixture-bootstrap-default-value" &&
      (last?.content === "scoped-task-original" || last?.content === "scoped-task-rollback-fixture");
    return { finishReason: "stop", usage, content: valid ? "fixture scoped child verified" : "fixture scoped child invalid" };
  }
  return { name: "Fixture", specificationVersion: "1", generate,
    async stream(req) { return fixtureProviderStream(await generate(req)); } };
} });
