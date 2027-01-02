import { defineAgent, defineHandler, defineModel, definePrompt, defineHook, defineTool, defineThreadEndpoint } from "@standardagents/spec";
import { z } from "zod";

export const __meta = {
  packageId: "@ohagent/standardagent-portability-fixture", version: "1.0.0",
  entryAgents: ["portable_probe"], packedAt: 1798372800000,
};
export const agents = {
  portable_probe: async () => defineAgent({ name: "portable_probe", description: "Portable deterministic agent",
    primary: false, sideA: { prompt: "calculate", stopOnResponse: true }, sideB: { human: true } }),
  internal_echo: async () => defineAgent({ name: "internal_echo", description: "Private handler",
    sideA: { handler: "echo" }, sideB: { human: true } }),
};
export const handlers = {
  echo: async () => defineHandler({ description: "Private echo", async execute(state, input) {
    await state.injectMessage({ role: "assistant", content: input.content });
  } }),
};
export const prompts = {
  calculate: async () => definePrompt({ name: "calculate", toolDescription: "Calculate a synthetic amount",
    prompt: "Calculate using the installed package.", model: "scripted", includeChat: true,
    tools: ["record"], hooks: ["portable_system"] }),
};
export const hooks = {
  portable_system: async () => defineHook({ id: "portable_system", hook: "after_system_message",
    async execute(_state, systemMessage) { return systemMessage + " / portable hook"; } }),
};
export const tools = {
  record: async () => defineTool({ description: "Calculate integer cents and remember total",
    args: z.object({ unit: z.number().int(), count: z.number().int() }),
    async execute(state, args) {
      const guest = await state.runCode("export default unit * count;", {
        language: "javascript", globals: { unit: args.unit, count: args.count },
      });
      if (guest.status !== "success") return { status: "error", error: "Guest calculation failed" };
      const previous = await state.getValue("total") ?? 0;
      const total = previous + guest.result;
      await state.setValue("total", total);
      const internal = await state.loadAgent("internal_echo");
      return { status: "success", result: JSON.stringify({ amount: guest.result, total, internal: internal.name }) };
    } }),
};
export const models = {
  scripted: async () => defineModel({ name: "scripted", model: "portable", provider: () => {
    async function generate(req) {
      const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };
      if (!req.messages.some(m => m.role === "system" && JSON.stringify(m.content).includes("portable hook")))
        throw Error("Portable prompt hook was not applied");
      const last = req.messages.at(-1);
      if (last?.role === "tool") return { finishReason: "stop", usage, content: "portable:" + last.content };
      const [unit, count] = String(last?.content).split(" ").map(Number);
      if (!Number.isInteger(unit) || !Number.isInteger(count)) throw Error("Unexpected synthetic input");
      return { finishReason: "tool_calls", usage, content: null,
        toolCalls: [{ id: "portable-" + unit + "-" + count, name: "record", arguments: { unit, count } }] };
    }
    return { name: "Portable synthetic model", specificationVersion: "1", generate, async *stream(req) {
      const response = await generate(req);
      if (response.content) yield { type: "content-delta", delta: response.content };
      for (const call of response.toolCalls ?? []) {
        yield { type: "tool-call-start", id: call.id, name: call.name };
        yield { type: "tool-call-done", id: call.id, arguments: call.arguments };
      }
      yield { type: "finish", finishReason: response.finishReason, usage: response.usage };
    } };
  } }),
};
export const effects = {};
export const threadEndpoints = {
  "portable-signature.get": async () => defineThreadEndpoint(async (_req, state) => {
    const own = await state.loadAgent("portable_probe");
    const internal = await state.loadAgent("internal_echo");
    return Response.json({ own: own.__package, internal: internal.__package });
  }),
};
