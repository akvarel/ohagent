import { defineAgent, defineModel, definePrompt, defineTool, defineThreadEndpoint } from "@standardagents/spec";
import type { ProviderRequest, ProviderResponse, ThreadState } from "@standardagents/spec";
import { z } from "zod";
import { fixtureProviderStream } from "./fixture-provider-stream";

const required = "FIXTURE_TOOL_REQUIRED";
const configured = "FIXTURE_TOOL_CONFIG_SECRET";
const outerName = "FIXTURE_PROMPT_OUTER";
const ownName = "FIXTURE_PROMPT_OWN";
const configName = "FIXTURE_PROMPT_CONFIG";
const commonName = "FIXTURE_PROMPT_COMMON";
const sharedAgentSecret = "synthetic-agent-nested-secret-2917";
const nestedInstanceSecret = "synthetic-no-network";
const nestedSecret = "synthetic-prompt-scope-secret-5432";
const configuredPromptSecret = "synthetic-prompt-config-secret-7521";
const defaultSecret = "synthetic-tool-default-secret-4379";
const throwingSecret = "synthetic-other-tool-secret-5612";
const threadSecret = "synthetic-thread-override-secret-8721";
const variable = (name: string, type: "text" | "secret", required = true) => ({ name, type, description: "Synthetic value", required });
const count = async (state: Pick<ThreadState, "getValue" | "setValue">, name: string) => {
  const prior = await state.getValue("tool-env-counts") as Record<string, number> | null;
  await state.setValue("tool-env-counts", { ...prior, [name]: (prior?.[name] ?? 0) + 1 });
};

export const toolEnvAgent = defineAgent({ name: "tool_env_probe", description: "Synthetic per-tool variable defaults",
  primary: false, env: { FIXTURE_AGENT_NESTED_SECRET: sharedAgentSecret }, sideA: { prompt: "tool_env_prompt", maxSteps: 3, stopOnResponse: true }, sideB: { human: true } });
export const toolEnvPrompt = definePrompt({ name: "tool_env_prompt", toolDescription: "Synthetic tool environment probe",
  prompt: "Run the fixture.", model: "tool_env_model", includeChat: true,
  env: { [outerName]: "outer-only", [commonName]: "outer-common" },
  tools: ["required_env_tool", { name: "configured_env_tool", env: { [configured]: defaultSecret } },
    "unconfigured_env_tool", { name: "throwing_env_tool", env: { [configured]: throwingSecret } }, "ordinary_env_tool", "nested_env_prompt", "missing_prompt_env", "nested_secret_echo", "instance_env_echo", "instance_env_caller", "nested_instance_tool_prompt", { name: "user_env_probe", env: { FIXTURE_ACCOUNT_CONFIG: "configured-tool" } }, "nested_user_env_probe",
    { name: "scoped_prompt_env", env: { [configName]: configuredPromptSecret } }, "prompt_scope_check"] });

export const nestedToolEnvPrompt = definePrompt({ name: "nested_env_prompt", toolDescription: "Nested function default probe",
  prompt: "Nested function defaults", model: "tool_env_model", includeChat: false, requiredSchema: z.object({}),
  tools: [{ name: "configured_env_tool", env: { [configured]: defaultSecret } }, "unconfigured_env_tool"] });

export const nestedInstanceToolPrompt = definePrompt({ name: "nested_instance_tool_prompt", toolDescription: "Nested tool-only declaration",
  prompt: "Nested tool instance", model: "tool_env_model", requiredSchema: z.object({}), tools: ["instance_env_echo"] });
export const instanceEnvEcho = defineTool({ description: "Synthetic instance-only declared environment", args: z.object({ mode: z.enum(["success", "error", "throw"]) }),
  variables: [variable("OPENAI_API_KEY", "secret")], async execute(state, args) {
    const value = await state.env("OPENAI_API_KEY");
    state.emit("fixture_instance_echo", { value, mode: args.mode });
    if (args.mode === "throw") throw Error("throw:" + value);
    if (args.mode === "error") return { status: "error", error: "error:" + value, stack: "stack:" + value,
      error_data: { nested: { value } } };
    return { status: "success", result: "echo:" + value };
  } });
