import { ProviderStreamFailure } from "./provider-failure";
import type { Message, ProviderRequest, ProviderResponse, ProviderStreamChunk, ProviderToolCallPart } from "@standardagents/spec";

/** A terminal tool-choice mismatch; do not run the transport fallback chain. */
export class ProviderToolChoiceError extends Error {
  constructor(choice: "none" | "required") {
    super(choice === "none" ? "Provider returned tool calls despite toolChoice 'none'"
      : "Provider did not return a runtime tool call for toolChoice 'required'");
  }
}

/** No local action may be committed from a truncated, filtered or failed response.
 * Plain length-limited text is a separate, valid provider outcome. */
export class ProviderTerminalError extends Error {
  constructor() { super("Provider response terminated without a usable result"); }
}

// Validate the whole envelope before accepting even the first tool. Per-tool
// schema checks still belong to dispatch; IDs need only be unique in a batch.
function validBatch(calls: ProviderToolCallPart[]): boolean {
  if (!Array.isArray(calls)) return false;
  const seen = new Set<string>();
  for (const call of calls) {
    if (typeof call?.id !== "string" || !call.id.trim() || seen.has(call.id) ||
        typeof call.name !== "string" || !call.name.trim() ||
        !call.arguments || typeof call.arguments !== "object" || Array.isArray(call.arguments)) return false;
    seen.add(call.id);
  }
  return true;
}

export function validateProviderTerminal(response: ProviderResponse): void {
  if (response.toolCalls !== undefined && !validBatch(response.toolCalls)) throw new ProviderTerminalError();
  if (!["stop", "length", "tool_calls", "content_filter"].includes(response.finishReason) || (response.toolCalls?.length &&
      (response.finishReason === "length" || response.finishReason === "content_filter"))) {
    throw new ProviderTerminalError();
  }
}

export function requiredToolOutcome(request: ProviderRequest, response: ProviderResponse): "accept" | "retry" | "reject" {
  const calls = response.toolCalls ?? [];
  if (calls.length) {
    return response.finishReason !== "error" && response.finishReason !== "content_filter" && response.finishReason !== "length" &&
      validBatch(calls)
      ? "accept" : "reject";
  }
  // An informational native result isn't a call to dispatch locally. Do not
  // repeat a request that reported, or may have requested, upstream execution.
  return response.finishReason === "stop" && !response.providerTools?.length && !response.images?.length &&
    !request.tools?.some(tool => tool.executionMode === "provider") ? "retry" : "reject";
}

export type ModelDraft = {
  id: string; createdAt: number; prompt: string; depth?: number; parentId?: string; published: boolean; toolActivity?: boolean; persistenceFailed?: boolean; content: string; reasoning: string;
};

export function modelDraftRecord(draft: ModelDraft): Message {
  return {
    id: draft.id, role: "assistant", content: null, created_at: draft.createdAt, depth: draft.depth ?? 0,
    silent: false, metadata: {}, status: "pending", name: null, tool_calls: null, tool_call_id: null,
    tool_status: null, parent_id: draft.parentId ?? null, attachments: null, reasoning_content: null, reasoning_details: null,
    prompt: draft.prompt,
  };
}

// Providers may reuse mutable buffers on next() or during iterator return().
// Detach retained payloads at delivery, not after the stream has closed.
function retain<T>(value: T): T {
  try { return structuredClone(value); }
  catch { throw new ProviderTerminalError(); }
}

// Keep the SDK envelope and the response ID used by metadata lookup, not
// adapter-private properties. Dispatch and history must see the same data
// as validation even if generate() returned a reusable object.
export function retainGenerated(response: ProviderResponse & { responseId?: string }): ProviderResponse {
  try {
    const { content, reasoning, reasoningDetails, toolCalls, images, providerTools,
      finishReason, usage, metadata, responseId } = response;
    return structuredClone({ content, reasoning, reasoningDetails, toolCalls, images, providerTools,
      finishReason, usage, metadata, responseId });
  } catch {
    // A response was delivered; do not treat snapshot failure as transport failure.
    throw new ProviderTerminalError();
  }
}

