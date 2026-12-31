import { defineAgent, defineHandler, defineModel, definePrompt, defineThreadEndpoint, defineTool } from "@standardagents/spec";
import type { ProviderRequest, ProviderResponse } from "@standardagents/spec";
import { z } from "zod";
import { fixtureProviderStream } from "./fixture-provider-stream";

const sourcePath = "/transfer.bin";
// Test-only synchronization, not permission to inspect child KV.
const activeTransferGates = new Set<string>();
export const transferParent = defineAgent({ name: "transfer_parent", description: "Synthetic attachment sender",
  sideA: { handler: "transfer_sender", subagents: [{ agent: "transfer_child", as: "transfer", maxInstances: 1,
    initUserMessageProperty: "task", initAttachmentsProperty: "files" },
    { agent: "transfer_child", as: "transfer_explicit", maxInstances: 1, parentCommunication: "explicit",
      initUserMessageProperty: "task", initAttachmentsProperty: "files" },
    { agent: "transfer_child", as: "transfer_attachments_only", maxInstances: 1, parentCommunication: "explicit",
      initAttachmentsProperty: "files" },
    { agent: "transfer_child", as: "transfer_blocking", maxInstances: 1, blocking: true, parentCommunication: "explicit",
      initAttachmentsProperty: "files" },
    { agent: "transfer_child", as: "transfer_blocking_mapped", maxInstances: 1, blocking: true, parentCommunication: "explicit",
      initUserMessageProperty: "task", initAttachmentsProperty: "files", initAgentNameProperty: "display" }] }, sideB: { human: true } });
export const transferChild = defineAgent({ name: "transfer_child", description: "Synthetic attachment recipient",
  sideA: { prompt: "transfer_prompt", maxSteps: 2,
    sessionStop: { name: "transfer_complete", messageProperty: "summary", attachmentsProperty: "files" },
    sessionFail: { name: "transfer_fail", messageProperty: "summary", attachmentsProperty: "files" } }, sideB: { human: true } });
export const transferPrompt = definePrompt({ name: "transfer_prompt", toolDescription: "Synthetic lifecycle transfer",
  prompt: "Attachment fixture", model: "transfer_model", includeChat: true, tools: ["transfer_complete", "transfer_fail"] });
async function generateTransfer(request: ProviderRequest): Promise<ProviderResponse> {
  const user = request.messages.filter(message => message.role === "user").at(-1);
  const text = JSON.stringify(user?.content ?? "");
  const failed = text.includes("transfer-failure") || text.includes("transfer-return-parked-fail");
  const missingReturn = text.includes("transfer-return-missing");
  const summary = text.includes("transfer-work-prior") ? "fixture prior"
    : text.includes("transfer-work-continued") ? "fixture new busy result"
    : text.includes("transfer-return-rollback") ? "fixture return rollback"
    : text.includes("transfer-return-parked") ? "fixture return parked"
      : missingReturn ? "fixture return missing" : failed ? "fixture failed"
        : text.includes("transfer-continuation-new") || text.includes("transfer-parked") ? "fixture continued"
          : "fixture complete";
  return { finishReason: "tool_calls", usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    content: null, toolCalls: [{ id: crypto.randomUUID(), name: failed ? "transfer_fail" : "transfer_complete",
      arguments: { summary, files: missingReturn ? [sourcePath, "/not-present.bin"] : [sourcePath] } }] };
}
export const transferModel = defineModel({ name: "transfer_model", model: "attachment-fixture", provider: () => ({
  name: "Fixture", specificationVersion: "1", generate: generateTransfer,
  async stream(request) { return fixtureProviderStream(await generateTransfer(request)); },
}) });

function transferResult(stage: number) {
  return defineTool({ description: "Write a synthetic lifecycle attachment", args: z.object({ summary: z.string(), files: z.array(z.string()) }),
    async execute(state, args) {
      const gate = args.summary === "fixture prior" ? "prior"
        : args.summary === "fixture new busy result" ? "continued" : undefined;
      if (gate) {
        const deadline = Date.now() + 5000;
        await state.setValue("transfer-gate-started-" + gate, true);
        const gateKey = state.threadId + ":" + gate;
        activeTransferGates.add(gateKey);
        try {
          while (!await state.getValue("transfer-gate-release-" + gate)) {
            state.execution?.abortSignal.throwIfAborted();
            if (Date.now() >= deadline) throw Error("Transfer fixture gate timed out");
            await new Promise(resolve => setTimeout(resolve, 10));
          }
        } finally { activeTransferGates.delete(gateKey); }
      }
      await state.writeFile(sourcePath, Uint8Array.of(253, 0, stage).buffer, "application/octet-stream",
        { metadata: { origin: "child", stage } });
      return { status: "success", result: "fixture written" };
    } });
}
export const transferComplete = transferResult(9);
export const transferFail = transferResult(8);

