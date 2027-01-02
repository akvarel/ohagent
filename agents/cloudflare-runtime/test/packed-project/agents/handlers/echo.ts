import { defineHandler } from "@standardagents/spec";

export default defineHandler({
  description: "Probe the global registry",
  async execute(state, input) {
    const publicAgent = await state.loadAgent("@fixtures/secondary/probe");
    let privateAgent = true;
    try { await state.loadAgent("@fixtures/secondary/private_probe"); } catch { privateAgent = false; }
    const own = await state.invokeTool("record", {});
    const foreign = await state.invokeTool("@fixtures/secondary/record", {});
    await state.injectMessage({ role: "assistant", content: JSON.stringify({
      input: input.content, self: state.agentId, public: (publicAgent as { name?: unknown }).name,
      privateAgent, local: own.result, foreign: foreign.status,
    }) });
  },
});
