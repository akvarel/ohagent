import { defineAgent, defineHook, defineModel, definePrompt, defineThreadEndpoint } from "@standardagents/spec";
import type { ProviderRequest, ProviderResponse } from "@standardagents/spec";
import { z } from "zod";
import { fixtureProviderStream } from "./fixture-provider-stream";

const foreign = "@fixtures/secondary/probe";
const promptSide = { prompt: "handoff_fixture_prompt" };
export const handoffOnly = defineAgent({ name: "handoff_only", primary: false, sideB: { human: true },
  sideA: { ...promptSide, subagents: [{ agent: foreign, as: "disabled_handoff_fixture", optional: "DISABLED_HANDOFF_FIXTURE" }] } });
export const handoffWrongSurface = defineAgent({ name: "handoff_wrong_surface", primary: false,
  sideA: { human: true }, sideB: promptSide });
const reverse = "@fixtures/secondary/probe_b";
const mapped = { initUserMessageProperty: "question", initAttachmentsProperty: "paths" } as const;
export const handoffReverse = defineAgent({ name: "handoff_reverse", primary: false,
  sideA: { human: true }, sideB: { prompt: "handoff_reverse_prompt" } });
export const handoffReversePrompt = definePrompt({ name: "handoff_reverse_prompt",
  prompt: "reverse handoff system", model: "handoff_fixture_model", toolDescription: "Reverse handoff fixture",
  tools: [{ name: reverse, ...mapped }], includeChat: true });
export const handoffFixturePrompt = definePrompt({ name: "handoff_fixture_prompt",
  prompt: "handoff system", model: "handoff_fixture_model", toolDescription: "Handoff parent fixture",
  hooks: ["handoff_fixture_base"], tools: [{ name: foreign, ...mapped }, "record"], includeChat: true });
export const handoffFixtureBase = defineHook({ id: "handoff_fixture_base", hook: "after_system_message",
  async execute(_state, message, context) {
    if (context?.source.kind !== "prompt" || context.source.promptName !== "handoff_fixture_prompt")
      throw Error("Unexpected parent base-hook provenance");
    return message + " / parent-base";
  } });

const nestedInput = z.object({ command: z.string() });
const nestedConfig = (name: string) => ({ name, initUserMessageProperty: "command" });
export const handoffNested = defineAgent({ name: "handoff_nested", primary: false, sideB: { human: true },
  sideA: { prompt: "handoff_nested_root", maxSteps: 3 } });
export const handoffNestedRoot = definePrompt({ name: "handoff_nested_root", prompt: "nested handoff root",
  model: "handoff_fixture_model", toolDescription: "Nested handoff source",
  tools: [nestedConfig("handoff_nested_relay"), "record"] });
export const handoffNestedRelay = definePrompt({ name: "handoff_nested_relay", prompt: "nested handoff relay",
  model: "handoff_fixture_model", toolDescription: "Relay to nested handoff prompt", requiredSchema: nestedInput,
  tools: [nestedConfig("handoff_nested_leaf"), "record"] });
export const handoffNestedLeaf = definePrompt({ name: "handoff_nested_leaf", prompt: "nested handoff leaf",
  model: "handoff_fixture_model", toolDescription: "Nested handoff entry", requiredSchema: nestedInput,
  tools: [{ name: foreign, ...mapped }, "probe", "record"] });
export const handoffNestedTrace = defineThreadEndpoint(async (_req, state) =>
  Response.json({ calls: await state.getValue("nested-handoff-trace"),
    staleTool: Boolean(await state.readFile("/fixture.txt")), agent: state.agentId }));

export const handoffFixtureModel = defineModel({ name: "handoff_fixture_model", model: "handoff-fixture",
  provider: (_config, context) => {
    async function generate(req: ProviderRequest): Promise<ProviderResponse> {
      const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
      const system = req.messages.find(message => message.role === "system")?.content;
      const tools = (req.tools ?? []).map(tool => (tool as unknown as { function: { name: string } }).function.name);
      const handoff = tools.find(name => /^packed_probe(?:_b)?_[a-f0-9]{16}$/.test(name));
      const stage = /^nested handoff (root|relay|leaf)/.exec(String(system))?.[1];
      if (stage) {
        const state = context?.state;
        if (!state) throw Error("Missing nested handoff provider context");
        const trace = (await state.getValue("nested-handoff-trace") as string[] | null) ?? [];
        await state.setValue("nested-handoff-trace", [...trace, stage]);
        const input = req.messages.at(-1);
        if (input?.role === "tool" || !["nested transfer files", "nested transfer foreign"].includes(String(input?.content)))
          return { finishReason: "stop", usage, content: "nested " + stage + " returned" };
        const command = String(input?.content), valid = command === "nested transfer files";
        if (stage === "leaf" && (!handoff || !tools.includes("probe")))
          throw Error("Nested target alias is missing or collides");
        const target = stage === "root" ? "handoff_nested_relay" : stage === "relay" ? "handoff_nested_leaf" : handoff!;
        const inputArgs = stage === "leaf" ? {
          question: "  Handoff: nested  ", paths: valid ? ["/two.png", "/docs/receipt.pdf", "/one.png"] : "/foreign.png",
          discarded: "not forwarded",
        } : { command };
        return { finishReason: "tool_calls", usage, content: null,
          toolCalls: [{ id: crypto.randomUUID(), name: target, arguments: inputArgs },
            ...(valid ? [{ id: crypto.randomUUID(), name: "record", arguments: {} }] : [])] };
      }
      const args: Record<string, unknown> | undefined = ({
        "transfer now": {},
        "transfer with files": { question: "  Handoff: accepted  ", paths: ["/two.png", "/docs/receipt.pdf", "/one.png"], stripped: "ignored" },
        "transfer rollback": { question: "Handoff: rollback", paths: "/one.png" },
        "transfer reverse": { question: "  Handoff: reverse  " },
        "transfer attachment only": { paths: "/one.png" },
        "transfer invalid schema": { question: 1, paths: "/one.png" },
        "transfer foreign file": { question: "Handoff: must not run", paths: ["/one.png", "/foreign.png"] },
        "transfer directory": { question: "Handoff: must not run", paths: "/docs" },
        "transfer remote URL": { question: "Handoff: must not run", paths: "https://invalid.example/a.png" },
      } as Record<string, Record<string, unknown>>)[String(req.messages.at(-1)?.content)];
      if (req.messages.at(-1)?.role === "user" && args && handoff)
        return { finishReason: "tool_calls", usage, content: null,
          toolCalls: [{ id: crypto.randomUUID(), name: handoff, arguments: args },
            ...(args.stripped ? [{ id: crypto.randomUUID(), name: "record", arguments: {} }] : [])] };
      return { finishReason: "stop", usage, content: JSON.stringify({ fixture: "handoff", system, tools,
        thread: context?.state?.threadId }) };
    }
    return { name: "Handoff Fixture", specificationVersion: "1", generate, async stream(request) {
      return fixtureProviderStream(await generate(request));
    } };
  } });
