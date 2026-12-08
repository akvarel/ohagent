import { defineAgent, defineHandler, defineThreadEndpoint, defineTool } from "@standardagents/spec";
import type { LocalModule } from "./registry";

const result = defineTool({ description: "Local tool colliding with packed tools",
  async execute() { return { status: "success", result: "local-record" }; },
});
const agent = defineAgent({ name: "local_probe", description: "Synthetic unpacked agent", primary: false,
  sideA: { handler: "echo" }, sideB: { human: true } });

export const localFixture: LocalModule = {
  revision: "1.0.0",
  agents: { local_probe: async () => agent },
  tools: { record: async () => result },
  handlers: { echo: async () => defineHandler({ description: "Probe the global registry",
    async execute(state, input) {
      const publicAgent = await state.loadAgent("@fixtures/secondary/probe");
      let privateAgent = true;
      try { await state.loadAgent("@fixtures/secondary/private_probe"); } catch { privateAgent = false; }
      const own = await state.invokeTool("record", {});
      const foreign = await state.invokeTool("@fixtures/secondary/record", {});
      await state.injectMessage({ role: "assistant", content: JSON.stringify({
        input: input.content, self: state.agentId, public: (publicAgent as { name?: unknown }).name, privateAgent, local: own.result, foreign: foreign.status,
      }) });
    },
  }) },
  threadEndpoints: { "local-scope.get": async () => defineThreadEndpoint(async (_req, state) =>
    Response.json({ own: (await state.invokeTool("record", {})).result,
      foreign: (await state.invokeTool("@fixtures/secondary/record", {})).status }),
  ) },
};
