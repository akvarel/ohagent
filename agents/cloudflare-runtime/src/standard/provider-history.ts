import type { ProviderAssistantMessage, ProviderMessage, ProviderToolMessage } from "@standardagents/spec";

type Results = Map<string, ProviderToolMessage>;

// Providers need one contiguous tool exchange per assistant request. A
// trusted tool or hook can inject input before its result, so the persisted
// chronology can differ from this provider-only view.
export function pairToolResults(history: readonly ProviderMessage[],
  derive?: (original: ProviderAssistantMessage, projected: ProviderAssistantMessage) => void): ProviderMessage[] {
  const groups = new Map<ProviderAssistantMessage, Results>();
  const pending = new Map<string, { name: string; results: Results } | null>();
  const visible: ProviderMessage[] = [];
  for (const message of history) {
    if (message.role === "tool") {
      const match = pending.get(message.toolCallId);
      if (match && match.name === message.toolName) {
        match.results.set(message.toolCallId, message);
        pending.delete(message.toolCallId);
      }
      continue;
    }
    visible.push(message);
    if (message.role !== "assistant" || !message.toolCalls?.length) continue;
    const results: Results = new Map();
    groups.set(message, results);
    for (const call of message.toolCalls) {
      // Filters can duplicate a request or remove an earlier result. Once
      // two outstanding calls share an ID, no later result can identify its
      // owner reliably. Quarantine that ID for the rest of this projection.
      // A settled ID was deleted above and can be used again normally.
      pending.set(call.id, pending.has(call.id) ? null : { name: call.name, results });
    }
  }

  return visible.flatMap<ProviderMessage>(message => {
    if (message.role !== "assistant" || !message.toolCalls?.length) return [message];
    const results = groups.get(message)!;
    const { toolCalls, ...textOnly } = message;
    const answered = toolCalls.filter(call => results.has(call.id));
    if (answered.length) {
      const projected = { ...textOnly, toolCalls: answered };
      derive?.(message, projected);
      return [projected, ...answered.map(call => results.get(call.id)!)];
    }

    // Omit unanswered calls without undoing a history filter or manufacturing
    // results for work that was stopped. Preserve any visible assistant text.
    // The pinned runtime can also produce content parts for an attachment.
    const content: unknown = textOnly.content;
    const visibleText = typeof content === "string" ? content.trim() !== "" : Array.isArray(content) && content.length > 0;
    if (visibleText) derive?.(message, textOnly);
    return visibleText ? [textOnly] : [];
  });
}
