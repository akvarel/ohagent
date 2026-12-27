import { defineAgent, defineModel, definePrompt, defineTool, defineThreadEndpoint } from "@standardagents/spec";
import type { ProviderRequest, ProviderResponse, ThreadState } from "@standardagents/spec";
import { z } from "zod";
import { fixtureProviderStream } from "./fixture-provider-stream";

const required = "FIXTURE_TOOL_REQUIRED";
const configured = "FIXTURE_TOOL_CONFIG_SECRET";
const defaultSecret = "synthetic-tool-default-secret-4379";
const throwingSecret = "synthetic-other-tool-secret-5612";
const threadSecret = "synthetic-thread-override-secret-8721";
const variable = (name: string, type: "text" | "secret", required = true) => ({ name, type, description: "Synthetic value", required });
const count = async (state: Pick<ThreadState, "getValue" | "setValue">, name: string) => {
  const prior = await state.getValue("tool-env-counts") as Record<string, number> | null;
  await state.setValue("tool-env-counts", { ...prior, [name]: (prior?.[name] ?? 0) + 1 });
};

export const toolEnvAgent = defineAgent({ name: "tool_env_probe", description: "Synthetic per-tool variable defaults",
  primary: false, sideA: { prompt: "tool_env_prompt", maxSteps: 3, stopOnResponse: true }, sideB: { human: true } });
export const toolEnvPrompt = definePrompt({ name: "tool_env_prompt", toolDescription: "Synthetic tool environment probe",
  prompt: "Run the fixture.", model: "tool_env_model", includeChat: true,
  tools: ["required_env_tool", { name: "configured_env_tool", env: { [configured]: defaultSecret } },
    "unconfigured_env_tool", { name: "throwing_env_tool", env: { [configured]: throwingSecret } }, "ordinary_env_tool", "nested_env_prompt"] });

export const nestedToolEnvPrompt = definePrompt({ name: "nested_env_prompt", toolDescription: "Nested function default probe",
  prompt: "Nested function defaults", model: "tool_env_model", includeChat: false, requiredSchema: z.object({}),
  tools: [{ name: "configured_env_tool", env: { [configured]: defaultSecret } }, "unconfigured_env_tool"] });

export const requiredEnvTool = defineTool({ description: "Requires a text value", args: z.object({}),
  variables: [variable(required, "text"), variable("FIXTURE_TOOL_OPTIONAL", "text", false)],
  async execute(state) {
    await count(state, "required");
    return { status: "success", result: JSON.stringify({ empty: await state.env(required) === "",
      optionalMissing: await state.env("FIXTURE_TOOL_OPTIONAL").catch(() => undefined) === undefined }) };
  } });
export const configuredEnvTool = defineTool({ description: "Uses its own default", args: z.object({}), uses: ["unconfigured_env_tool"],
  variables: [variable(configured, "secret")], async execute(state) {
    await count(state, "configured");
    const value = await state.env(configured);
    await state.setValue("configured-origin", value === defaultSecret ? "default" : value === threadSecret ? "thread" : "unexpected");
    state.emit("fixture_tool_default_park", { value });
    if (value === defaultSecret) await new Promise(resolve => setTimeout(resolve, 600));
    const direct = await state.invokeTool("unconfigured_env_tool", {});
    await state.setValue("tool-env-direct-status", direct.status);
    state.queueTool("unconfigured_env_tool", {});
    return { status: "success", result: "configured:" + value };
  } });
export const unconfiguredEnvTool = defineTool({ description: "Has no per-call default", args: z.object({}),
  variables: [variable(configured, "secret")], async execute(state) {
    await count(state, "unconfigured");
    return { status: "success", result: "unconfigured:" + await state.env(configured) };
  } });
export const throwingEnvTool = defineTool({ description: "Throws with a configured synthetic credential", args: z.object({}),
  variables: [variable(configured, "secret")], async execute(state) {
    await count(state, "throwing");
    const value = await state.env(configured);
    await state.setValue("throwing-origin", value === throwingSecret ? "default" : value === threadSecret ? "thread" : "unexpected");
    throw Error("throwing:" + value);
  } });
export const ordinaryEnvTool = defineTool({ description: "Tests no accidental sibling defaults", args: z.object({}), async execute(state) {
  await count(state, "ordinary");
  const present = await state.env(configured).catch(() => undefined) !== undefined;
  return { status: "success", result: "ordinary:" + present };
} });

export const toolEnvModel = defineModel({ name: "tool_env_model", model: "fixture-tool-env", provider: () => {
  async function generate(req: ProviderRequest): Promise<ProviderResponse> {
    if ([defaultSecret, throwingSecret, threadSecret].some(value => JSON.stringify(req).includes(value)))
      throw Error("Tool default leaked to provider");
    const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    const last = req.messages.at(-1);
    if (last?.role === "user") {
      const nested = req.messages[0]?.content === "Nested function defaults";
      const names = nested ? ["configured_env_tool", "unconfigured_env_tool"] : last.content === "nested-default" ?
        ["nested_env_prompt"] : ["required_env_tool", "configured_env_tool", "unconfigured_env_tool", "throwing_env_tool", "ordinary_env_tool"];
      return { finishReason: "tool_calls", usage, content: null, toolCalls:
        names.map(name => ({ id: String(last.content) + "-" + name, name, arguments: {} })) };
    }
    return { finishReason: "stop", usage, content: "tool-env-done" };
  }
  return { name: "Fixture", specificationVersion: "1", generate, async stream(req) { return fixtureProviderStream(await generate(req)); } };
} });

export const toolEnvInspect = defineThreadEndpoint(async (_req, state) => Response.json({
  counts: await state.getValue("tool-env-counts"),
  directStatus: await state.getValue("tool-env-direct-status"),
  configuredPresent: await state.env(configured).catch(() => undefined) !== undefined,
  configuredOrigin: await state.getValue("configured-origin"), throwingOrigin: await state.getValue("throwing-origin"),
}));
export const toolEnvSet = defineThreadEndpoint(async (_req, state) => {
  await state.setEnv(required, "", { type: "text" });
  await state.setEnv(configured, threadSecret, { type: "secret" });
  return Response.json({ accepted: true });
});