export const instanceEnvCaller = defineTool({ description: "Direct and queued tool-only declared environment", args: z.object({}),
  uses: ["instance_env_echo"], async execute(state) {
    const expected = "[redacted:OPENAI_API_KEY]";
    const success = await state.invokeTool("instance_env_echo", { mode: "success" });
    const error = await state.invokeTool("instance_env_echo", { mode: "error" });
    let thrown = false;
    try { await state.invokeTool("instance_env_echo", { mode: "throw" }); }
    catch (e) { thrown = e instanceof Error && e.message === "throw:" + expected; }
    state.queueTool("instance_env_echo", { mode: "success" });
    return { status: "success", result: JSON.stringify({
      success: success.status === "success" && success.result === "echo:" + expected,
      error: error.status === "error" && error.error === "error:" + expected && error.stack === "stack:" + expected &&
        JSON.stringify(error.error_data) === JSON.stringify({ nested: { value: expected } }), thrown,
    }) };
  } });
const accountName = "FIXTURE_ACCOUNT_ENV";
const accountValue = "synthetic-account-owner-4271";
export const userEnvProbe = defineTool({ description: "Account env probe", args: z.object({}),
  variables: [variable(accountName, "text"), variable("FIXTURE_ACCOUNT_EMPTY", "secret")], async execute(state) {
    const precedence = await state.env(commonName) === "outer-common" &&
      await state.env("FIXTURE_AGENT_NESTED_SECRET") === sharedAgentSecret &&
      await state.env("FIXTURE_ACCOUNT_CONFIG") === "configured-tool" &&
      await state.env("FIXTURE_ACCOUNT_EMPTY") === "";
    return { status: "success", result: "account:" + await state.env(accountName) + ":" + precedence };
  } });
export const nestedUserEnvProbe = definePrompt({ name: "nested_user_env_probe", toolDescription: "Nested account probe",
  prompt: "Nested account probe", model: "tool_env_model", requiredSchema: z.object({}),
  env: { [commonName]: "nested-account-common" },
  variables: [variable(accountName, "text"), variable("FIXTURE_ACCOUNT_EMPTY", "secret")] });
export const userEnvInspect = defineThreadEndpoint(async (_req, state) => {
  const ordinary = await state.env(accountName).catch(() => undefined);
  const instance = await state.instanceEnv?.(accountName);
  return Response.json({ user: state.userId, owner: ordinary === accountValue,
    visitor: ordinary === "synthetic-account-visitor-5318", other: ordinary === "synthetic-account-other-6213",
    shadow: ordinary === "public-thread-label", instanceFallback: ordinary === "synthetic-instance-3561",
    instance: instance === "synthetic-instance-3561",
    empty: await state.env("FIXTURE_ACCOUNT_EMPTY").catch(() => undefined) === "",
    absent: await state.env("FIXTURE_ACCOUNT_ABSENT").catch(() => undefined) === undefined,
    instanceAbsent: await state.instanceEnv?.("FIXTURE_ACCOUNT_ABSENT") === undefined,
    unavailable: await state.env("FIXTURE_ACCOUNT_UNAVAILABLE").then(() => false, e => e instanceof Error && e.message === "Account environment authority unavailable"),
    unavailableInstance: await state.instanceEnv?.("FIXTURE_ACCOUNT_UNAVAILABLE") === "synthetic-fallback-3581",
  });
});
export const nestedSecretEcho = definePrompt({ name: "nested_secret_echo", toolDescription: "Synthetic nested instance secret echo",
  prompt: "Nested instance echo", model: "tool_env_model", requiredSchema: z.object({ fail: z.boolean() }),
  variables: [variable("FIXTURE_AGENT_NESTED_SECRET", "secret"), variable("OPENAI_API_KEY", "secret")] });
export const missingPromptEnv = definePrompt({ name: "missing_prompt_env", toolDescription: "Missing nested variable",
  prompt: "Missing nested variable", model: "tool_env_model", requiredSchema: z.object({}),
  variables: [variable(outerName, "secret")] });
export const scopedPromptEnv = definePrompt({ name: "scoped_prompt_env", toolDescription: "Scoped nested variable",
  prompt: "Scoped nested variable", model: "tool_env_model", requiredSchema: z.object({}),
  env: { [ownName]: nestedSecret, [commonName]: "nested-common", [configName]: "config-default-loses" },
  variables: [variable(ownName, "secret"), variable(configName, "secret")], tools: ["prompt_scope_check", "missing_prompt_env"] });
