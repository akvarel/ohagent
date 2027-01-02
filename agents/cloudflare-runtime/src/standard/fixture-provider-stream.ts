import type { ProviderResponse, ProviderStreamChunk } from "@standardagents/spec";

export async function* fixtureProviderStream(response: ProviderResponse): AsyncGenerator<ProviderStreamChunk> {
  if (response.content) yield { type: "content-delta", delta: response.content };
  if (response.reasoning) yield { type: "reasoning-delta", delta: response.reasoning };
  for (const call of response.toolCalls ?? []) {
    yield { type: "tool-call-start", id: call.id, name: call.name, extraContent: call.extraContent };
    yield { type: "tool-call-done", id: call.id, arguments: call.arguments, extraContent: call.extraContent };
  }
  yield { type: "finish", finishReason: response.finishReason, usage: response.usage, reasoningDetails: response.reasoningDetails };
}