export async function collectProviderStream(stream: AsyncIterable<ProviderStreamChunk>, draft: ModelDraft,
  publish: ((kind: "content" | "reasoning", chunk: string, first: boolean) => void) | undefined,
  signal?: AbortSignal, choice?: ProviderRequest["toolChoice"]): Promise<ProviderResponse> {
  const calls = new Map<string, { name: string; args?: Record<string, unknown>; extra?: Record<string, unknown> }>();
  const images: NonNullable<ProviderResponse["images"]> = [];
  const providerTools: NonNullable<ProviderResponse["providerTools"]> = [];
  let content = "", reasoning = "", reportedNativeSearch = false;
  let finish: Extract<ProviderStreamChunk, { type: "finish" }> | undefined;
  for await (const chunk of stream) {
    signal?.throwIfAborted();
    // A tool-only stream need not publish a text draft. Preserve evidence
    // of possible action across EOF, provider errors and iterator throws.
    if (chunk.type === "tool-call-start" || chunk.type === "provider-tool-done" ||
        chunk.type === "web-search-done") {
      draft.toolActivity = true;
      // Do not wait for finish: a search may have no corresponding
      // providerTools entry, and later text must not reach subscribers.
      if (choice === "none") throw new ProviderToolChoiceError("none");
    }
    const kind = chunk.type;
    if (kind === "content-delta" || kind === "reasoning-delta") {
      // Adapter properties may be accessors. Use the same primitive for
      // validation, the persisted draft and every WebSocket subscriber.
      let delta: string;
      try { delta = chunk.delta; }
      catch { throw new ProviderTerminalError(); }
      if (typeof delta !== "string") throw new ProviderTerminalError();
      if (!delta.length) continue;
      if (kind === "content-delta") content += delta;
      else reasoning += delta;
      if (publish) {
        const first = !draft.published;
        draft.content = content;
        draft.reasoning = reasoning;
        publish(kind === "content-delta" ? "content" : "reasoning", delta, first);
        draft.published = true;
      }
    } else if (chunk.type === "tool-call-start") {
      if (calls.has(chunk.id)) throw new ProviderTerminalError();
      calls.set(chunk.id, { name: chunk.name, extra: retain(chunk.extraContent) });
    } else if (chunk.type === "tool-call-delta") {
      const call = calls.get(chunk.id);
      if (!call || call.args !== undefined || typeof chunk.argumentsDelta !== "string") throw new ProviderTerminalError();
    } else if (chunk.type === "tool-call-done") {
      const call = calls.get(chunk.id);
      if (!call || call.args !== undefined || chunk.arguments === undefined) throw new ProviderTerminalError();
      call.args = retain(chunk.arguments);
      if (chunk.extraContent != null) call.extra = retain(chunk.extraContent);
    } else if (chunk.type === "image-done") images.push(retain(chunk.image));
    else if (chunk.type === "provider-tool-done") providerTools.push(retain(chunk.tool));
    else if (chunk.type === "web-search-done") reportedNativeSearch = true;
    else if (chunk.type === "error") throw new ProviderStreamFailure(chunk.error, chunk.code);
    else if (chunk.type === "finish") {
      const id = (chunk as { responseId?: unknown }).responseId;
      finish = retain({ type: chunk.type, finishReason: chunk.finishReason, usage: chunk.usage,
        reasoningDetails: chunk.reasoningDetails, ...(typeof id === "string" ? { responseId: id } : {}) });
      break;
    }
  }
  signal?.throwIfAborted();
  if (!finish || finish.finishReason === "error") throw Error("Provider stream did not complete successfully");
  const toolCalls: ProviderToolCallPart[] = [...calls].map(([id, call]) => {
    if (!call.name || call.args === undefined) throw new ProviderTerminalError();
    return { id, name: call.name, arguments: call.args, ...(call.extra && { extraContent: call.extra }) };
  });
  if (choice === "required" && reportedNativeSearch && !toolCalls.length) throw new ProviderToolChoiceError("required");
  const responseId = (finish as {responseId?: unknown}).responseId;
  return { content: content || null, reasoning: reasoning || null, reasoningDetails: finish.reasoningDetails,
    ...(typeof responseId === "string" ? { responseId } : {}),
    toolCalls, images, providerTools, finishReason: finish.finishReason, usage: finish.usage };
}
