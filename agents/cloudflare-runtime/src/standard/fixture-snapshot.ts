import { defineAgent, defineHook, defineModel, definePrompt } from "@standardagents/spec";
import type { ProviderRequest, ProviderResponse, ThreadState } from "@standardagents/spec";
import { fixtureProviderStream } from "./fixture-provider-stream";

const trace = async (state: ThreadState, step: string) => {
  const steps = (await state.getValue("snapshot-steps") as string[] | null) ?? [];
  await state.setValue("snapshot-steps", [...steps, step]);
};
const before = "snapshot:before";
const after = "snapshot:after";

export const snapshotAgent = defineAgent({ name: "snapshot_probe", description: "Synthetic history snapshot",
  sideA: { prompt: "snapshot_prompt", stopOnResponse: true }, sideB: { human: true } });
export const snapshotPrompt = definePrompt({ name: "snapshot_prompt", toolDescription: "Inspect context assembly",
  prompt: "fixture system", model: "snapshot_model", includeChat: true,
  hooks: ["snapshot_system", "snapshot_filter", "snapshot_prefilter"] });

export const snapshotSystem = defineHook({ id: "snapshot_system", hook: "after_system_message",
  async execute(state, system) {
    await trace(state, "system");
    if (!await state.getValue("snapshot-before-written")) {
      await state.setValue("snapshot-before-written", true);
      await state.injectMessage({ role: "user", content: before, silent: true, metadata: { nested: { marker: "original" } } });
    }
    return system + " / rendered";
  } });
export const snapshotFilter = defineHook({ id: "snapshot_filter", hook: "filter_messages",
  async execute(state, messages) {
    await trace(state, "filter");
    const target = messages.find(message => message.content === before);
    const nested = target?.metadata?.nested as { marker: string } | undefined;
    if (nested) nested.marker = "projection-only";
    if (!await state.getValue("snapshot-after-written")) {
      await state.setValue("snapshot-after-written", true);
      // This persists while context assembly is suspended inside this hook.
      // It should be visible only to a later provider request.
      await state.injectMessage({ role: "user", content: after, silent: true });
    }
    return messages.map(message => message.content === before ? { ...message, content: "snapshot:filtered" } : message);
  } });
export const snapshotPrefilter = defineHook({ id: "snapshot_prefilter", hook: "prefilter_llm_history",
  async execute(state, messages) {
    await trace(state, "prefilter");
    return messages.map(message => message.content === "snapshot:filtered"
      ? { ...message, content: "snapshot:prefiltered" } : message);
  } });
export const snapshotModel = defineModel({ name: "snapshot_model", model: "snapshot-fixture", provider: (_config, context) => {
  async function generate(req: ProviderRequest): Promise<ProviderResponse> {
    const state = context?.state;
    if (!state) throw Error("Missing fixture thread state");
    await trace(state, "provider");
    const steps = await state.getValue("snapshot-steps");
    const provider = req.messages.filter(message => message.role !== "assistant")
      .map(message => ({ role: message.role, content: message.content }));
    return { finishReason: "stop", content: JSON.stringify({ fixture: "snapshot", steps, provider }),
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } };
  }
  return { name: "Fixture", specificationVersion: "1", generate,
    async stream(req) { return fixtureProviderStream(await generate(req)); } };
} });
