import { defineAgent, defineModel, definePrompt, defineThreadEndpoint } from "@standardagents/spec";
import type { ProviderRequest, ProviderResponse } from "@standardagents/spec";
import { z } from "zod";
import { fixtureProviderStream } from "./fixture-provider-stream";

const first = "/scoped-fixture/first.bin", second = "/scoped-fixture/second.bin";
const remote = "/scoped-fixture/foreign-only.bin";

export const scopedAttachmentFixture = defineThreadEndpoint(async (req, state) => {
  const mode = new URL(req.url).searchParams.get("mode");
  if (mode === "foreign") await state.writeFile(remote, Uint8Array.of(12).buffer, "application/octet-stream");
  else if (mode === "replace") await state.writeFile(second, Uint8Array.of(7, 0, 3).buffer, "application/octet-stream");
  else if (mode === "metadata")
    await state.writeFile(second, Uint8Array.of(7, 0, 2).buffer, "application/octet-stream", { metadata: { origin: "replacement" } });
  else if (mode === "remove") await state.unlinkFile(second);
  else {
    await state.writeFile(first, Uint8Array.of(17, 0, 254).buffer, "application/octet-stream", { metadata: { origin: "scoped-parent" } });
    await state.writeFile(second, Uint8Array.of(7, 0, 2).buffer, "application/octet-stream");
  }
  return Response.json({ accepted: true });
});

export const scopedParent = defineAgent({ name: "scoped_bootstrap_parent", description: "Synthetic scoped bootstrap caller", env: { FIXTURE_CARRY_AGENT: "fixture-parent-agent", FIXTURE_CARRY_UNGRANTED: "fixture-do-not-copy" },
  sideA: { prompt: "scoped_bootstrap_parent_prompt", stopOnResponse: true, subagents: [
    { agent: "scoped_bootstrap_child", as: "account_scoped_worker", optional: "FIXTURE_FLAG_ACCOUNT",
      scopedEnv: ["FIXTURE_SCOPED_Z", "FIXTURE_SCOPED_A", "FIXTURE_CARRY_AGENT", "FIXTURE_CARRY_PROMPT",
        "FIXTURE_CARRY_THREAD", "FIXTURE_CARRY_INSTANCE", "FIXTURE_CARRY_EMPTY"], parentCommunication: "explicit", initUserMessageProperty: "task" },
    { agent: "scoped_bootstrap_child", as: "account_direct_worker", optional: "FIXTURE_FLAG_ACCOUNT",
      parentCommunication: "explicit", initUserMessageProperty: "task" },
    { agent: "account_flags_child", as: "deferred_hook", optional: "FIXTURE_FLAG_DEFERRED_HOOK", hidden: true, parentCommunication: "explicit" },
    { agent: "scoped_bootstrap_child", as: "worker", scopedEnv: ["FIXTURE_SCOPED_Z", "FIXTURE_SCOPED_A"],
      parentCommunication: "explicit", initUserMessageProperty: "task" },
    { agent: "scoped_bootstrap_child", as: "file_worker", scopedEnv: ["FIXTURE_SCOPED_Z", "FIXTURE_SCOPED_A"],
      parentCommunication: "explicit", initUserMessageProperty: "task", initAttachmentsProperty: "files" },
    { agent: "scoped_bootstrap_child", as: "named_worker", scopedEnv: ["FIXTURE_SCOPED_Z", "FIXTURE_SCOPED_A"],
      parentCommunication: "explicit", initUserMessageProperty: "task", initAttachmentsProperty: "files", initAgentNameProperty: "display" },
    { agent: "scoped_bootstrap_child", as: "waiting_worker", scopedEnv: ["FIXTURE_SCOPED_Z", "FIXTURE_SCOPED_A"],
      blocking: true, parentCommunication: "explicit", initUserMessageProperty: "task" },
  ] }, sideB: { human: true } });
export const scopedChild = defineAgent({ name: "scoped_bootstrap_child", description: "Synthetic child needing scoped variables",
  sideA: { prompt: "scoped_bootstrap_child_prompt", stopOnResponse: true }, sideB: { human: true } });
export const scopedParentPrompt = definePrompt({ name: "scoped_bootstrap_parent_prompt", toolDescription: "Request a child",
  prompt: "fixture scoped request", model: "scoped_bootstrap_model", includeChat: true, env: { FIXTURE_CARRY_PROMPT: "fixture-parent-prompt" } });
