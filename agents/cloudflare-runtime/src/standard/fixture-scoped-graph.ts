import { defineAgent, defineModel, definePrompt, defineTool, defineThreadEndpoint } from "@standardagents/spec";
import type { ProviderRequest, ProviderResponse } from "@standardagents/spec";
import { z } from "zod";
import { fixtureProviderStream } from "./fixture-provider-stream";

const names = ["FIXTURE_GRAPH_NESTED", "FIXTURE_GRAPH_LEAF", "FIXTURE_GRAPH_FOREIGN", "FIXTURE_GRAPH_UNRELATED"];
const scoped = (name: string) => ({ name, type: "secret" as const, description: "Synthetic scoped graph variable", required: false, scoped: true });
export const scopedGraphParent = defineAgent({ name: "scoped_graph_parent", primary: false, description: "Synthetic scope graph parent",
  sideA: { handler: "mirror", subagents: [
    { agent: "scoped_graph_child", as: "graph", immediate: true, parentCommunication: "explicit" },
    { agent: "scoped_graph_peer", as: "peer", immediate: true, parentCommunication: "explicit" },
  ] }, sideB: { human: true } });
export const scopedGraphChild = defineAgent({ name: "scoped_graph_child", primary: false, description: "Synthetic scope graph child",
  sideA: { prompt: "scoped_graph_root", stopOnResponse: true, maxSteps: 3, subagents: [
    { agent: "scoped_graph_peer", as: "descendant", immediate: true, parentCommunication: "explicit" },
    { agent: "scoped_graph_peer", as: "late_descendant", parentCommunication: "explicit" },
  ] }, sideB: { human: true } });
export const scopedGraphPeer = defineAgent({ name: "scoped_graph_peer", primary: false, description: "Synthetic unscoped peer",
  sideA: { handler: "mirror" }, sideB: { human: true } });
export const scopedGraphRoot = definePrompt({ name: "scoped_graph_root", toolDescription: "Root graph path", prompt: "Scope graph root",
  model: "scoped_graph_model", includeChat: true, tools: [{ name: "scoped_graph_nested", includeToolCalls: false }, "@fixtures/secondary/probe"] });
export const scopedGraphNested = definePrompt({ name: "scoped_graph_nested", toolDescription: "Nested graph path", prompt: "Scope graph nested",
  model: "scoped_graph_model", requiredSchema: z.object({}), variables: [scoped(names[0]!)], tools: ["scoped_graph_bridge"] });
export const scopedGraphBridge = defineTool({ description: "Named graph edge", args: z.object({}), uses: ["scoped_graph_leaf"],
  async execute(state) { return state.invokeTool("scoped_graph_leaf", {}); } });
export const scopedGraphLeaf = defineTool({ description: "Transitive graph declaration and declared cycle", args: z.object({}),
  uses: ["scoped_graph_bridge"], variables: [scoped(names[1]!)], async execute(state) {
    return { status: "success", result: JSON.stringify({ leaf: (await state.env(names[1]!).catch(() => undefined)) !== undefined }) };
  } });
export const scopedGraphUnrelated = defineTool({ description: "Unreachable scope declaration", args: z.object({}),
  variables: [scoped(names[3]!)], async execute() { return { status: "success", result: "not invoked" }; } });
export const scopedGraphModel = defineModel({ name: "scoped_graph_model", model: "scope-graph-fixture", provider: (_cfg, context) => {
  async function generate(req: ProviderRequest): Promise<ProviderResponse> {
    const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    const nested = String(req.messages[0]?.content).startsWith("Scope graph nested");
    const last = req.messages.at(-1);
    if (!nested && last?.role === "user" && last.content === "spawn late descendant")
      return { finishReason: "tool_calls", usage, content: null, toolCalls: [
        { id: crypto.randomUUID(), name: "subagent_create", arguments: { agent: "late_descendant", name: "late" } },
      ] };
    if (last?.role !== "tool") return { finishReason: "tool_calls", usage, content: null,
      toolCalls: [{ id: crypto.randomUUID(), name: nested ? "scoped_graph_bridge" : "scoped_graph_nested", arguments: {} }] };
    if (nested) {
      const value = await context!.state!.env(names[0]!).catch(() => undefined);
      return { finishReason: "stop", usage, content: JSON.stringify({ nested: value !== undefined,
        leaf: JSON.parse(String(last.content)).leaf }) };
    }
    return { finishReason: "stop", usage, content: "scope-graph-done" };
  }
  return { name: "Fixture", specificationVersion: "1", generate, async stream(req) { return fixtureProviderStream(await generate(req)); } };
} });

export const scopedGraphInspect = defineThreadEndpoint(async (_req, state) => {
  const values = Object.fromEntries(await Promise.all(names.map(async name => [name, await state.env(name).catch(() => null)])));
  return Response.json({ values, children: state.children.map(c => ({ id: c.reference, relationship: c.relationship })) });
});
export const scopedGraphSet = defineThreadEndpoint(async (req, state) => {
  const body = await req.json<{ prefix: string }>();
  for (const name of names) await state.setEnv(name, body.prefix + name);
  return Response.json({ accepted: true });
});
