import { defineAgent, defineModel, definePrompt, defineThreadEndpoint } from "@standardagents/spec";
import type { ProviderRequest, ProviderResponse } from "@standardagents/spec";
import { z } from "zod";
import { fixtureProviderStream } from "./fixture-provider-stream";

export const subpromptAgent = defineAgent({ name: "subprompt_probe", description: "Synthetic sub-prompt attachment test",
  sideA: { prompt: "subprompt_parent", stopOnResponse: true, maxSteps: 2 }, sideB: { human: true } });

function config(name: string) {
  return { name, initUserMessageProperty: "question", initAttachmentsProperty: "files" };
}
const args = z.object({ question: z.string().trim().toLowerCase().min(1).default("schema supplied question"),
  files: z.union([z.string(), z.array(z.string())]).optional() });
export const subpromptParent = definePrompt({ name: "subprompt_parent", toolDescription: "Run attachment test",
  prompt: "subprompt parent", model: "subprompt_router_model",
  tools: [config("subprompt_vision"), config("subprompt_text"), { name: "subprompt_relay", initUserMessageProperty: "question" },
    { name: "subprompt_stripped", initUserMessageProperty: "discarded" }] });
export const subpromptRelay = definePrompt({ name: "subprompt_relay", toolDescription: "Relay to another prompt tool",
  prompt: "subprompt relay", model: "subprompt_router_model", includeChat: false, requiredSchema: args,
  tools: [config("subprompt_vision")] });
export const subpromptVision = definePrompt({ name: "subprompt_vision", toolDescription: "Read a synthetic image",
  prompt: "vision fixture", model: "subprompt_vision_model", includeChat: false, requiredSchema: args });
export const subpromptText = definePrompt({ name: "subprompt_text", toolDescription: "Read without vision",
  prompt: "text fixture", model: "subprompt_text_model", includeChat: false, requiredSchema: args });
export const subpromptStripped = definePrompt({ name: "subprompt_stripped", toolDescription: "Observe the validated selected property",
  prompt: "schema fixture", model: "subprompt_text_model", includeChat: false, requiredSchema: args });

const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
function provider(generate: (request: ProviderRequest) => Promise<ProviderResponse>) {
  return { name: "Fixture", specificationVersion: "1" as const, generate,
    async stream(request: ProviderRequest) { return fixtureProviderStream(await generate(request)); } };
}
export const subpromptRouterModel = defineModel({ name: "subprompt_router_model", model: "subprompt-router-fixture",
  provider: () => provider(async request => {
    if (request.messages.at(-1)?.role === "tool") return { finishReason: "stop", usage, content: "fixture done" };
    const user = request.messages.at(-1)?.content;
    const task = request.messages[0]?.content === "subprompt relay"
      ? { name: "subprompt_vision", question: user, files: "/one.png" } : JSON.parse(String(user));
    return { finishReason: "tool_calls", usage, content: null,
      toolCalls: [{ id: crypto.randomUUID(), name: task.name,
        arguments: { question: task.question, ...(task.files === undefined ? {} : { files: task.files }),
          ...(task.discarded === undefined ? {} : { discarded: task.discarded }) } }] };
  }) });
function reader(name: string, supportsImages: boolean) {
  return defineModel({ name, model: name, capabilities: { supportsImages },
    provider: (_config, context) => provider(async request => {
      const state = context?.state;
      if (!state) throw Error("Missing synthetic provider context");
      const history = (await state.getValue("subprompt-observed") as ProviderRequest["messages"][] | null) ?? [];
      await state.setValue("subprompt-observed", [...history, request.messages]);
      return { finishReason: "stop", usage, content: "fixture read" };
    }) });
}
export const subpromptVisionModel = reader("subprompt_vision_model", true);
export const subpromptTextModel = reader("subprompt_text_model", false);

export const subpromptObserved = defineThreadEndpoint(async (_req, state) =>
  Response.json(await state.getValue("subprompt-observed")));
export const subpromptSeed = defineThreadEndpoint(async (req, state) => {
  if (new URL(req.url).searchParams.has("foreign")) {
    await state.writeFile("/foreign.png", Uint8Array.of(255, 0).buffer, "image/png");
  } else {
    await state.writeFile("/one.png", Uint8Array.of(0, 255, 3).buffer, "image/png");
    await state.writeFile("/two.png", Uint8Array.of(2, 0, 255).buffer, "image/png");
    await state.writeFile("/docs/receipt.pdf", "not a real PDF", "application/pdf");
  }
  return Response.json({ ok: true });
});
