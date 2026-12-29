/** A published pending model ID can be deleted without resurrecting its result. */
export function pendingModelDeletionPatch(part, source, replace) {
  if (part === "thread") {
    return replace(source, `        const target = this.messages.find((message) => message.id === messageId);
        if (!target)
            return false;`, `        const target = this.messages.find(message => message.id === messageId) ??
            this.store.modelDraft(this.data.id);
        if (!target || target.id !== messageId)
            return false;`);
  }
  if (part !== "runtime") return source;
  source = replace(source, "export class Runtime {", `// The durable marker belongs to this exact published ID. A deleted
// identity can never be settled by a late provider result or message hook.
const modelDraftLive = (thread, draft) => !draft?.published ||
    thread.store.modelDraft(thread.threadId)?.id === draft.id;
export class Runtime {`);
  source = replace(source, "                        if (draft.parentId && !thread.messages.some(m => m.id === draft.parentId)) return;",
    "                        if (!modelDraftLive(thread, draft) || draft.parentId && !thread.messages.some(m => m.id === draft.parentId)) return;");
  source = replace(source, `        const persist = async (input, draft, callerLive = lineageLive) => lineage && canContinue() && callerLive() ? thread.persist({ ...input,
            parent_id: lineage.id, depth, prompt: prompt.name }, draft?.id, draft && { createdAt: draft.createdAt }, undefined, callerLive) : null;`, `        const persist = async (input, draft, callerLive = lineageLive) => {
            const live = () => callerLive() && modelDraftLive(thread, draft);
            return lineage && canContinue() && live() ? thread.persist({ ...input,
                parent_id: lineage.id, depth, prompt: prompt.name }, draft?.id, draft && { createdAt: draft.createdAt }, undefined, live) : null;
        };`);
  source = replace(source, "                if (!lineageLive()) return deleted();\n                if (draft?.published && !transferred()) {",
    "                if (!lineageLive() || !modelDraftLive(thread, draft)) return deleted();\n                if (draft?.published && !transferred()) {");
  source = replace(source, "draft.id, { createdAt: draft.createdAt, status: 'failed' }, undefined, lineageLive);",
    "draft.id, { createdAt: draft.createdAt, status: 'failed' }, undefined, () => lineageLive() && modelDraftLive(thread, draft));");
  source = replace(source, "            if (!canContinue()) break;\n            if (response.content)",
    "            if (!modelDraftLive(thread, draft)) return deleted();\n            if (!canContinue()) break;\n            if (response.content)");
  source = replace(source, "                this.log('error', \`Model call failed (\${prompt.model}): \${errorMessage(error)}\`);",
    "                if (!modelDraftLive(this.thread, draft)) return { kind: 'turn', reason: this.userAborted ? 'aborted_by_user' : 'message_deleted' };\n                this.log('error', \`Model call failed (\${prompt.model}): \${errorMessage(error)}\`);");
  source = replace(source, "draft.id, { createdAt: draft.createdAt, status: 'failed' });",
    "draft.id, { createdAt: draft.createdAt, status: 'failed' }, undefined, () => modelDraftLive(this.thread, draft));");
  source = replace(source, "            const calls = response.toolCalls ?? [];\n            const parentMessage = await this.thread.persist({",
    "            const live = () => modelDraftLive(this.thread, draft);\n            if (!live()) return { kind: 'turn', reason: 'message_deleted' };\n            const calls = response.toolCalls ?? [];\n            const parentMessage = await this.thread.persist({");
  source = replace(source, "}, draft?.id, draft && { createdAt: draft.createdAt }, undefined, undefined, responseOrigins.get(response)?.fingerprint, this.thread.store.encodeProviderExtensions(calls));",
    "}, draft?.id, draft && { createdAt: draft.createdAt }, undefined, live, responseOrigins.get(response)?.fingerprint, this.thread.store.encodeProviderExtensions(calls));\n            if (!parentMessage || !this.thread.messages.some(m => m.id === parentMessage.id))\n                return { kind: 'turn', reason: 'message_deleted' };");
  return source;
}