export const promptScopeCheck = defineTool({ description: "Checks current prompt environment", args: z.object({}), uses: ["missing_prompt_env"],
  async execute(state) {
    const get = (name: string) => state.env(name).catch(() => undefined);
    const own = await get(ownName);
    if (await get(outerName) === "outer-only") {
      const direct = await state.invokeTool("missing_prompt_env", {});
      await state.setValue("tool-env-direct-status", direct.status === "error" && direct.error === "Missing required variables: " + outerName ? "missing" : "unexpected");
      state.queueTool("missing_prompt_env", {});
    }
    return { status: "success", result: JSON.stringify({
      outer: await get(outerName) === "outer-only", own: own === nestedSecret,
      config: await get(configName) === configuredPromptSecret,
      common: await get(commonName) === "nested-common" ? "nested" : await get(commonName) === "outer-common" ? "outer" : "missing",
    }) };
  } });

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

export const toolEnvModel = defineModel({ name: "tool_env_model", model: "fixture-tool-env", provider: (_config, context) => {
  async function generate(req: ProviderRequest): Promise<ProviderResponse> {
    if ([defaultSecret, throwingSecret, threadSecret, nestedSecret, configuredPromptSecret, sharedAgentSecret, nestedInstanceSecret, accountValue].some(value => JSON.stringify(req).includes(value)))
      throw Error("Tool default leaked to provider");
    const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    const last = req.messages.at(-1);
    const system = req.messages[0]?.content;
    if (system === "Nested account probe") return { finishReason: "stop", usage, content: "nested account:" + await context!.state!.env(accountName) + ":" +
      (await context!.state!.env(commonName) === "nested-account-common" && await context!.state!.env("FIXTURE_ACCOUNT_EMPTY") === "") };
    if (system === "Nested tool instance" && last?.role === "user")
      return { finishReason: "tool_calls", usage, content: null, toolCalls: [
        { id: "inside-instance-echo", name: "instance_env_echo", arguments: { mode: "success" } },
      ] };
    if (system === "Nested tool instance") return { finishReason: "stop", usage, content: "nested tool done" };
    if (system === "Nested instance echo") {
      const state = context!.state!;
      const values = [await state.env("FIXTURE_AGENT_NESTED_SECRET"), await state.env("OPENAI_API_KEY")];
      if (JSON.parse(String(last?.content)).fail) throw Error("nested error:" + values.join("|"));
      return { finishReason: "stop", usage, content: "nested echo:" + values.join("|"), reasoning: "nested reason:" + values.join("|") };
    }
    if (system === "Missing nested variable") {
      await count(context!.state!, "missingPromptProvider");
      return { finishReason: "stop", usage, content: "unexpected-missing-prompt" };
    }
    if (system === "Scoped nested variable") {
      if (last?.role === "user") {
        await count(context!.state!, "scopedPromptProvider");
        return { finishReason: "tool_calls", usage, content: null, toolCalls:
          ["prompt_scope_check", "missing_prompt_env"].map(name => ({ id: "inside-" + name, name, arguments: {} })) };
      }
      return { finishReason: "stop", usage, content: "scope-result:" + nestedSecret };
    }
    if (last?.role === "user") {
      if (last.content === "account scope")
        return { finishReason: "tool_calls", usage, content: null, toolCalls: [
          { id: "account-tool", name: "user_env_probe", arguments: {} },
          { id: "account-nested", name: "nested_user_env_probe", arguments: {} },
        ] };
      if (last.content === "tool instance scope")
        return { finishReason: "tool_calls", usage, content: null, toolCalls: [
          { id: "instance-echo-success", name: "instance_env_echo", arguments: { mode: "success" } },
          { id: "instance-echo-error", name: "instance_env_echo", arguments: { mode: "error" } },
          { id: "instance-caller", name: "instance_env_caller", arguments: {} },
          { id: "instance-nested", name: "nested_instance_tool_prompt", arguments: {} },
        ] };
      if (last.content === "nested secret success" || last.content === "nested secret error")
        return { finishReason: "tool_calls", usage, content: null, toolCalls: [
          { id: String(last.content), name: "nested_secret_echo", arguments: { fail: last.content === "nested secret error" } },
        ] };
      const nested = req.messages[0]?.content === "Nested function defaults";
      const names = last.content === "prompt-scope" ? ["missing_prompt_env", "scoped_prompt_env", "prompt_scope_check"] : nested ? ["configured_env_tool", "unconfigured_env_tool"] : last.content === "nested-default" ?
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
export const toolEnvSet = defineThreadEndpoint(async (req, state) => {
  if (new URL(req.url).searchParams.has("public-agent")) {
    await state.setEnv("FIXTURE_AGENT_NESTED_SECRET", "public-agent-label", { type: "text" });
    return Response.json({ accepted: true });
  }
  await state.setEnv(required, "", { type: "text" });
  await state.setEnv(configured, threadSecret, { type: "secret" });
  return Response.json({ accepted: true });
});
