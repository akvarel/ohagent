import { defineAgent, defineHandler } from "@standardagents/spec";

export const __meta = { packageId: "standardagent-discovery-fixture", version: "1.0.0",
  packedAt: 0, entryAgents: ["discovered_echo"] };
export const agents = {
  discovered_echo: async () => defineAgent({ name: "discovered_echo", description: "Synthetic build discovery",
    primary: false, sideA: { handler: "echo" }, sideB: { human: true } }),
};
export const handlers = {
  echo: async () => defineHandler({ description: "Echo a synthetic input",
    async execute(state, input) {
      await state.injectMessage({ role: "assistant", content: "discovered:" + input.content });
    } }),
};
