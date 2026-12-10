import { defineAgent, defineHandler, defineModel, definePrompt, defineThreadEndpoint, defineTool } from "@standardagents/spec";
import type { ProviderRequest, ProviderResponse } from "@standardagents/spec";
import { z } from "zod";
import { fixtureProviderStream } from "./fixture-provider-stream";

const sourcePath = "/transfer.bin";
export const transferParent = defineAgent({ name: "transfer_parent", description: "Synthetic attachment sender",
  sideA: { handler: "transfer_sender", subagents: [{ agent: "transfer_child", as: "transfer", maxInstances: 1,
    initUserMessageProperty: "task", initAttachmentsProperty: "files" }] }, sideB: { human: true } });
export const transferChild = defineAgent({ name: "transfer_child", description: "Synthetic attachment recipient",
  sideA: { prompt: "transfer_prompt", maxSteps: 2,
    sessionStop: { name: "transfer_complete", messageProperty: "summary", attachmentsProperty: "files" },
    sessionFail: { name: "transfer_fail", messageProperty: "summary", attachmentsProperty: "files" } }, sideB: { human: true } });
export const transferPrompt = definePrompt({ name: "transfer_prompt", toolDescription: "Synthetic lifecycle transfer",
  prompt: "Attachment fixture", model: "transfer_model", includeChat: true, tools: ["transfer_complete", "transfer_fail"] });
async function generateTransfer(request: ProviderRequest): Promise<ProviderResponse> {
  const user = request.messages.filter(message => message.role === "user").at(-1);
  const failed = JSON.stringify(user?.content ?? "").includes("transfer-failure");
  return { finishReason: "tool_calls", usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    content: null, toolCalls: [{ id: crypto.randomUUID(), name: failed ? "transfer_fail" : "transfer_complete",
      arguments: { summary: failed ? "fixture failed" : "fixture complete", files: [sourcePath] } }] };
}
export const transferModel = defineModel({ name: "transfer_model", model: "attachment-fixture", provider: () => ({
  name: "Fixture", specificationVersion: "1", generate: generateTransfer,
  async stream(request) { return fixtureProviderStream(await generateTransfer(request)); },
}) });

function transferResult(stage: number) {
  return defineTool({ description: "Write a synthetic lifecycle attachment", args: z.object({ summary: z.string(), files: z.array(z.string()) }),
    async execute(state) {
      await state.writeFile(sourcePath, Uint8Array.of(253, 0, stage).buffer, "application/octet-stream",
        { metadata: { origin: "child", stage } });
      return { status: "success", result: "fixture written" };
    } });
}
export const transferComplete = transferResult(9);
export const transferFail = transferResult(8);

export const transferSender = defineHandler({ description: "Send initial and later attachment copies", async execute(state, input) {
  const first = input.content === "transfer-start";
  const failingQueue = input.content === "transfer-rollback-request";
  const missingFile = input.content === "transfer-missing-request";
  const park = input.content === "transfer-park-request";
  if (!first && input.content !== "transfer-next" && !failingQueue && !missingFile && !park) return;
  const stage = first ? 1 : 2;
  await state.writeFile(sourcePath, Uint8Array.of(0, 255, stage).buffer, "application/octet-stream",
    { metadata: { origin: "parent", stage } });
  try {
    const call = first ? await state.invokeTool("subagent_create", { agent: "transfer", name: "Attachment fixture",
      arguments: { task: "transfer-success", files: [sourcePath] } })
      : await state.invokeTool("subagent_message", { agent: "transfer",
        message: failingQueue ? "transfer-queue-rollback"
          : missingFile ? "transfer-missing-copy" : park ? "transfer-parked" : "transfer-failure",
        attachments: missingFile ? [sourcePath, "/not-present.bin"] : [sourcePath] });
    await state.injectMessage({ role: "assistant", content: `transfer-dispatch:${call.status}` });
  } catch (error) {
    if (!failingQueue && !missingFile) throw error;
    await state.injectMessage({ role: "assistant", content: "transfer-dispatch:error" });
  }
} });

export const transferFile = defineThreadEndpoint(async (req, state) => {
  const params = new URL(req.url).searchParams;
  if (params.get("list") === "1") {
    const { entries } = await state.readdirFile("/attachments");
    return Response.json(entries.map(entry => entry.path).sort());
  }
  const path = params.get("path");
  if (!path || !(path === sourcePath || path.startsWith("/attachments/"))) return Response.json(null, { status: 404 });
  const file = await state.statFile(path);
  const bytes = await state.readFile(path);
  if (!file || !bytes) return Response.json(null, { status: 404 });
  return Response.json({ name: file.name, size: file.size, mimeType: file.mimeType, metadata: file.metadata,
    bytes: Array.from(new Uint8Array(bytes)) });
});

export const removeTransferSource = defineThreadEndpoint(async (_req, state) => {
  await state.unlinkFile(sourcePath);
  return Response.json({ removed: true });
});
