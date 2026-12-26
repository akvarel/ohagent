import type { Message } from "@standardagents/spec";

/**
 * Tool IDs belong to a provider request, not the thread. Match results to
 * the preceding caller in persisted order and in the same conversation
 * scope. Nested prompt results are siblings of their calling message.
 */
export function toolResultParents(messages: readonly Message[]): Map<string, string> {
  const calls = new Map<string, Map<string, string>>();
  const parents = new Map<string, string>();
  for (const message of messages) {
    const scope = JSON.stringify([message.depth ?? 0, message.parent_id ?? null]);
    let scoped = calls.get(scope);
    if (!scoped) calls.set(scope, scoped = new Map());
    if (message.role === "tool" && message.tool_call_id) {
      const caller = scoped.get(message.tool_call_id);
      if (caller) parents.set(message.id, caller);
    }
    if (!message.tool_calls || (message.role !== "assistant" && message.role !== "user")) continue;
    let entries: unknown;
    try { entries = JSON.parse(message.tool_calls); } catch { continue; }
    if (!Array.isArray(entries)) continue;
    for (const call of entries) {
      if (typeof call?.id === "string" && call.id) scoped.set(call.id, message.id);
    }
  }
  return parents;
}

/** Cascade through exact nested-parent links and the scoped tool results. */
export function messageDeletionIds(messages: readonly Message[], root: string): Set<string> {
  const children = new Map<string, string[]>();
  function link(parent: string | null | undefined, child: string) {
    if (!parent) return;
    let entries = children.get(parent);
    if (!entries) children.set(parent, entries = []);
    entries.push(child);
  }
  for (const message of messages) link(message.parent_id, message.id);
  for (const [result, caller] of toolResultParents(messages)) link(caller, result);
  const removed = new Set([root]);
  const pending = [root];
  while (pending.length) {
    for (const child of children.get(pending.pop()!) ?? []) {
      if (removed.has(child)) continue;
      removed.add(child);
      pending.push(child);
    }
  }
  return removed;
}