export const scopedChildPrompt = definePrompt({ name: "scoped_bootstrap_child_prompt", toolDescription: "Check scoped inputs",
  prompt: "fixture scoped child {{env.FIXTURE_SCOPED_A}} {{env.FIXTURE_SCOPED_DEFAULT}}",
  model: "scoped_bootstrap_model", includeChat: true, requiredSchema: z.object({
    task: z.string().min(1).optional(), files: z.array(z.unknown()).optional(), display: z.union([z.string(), z.number()]).optional(),
  })
    .refine(args => Boolean(args.task || args.files?.length), { path: ["task"] }),
  variables: [
    { name: "FIXTURE_SCOPED_Z", type: "secret", description: "Required synthetic value", required: true, scoped: true },
    { name: "FIXTURE_SCOPED_A", type: "secret", description: "Required synthetic value", required: true, scoped: true },
    { name: "FIXTURE_SCOPED_DEFAULT", type: "secret", description: "Synthetic value with a prompt default", required: true, scoped: true },
    { name: "FIXTURE_SCOPED_OPTIONAL", type: "secret", description: "Optional synthetic value", required: false, scoped: true },
    { name: "FIXTURE_NOT_SCOPED", type: "secret", description: "Unrelated synthetic requirement", required: true },
  ], env: { FIXTURE_SCOPED_DEFAULT: "fixture-bootstrap-default-value", FIXTURE_NOT_SCOPED: "fixture-ordinary-default" } });
export const scopedModel = defineModel({ name: "scoped_bootstrap_model", model: "scoped-fixture", provider: (_config, context) => {
  async function generate(req: ProviderRequest): Promise<ProviderResponse> {
    const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    const last = req.messages.at(-1);
    if (req.messages[0]?.content === "fixture scoped request") {
      if (last?.role !== "tool") {
        const input = typeof last?.content === "string" ? last.content : "";
        const withFiles = input.startsWith("files") || input === "named-files-rollback";
        const selected = input === "files-foreign" ? [first, remote] : input === "files-url" ? ["https://synthetic.invalid/"]
          : input === "files-inline" ? [{ data: "AA==", name: "inline.bin", mimeType: "application/octet-stream" }]
          : input === "files-over-limit" ? Array(9).fill(first) : [first, second];
        const task = input === "rollback" || input.endsWith("files-rollback") ? "scoped-task-rollback-fixture" : "scoped-task-original";
        const named = input.startsWith("named");
        const display = input === "named-blank-map" ? "   " : input === "named-number-map" ? 9
          : input === "named-missing-map" ? undefined : "  Сверка · Riga  ";
        const args = { ...(named && display !== undefined && { display }), ...(input !== "files-only" && { task }), ...(withFiles && { files: selected }) };
        return { finishReason: "tool_calls", usage, content: null, toolCalls: [{
          id: "fixture-create-scoped", name: "subagent_create", arguments: {
            agent: input === "account-direct" ? "account_direct_worker" : input === "account-scope" ? "account_scoped_worker" : input === "blocking" ? "waiting_worker" : named ? "named_worker" : withFiles ? "file_worker" : "worker",
            name: input === "named-missing-name" ? "   " : "Fixture scoped worker", arguments: input === "missing-arguments" ? {} : args },
        }] };
      }
      return { finishReason: "stop", usage, content: "fixture scoped parent finished" };
    }
    if (last?.content === "echo-scope") {
      const value = await context!.state!.env("FIXTURE_SCOPED_A");
      return { finishReason: "stop", usage, content: "scope-echo:" + value, reasoning: "scope-reason:" + value };
    }
    const values = await Promise.all(["FIXTURE_SCOPED_A", "FIXTURE_SCOPED_Z", "FIXTURE_SCOPED_DEFAULT"]
      .map(name => context?.state?.env(name)));
    const rendered = JSON.stringify(req.messages);
    const valid = values.every(value => value && !rendered.includes(value)) &&
      values[2] === "fixture-bootstrap-default-value" &&
      (last?.content === "scoped-task-original" || last?.content === "scoped-task-rollback-fixture" ||
        (Array.isArray(last?.content) && rendered.includes("[file: first.bin]") && rendered.includes("[file: second.bin]")));
    return { finishReason: "stop", usage, content: valid ? "fixture scoped child verified" : "fixture scoped child invalid" };
  }
  return { name: "Fixture", specificationVersion: "1", generate,
    async stream(req) { return fixtureProviderStream(await generate(req)); } };
} });

export const scopedEnvInspection = defineThreadEndpoint(async (_req, state) => {
  const names = ["FIXTURE_SCOPED_A", "FIXTURE_SCOPED_Z", "FIXTURE_CARRY_AGENT", "FIXTURE_CARRY_PROMPT",
    "FIXTURE_CARRY_THREAD", "FIXTURE_CARRY_INSTANCE", "FIXTURE_CARRY_EMPTY", "FIXTURE_CARRY_UNGRANTED"];
  return Response.json(Object.fromEntries(await Promise.all(names.map(async name => {
    const value = await state.env(name).catch(() => undefined);
    const digest = value === undefined ? null : Array.from(new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))),
    ).map(byte => byte.toString(16).padStart(2, "0")).join("");
    return [name, { digest, type: await state.envType(name) }];
  }))));
});

export const scopedEnvMarkText = defineThreadEndpoint(async (_req, state) => {
  const name = "FIXTURE_SCOPED_A";
  await state.setEnv(name, await state.env(name), { type: "text" });
  return Response.json({ type: await state.envType(name) });
});