export const transferSender = defineHandler({ description: "Send initial and later attachment copies", async execute(state, input) {
  const continuation = input.content?.match(/^transfer-continue-(next|busy|files-only|args-only|missing|rollback|park)$/)?.[1];
  if (continuation) {
    if (continuation === "busy") {
      const agent = "transfer_blocking_mapped";
      const kicked = await state.invokeTool("subagent_message", { agent, message: "transfer-work-prior" });
      if (kicked.status !== "success") throw Error("Prior fixture work was not queued");
      const entry = state.children.find(c => c.relationship === agent);
      const child = entry ? await state.getChildThread(entry.reference) : null;
      const deadline = Date.now() + 2500;
      while (!child || !activeTransferGates.has(child.threadId + ":prior")) {
        if (Date.now() >= deadline) throw Error("Prior fixture work did not start");
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    }
    await state.writeFile(sourcePath, Uint8Array.of(0, 255, 2).buffer, "application/octet-stream",
      { metadata: { origin: "parent", stage: 2 } });
    const task = continuation === "rollback" ? "transfer-queue-rollback"
      : continuation === "park" ? "transfer-parked"
        : continuation === "busy" ? "transfer-work-continued"
          : continuation === "args-only" || continuation === "files-only" ? undefined : "transfer-continuation-new";
    const files = continuation === "args-only" ? undefined
      : continuation === "missing" ? [sourcePath, "/not-present.bin"] : [sourcePath];
    const call = await state.invokeTool("subagent_create", {
      agent: "transfer_blocking_mapped", name: "Do not replace spawn metadata",
      arguments: { task, files, note: "transfer-continuation-new", ...(continuation === "next" && { display: "Attempted rename" }) },
    });
    state.execution?.abortSignal.throwIfAborted();
    await state.injectMessage({ role: "assistant", content: `transfer-continuation:${call.status}:${call.result ?? call.error}` });
    return;
  }
  const explicit = input.content === "transfer-explicit-start";
  const initRollback = input.content === "transfer-init-rollback-request";
  const initMissing = input.content === "transfer-init-missing-request";
  const initPark = input.content === "transfer-init-park-request";
  const attachmentsOnly = input.content === "transfer-init-files-only";
  const mappedBlocking = input.content === "transfer-init-blocking-mapped";
  const blocking = mappedBlocking || input.content === "transfer-init-blocking";
  const first = input.content === "transfer-start" || explicit || initRollback || initMissing || initPark ||
    attachmentsOnly || blocking;
  const failingQueue = input.content === "transfer-rollback-request";
  const missingFile = input.content === "transfer-missing-request";
  const park = input.content === "transfer-park-request";
  const returnRequest = input.content === "transfer-return-rollback" || input.content === "transfer-return-missing" ||
    input.content === "transfer-return-parked" || input.content === "transfer-return-parked-fail";
  if (!first && input.content !== "transfer-next" && !failingQueue && !missingFile && !park && !returnRequest) return;
  const stage = first ? 1 : 2;
  await state.writeFile(sourcePath, Uint8Array.of(0, 255, stage).buffer, "application/octet-stream",
    { metadata: { origin: "parent", stage } });
  try {
    const task = initRollback ? "transfer-init-queue-rollback" : initMissing ? "transfer-init-missing-copy"
      : initPark ? "transfer-init-parked" : "transfer-success";
    const call = first ? await state.invokeTool("subagent_create", {
      agent: attachmentsOnly ? "transfer_attachments_only"
        : mappedBlocking ? "transfer_blocking_mapped" : blocking ? "transfer_blocking"
          : explicit ? "transfer_explicit" : "transfer",
      name: "Attachment fixture",
      arguments: { ...(attachmentsOnly ? {} : { task }), ...(mappedBlocking && { display: "Mapped attachment fixture" }),
        files: initMissing ? [sourcePath, "/not-present.bin"] : [sourcePath] },
    })
      : await state.invokeTool("subagent_message", { agent: "transfer",
        message: failingQueue ? "transfer-queue-rollback"
          : missingFile ? "transfer-missing-copy" : park ? "transfer-parked" : returnRequest ? input.content : "transfer-failure",
        attachments: missingFile ? [sourcePath, "/not-present.bin"] : [sourcePath] });
    await state.injectMessage({ role: "assistant", content: `transfer-dispatch:${call.status}` });
  } catch (error) {
    if (!failingQueue && !missingFile && !initRollback && !initMissing) throw error;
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
  if (params.get("stream") === "1") {
    const stream = await state.readFileStream(path);
    if (!stream) return Response.json(null, { status: 404 });
    const chunks = [];
    for await (const chunk of stream)
      chunks.push([chunk.index, chunk.totalChunks, chunk.isLast, chunk.data.length, chunk.data[0] ?? null]);
    return Response.json(chunks);
  }
  const bytes = await state.readFile(path);
  if (!file || !bytes) return Response.json(null, { status: 404 });
  return Response.json({ name: file.name, size: file.size, mimeType: file.mimeType, metadata: file.metadata,
    bytes: Array.from(new Uint8Array(bytes)) });
});

export const removeTransferSource = defineThreadEndpoint(async (_req, state) => {
  await state.unlinkFile(sourcePath);
  return Response.json({ removed: true });
});

export const transferGate = defineThreadEndpoint(async (req, state) => {
  const gate = new URL(req.url).searchParams.get("gate");
  if (gate !== "prior" && gate !== "continued") return Response.json(null, { status: 400 });
  if (req.method === "POST") await state.setValue("transfer-gate-release-" + gate, true);
  return Response.json({ started: Boolean(await state.getValue("transfer-gate-started-" + gate)) });
});
