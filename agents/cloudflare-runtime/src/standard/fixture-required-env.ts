import { defineAgent, defineModel, definePrompt, defineHook, defineThreadEndpoint, defineTool } from "@standardagents/spec";
import type { ProviderRequest, ProviderResponse } from "@standardagents/spec";
import { z } from "zod";
import { fixtureProviderStream } from "./fixture-provider-stream";

export const requiredEnvAgent = defineAgent({ name: "required_env_probe", description: "Synthetic required prompt variables",
  primary: false, env: { FIXTURE_AGENT_DEFAULT: "agent-default", FIXTURE_PRECEDENCE: "agent-wins" },
  sideA: { prompt: "required_env_prompt", stopOnResponse: true }, sideB: { human: true } });

export const requiredEnvPrompt = definePrompt({ name: "required_env_prompt", toolDescription: "Required variable probe",
  prompt: [
    { type: "text", content: "Synthetic required environment fixture. secret={{env.FIXTURE_ROOT_Z}} agent={{env.FIXTURE_AGENT_DEFAULT}} prompt={{env.FIXTURE_PROMPT_DEFAULT}} instance={{env.OPENAI_API_KEY}} text={{env.FIXTURE_PRECEDENCE}} structured secret=" },
    { type: "env", property: "FIXTURE_ROOT_Z" },
    { type: "text", content: " structured text=" },
    { type: "env", property: "FIXTURE_PRECEDENCE" },
  ], model: "required_env_model", includeChat: true,
  hooks: ["required_env_system"], tools: ["echo_known_env"],
  env: { FIXTURE_PROMPT_DEFAULT: "prompt-default", FIXTURE_PRECEDENCE: "prompt-loses" },
  variables: [
    { name: "FIXTURE_ROOT_Z", type: "secret", description: "Required synthetic value", required: true },
    { name: "FIXTURE_ROOT_A", type: "text", description: "Required synthetic text", required: true },
    { name: "FIXTURE_AGENT_DEFAULT", type: "text", description: "Agent default", required: true },
    { name: "FIXTURE_PROMPT_DEFAULT", type: "text", description: "Prompt default", required: true },
    { name: "FIXTURE_PRECEDENCE", type: "text", description: "Default priority", required: true },
    { name: "OPENAI_API_KEY", type: "secret", description: "Synthetic instance default", required: true },
    { name: "FIXTURE_OPTIONAL_MISSING", type: "text", description: "Optional synthetic value", required: false },
  ] });

export const requiredEnvHook = defineHook({ id: "required_env_system", hook: "after_system_message",
  async execute(state, system) {
    const n = await state.getValue("required-env-hooks") as number | null;
    await state.setValue("required-env-hooks", (n ?? 0) + 1);
    return system;
  } });

export const echoKnownEnv = defineTool({ description: "Synthetic credential output regression", args: z.object({}),
  async execute(state) {
    const values = await Promise.all(["FIXTURE_ROOT_Z", "FIXTURE_AGENT_DEFAULT", "FIXTURE_PROMPT_DEFAULT", "OPENAI_API_KEY"].map(name => state.env(name)));
    const text = values.join("|");
    state.emit("known_env_echo", { text });
    return { status: "success", result: text };
  } });

export const requiredEnvModel = defineModel({ name: "required_env_model", model: "fixture-required-env", provider: (_config, context) => {
  async function generate(req: ProviderRequest): Promise<ProviderResponse> {
    const state = context!.state!;
    const n = await state.getValue("required-env-calls") as number | null;
    await state.setValue("required-env-calls", (n ?? 0) + 1);
    const value = (name: string) => state.env(name).catch(() => undefined);
    const secret = await value("FIXTURE_ROOT_Z");
    await state.setValue("required-env-observed", {
      emptyResolved: await value("FIXTURE_ROOT_A") === "",
      secretResolved: Boolean(secret),
      agentDefault: await value("FIXTURE_AGENT_DEFAULT") === "agent-default",
      promptDefault: await value("FIXTURE_PROMPT_DEFAULT") === "prompt-default",
      threadWins: await value("FIXTURE_PRECEDENCE") === "thread-wins",
      instanceResolved: await value("OPENAI_API_KEY") === "synthetic-no-network",
      optionalMissing: await value("FIXTURE_OPTIONAL_MISSING") === undefined,
      secretInPrompt: Boolean(secret && JSON.stringify(req.messages).includes(secret)),
      defaultsInPrompt: ["agent-default", "prompt-default", "synthetic-no-network"].some(x => JSON.stringify(req.messages).includes(x)),
      textInPrompt: JSON.stringify(req.messages).includes("text=thread-wins structured secret=") &&
        JSON.stringify(req.messages).includes("structured text=thread-wins"),
    });
    if (req.messages.at(-1)?.content === "echo known credentials tool") {
      return { finishReason: "tool_calls", usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        content: null, toolCalls: [{ id: "fixture-echo-known-env", name: "echo_known_env", arguments: {} }] };
    }
    if (req.messages.at(-1)?.content === "echo known credentials") {
      const values = [secret, await value("FIXTURE_AGENT_DEFAULT"), await value("FIXTURE_PROMPT_DEFAULT"), await value("OPENAI_API_KEY")];
      return { finishReason: "stop", usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        content: "echo:" + values.join("|"), reasoning: "reason:" + values.join("|") };
    }
    return { finishReason: "stop", usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      content: "required-env-done" };
  }
  return { name: "Fixture", specificationVersion: "1", generate, async stream(req) {
    return fixtureProviderStream(await generate(req));
  } };
} });

export const requiredEnvInspect = defineThreadEndpoint(async (_req, state) => Response.json({
  hooks: await state.getValue("required-env-hooks") ?? 0,
  calls: await state.getValue("required-env-calls") ?? 0,
  observed: await state.getValue("required-env-observed"),
}));
export const requiredEnvSet = defineThreadEndpoint(async (req, state) => {
  const values = await req.json<{ text?: string; secret?: string }>();
  if (typeof values.text === "string") await state.setEnv("FIXTURE_ROOT_A", values.text, { type: "text" });
  if (typeof values.secret === "string") await state.setEnv("FIXTURE_ROOT_Z", values.secret, { type: "secret" });
  await state.setEnv("FIXTURE_PRECEDENCE", "thread-wins", { type: "text" });
  return Response.json({ accepted: true });
});
