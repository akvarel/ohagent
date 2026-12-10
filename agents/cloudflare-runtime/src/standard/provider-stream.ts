import type { Message, ProviderResponse, ProviderStreamChunk, ProviderToolCallPart } from "@standardagents/spec";

/** A provider did not honor a no-tool request; do not retry an uncertain call. */
export class ProviderToolChoiceError extends Error {
  constructor() {
    super("Provider returned tool calls despite toolChoice 'none'");
  }
}

export type ModelDraft = {
  id: string; createdAt: number; prompt: string; published: boolean; content: string; reasoning: string;
};

export function modelDraftRecord(draft: ModelDraft): Message {
  return {
    id: draft.id, role: "assistant", content: null, created_at: draft.createdAt, depth: 0,
    silent: false, metadata: {}, status: "pending", name: null, tool_calls: null, tool_call_id: null,
    tool_status: null, parent_id: null, attachments: null, reasoning_content: null, reasoning_details: null,
    prompt: draft.prompt,
  };
}

export async function collectProviderStream(stream: AsyncIterable<ProviderStreamChunk>, draft: ModelDraft,
  publish: (kind: "content" | "reasoning", chunk: string, first: boolean) => void,
  signal?: AbortSignal): Promise<ProviderResponse> {
  const calls = new Map<string, { name: string; args?: Record<string, unknown>; extra?: Record<string, unknown> }>();
  const images: NonNullable<ProviderResponse["images"]> = [];
  const providerTools: NonNullable<ProviderResponse["providerTools"]> = [];
  let finish: Extract<ProviderStreamChunk, { type: "finish" }> | undefined;
  for await (const chunk of stream) {
    signal?.throwIfAborted();
    if (chunk.type === "content-delta" || chunk.type === "reasoning-delta") {
      if (!chunk.delta.length) continue;
      const first = !draft.published;
      draft.published = true;
      if (chunk.type === "content-delta") draft.content += chunk.delta;
      else draft.reasoning += chunk.delta;
      publish(chunk.type === "content-delta" ? "content" : "reasoning", chunk.delta, first);
    } else if (chunk.type === "tool-call-start") {
      if (calls.has(chunk.id)) throw Error("Duplicate streamed tool ID");
      calls.set(chunk.id, { name: chunk.name, extra: chunk.extraContent });
    } else if (chunk.type === "tool-call-done") {
      const call = calls.get(chunk.id);
      if (!call || call.args !== undefined) throw Error("Unexpected streamed tool completion");
      call.args = chunk.arguments;
      call.extra = chunk.extraContent ?? call.extra;
    } else if (chunk.type === "image-done") images.push(chunk.image);
    else if (chunk.type === "provider-tool-done") providerTools.push(chunk.tool);
    else if (chunk.type === "error") throw Error(chunk.error);
    else if (chunk.type === "finish") {
      finish = chunk;
      break;
    }
  }
  signal?.throwIfAborted();
  if (!finish || finish.finishReason === "error") throw Error("Provider stream did not complete successfully");
  const toolCalls: ProviderToolCallPart[] = [...calls].map(([id, call]) => {
    if (!call.name || call.args === undefined) throw Error("Provider stream ended with an incomplete tool call");
    return { id, name: call.name, arguments: call.args, ...(call.extra && { extraContent: call.extra }) };
  });
  return { content: draft.content || null, reasoning: draft.reasoning || null, reasoningDetails: finish.reasoningDetails,
    toolCalls, images, providerTools, finishReason: finish.finishReason, usage: finish.usage };
}
