// Deleting a persisted caller revokes its trace authority, not the whole
// thread's execution authority. No rollback of an already-dispatched effect.
export function activeDeletionPatch(part, source, replace) {
  if (part === "thread") {
    source = replace(source, "async persist(input, acceptedId, presentation, commitQueuedCall) {",
      "async persist(input, acceptedId, presentation, commitQueuedCall, traceLive) {\n        if (traceLive && !traceLive()) return null;");
    return replace(source, "        if (acceptedId) message.id = acceptedId;",
      "        // A message hook can yield to a client deletion. Check again at commit.\n        if (traceLive && !traceLive()) return null;\n        if (acceptedId) message.id = acceptedId;");
  }
  if (part !== "runtime") return source;
  source = replace(source, "                    const publish = required ? undefined : (kind, chunk, first) => {",
    "                    const publish = required ? undefined : (kind, chunk, first) => {\n                        if (draft.parentId && !thread.messages.some(m => m.id === draft.parentId)) return;");
  source = replace(source, "        const canContinue = () => !transferred() && execution?.abort.signal.aborted !== true;",
    "        const lineageLive = () => !lineage || thread.messages.some(m => m.id === lineage.id);\n        const deleted = () => ({ status: 'error', error: 'Calling message deleted' });\n        const canContinue = () => lineageLive() && !transferred() && execution?.abort.signal.aborted !== true;");
  source = replace(source, "        const persist = async (input, draft) => lineage && canContinue() ? thread.persist({ ...input,\n            parent_id: lineage.id, depth, prompt: prompt.name }, draft?.id, draft && { createdAt: draft.createdAt }) : null;",
    "        const persist = async (input, draft, callerLive = lineageLive) => lineage && canContinue() && callerLive() ? thread.persist({ ...input,\n            parent_id: lineage.id, depth, prompt: prompt.name }, draft?.id, draft && { createdAt: draft.createdAt }, undefined, callerLive) : null;");
  source = replace(source, "                if (draft?.published && !transferred()) {",
    "                if (!lineageLive()) return deleted();\n                if (draft?.published && !transferred()) {");
  source = replace(source, "draft.id, { createdAt: draft.createdAt, status: 'failed' });\n                }\n                throw error;",
    "draft.id, { createdAt: draft.createdAt, status: 'failed' }, undefined, lineageLive);\n                }\n                throw error;");
  source = replace(source, "            if (!calls.length)\n                break;\n            for (const call of calls) {",
    "            const callerLive = () => lineageLive() && (!lineage || (parent && thread.messages.some(m => m.id === parent.id)));\n            if (!callerLive()) return deleted();\n            if (!calls.length)\n                break;\n            for (const call of calls) {");
  source = replace(source, "                if (!canContinue()) break nested;\n                const target",
    "                if (!callerLive()) return deleted();\n                if (!canContinue()) break nested;\n                const target");
  source = replace(source, "                    if (!canContinue()) break nested;\n                }\n                let result;",
    "                    if (!callerLive()) return deleted();\n                    if (!canContinue()) break nested;\n                }\n                let result;");
  source = replace(source, "                if (hookCall && canContinue()) {\n                    if (lineage) result",
    "                if (!callerLive()) return deleted();\n                if (hookCall && canContinue()) {\n                    if (lineage) result");
  source = replace(source, "                        attachments: files.length ? files : null, metadata: { side } });",
    "                        attachments: files.length ? files : null, metadata: { side } }, undefined, callerLive);");
  source = replace(source, "                if (hookCall && canContinue()) {\n                    this.notify({ type: 'event', threadId: thread.threadId, event: 'tool_call_done',",
    "                if (!callerLive()) return deleted();\n                if (hookCall && canContinue()) {\n                    this.notify({ type: 'event', threadId: thread.threadId, event: 'tool_call_done',");
  source = replace(source, "            if (!callerLive()) return deleted();\n            if (!calls.length)",
    "            const callLive = () => callerLive() && canContinue();\n            if (!callerLive()) return deleted();\n            if (!calls.length)");
  for (const [needle, value] of [
    ["'tool_call_started', hookCall, progress, canContinue)", "'tool_call_started', hookCall, progress, callLive)"],
    ["'before_store_tool_result', hookCall, result, canContinue)", "'before_store_tool_result', hookCall, result, callLive)"],
    ["name, hookCall, result, canContinue)", "name, hookCall, result, callLive)"],
    ["'tool_call_done', hookCall, result, canContinue)", "'tool_call_done', hookCall, result, callLive)"],
  ]) source = replace(source, needle, value);
  source = replace(source, "                if (lineage && canContinue()) {\n                    const files",
    "                if (!callerLive()) return deleted();\n                if (lineage && canContinue()) {\n                    const files");
  source = replace(source, "                toolLog.push(", "                if (!callerLive()) return deleted();\n                toolLog.push(");
  source = replace(source, "        const includeText = config.includeTextResponse ?? true;",
    "        if (!lineageLive()) return deleted();\n        const includeText = config.includeTextResponse ?? true;");
  source = replace(source, "    async executeToolCall(call, side, config, promptName, namedSpec, lineage) {",
    "    async executeToolCall(call, side, config, promptName, namedSpec, lineage) {\n        const callerLive = () => !lineage || this.thread.messages.some(m => m.id === lineage.id);\n        if (!callerLive()) return;");
  source = replace(source, "        if (this.abort.signal.aborted) return;\n        let result;\n        try {\n            result = spec",
    "        if (this.abort.signal.aborted || !callerLive()) return;\n        let result;\n        try {\n            result = spec");
  source = replace(source, "        if (this.userAborted) return;\n        const requestId",
    "        if (this.userAborted || !callerLive()) return;\n        const requestId");
  source = replace(source, "        const attachments = await this.thread.materializeAttachments(result.attachments ?? []);\n        await this.thread.persist({",
    "        if (!callerLive()) return;\n        const attachments = await this.thread.materializeAttachments(result.attachments ?? []);\n        const savedResult = await this.thread.persist({");
  source = replace(source, "            prompt: promptName,\n        });\n        this.runtime.notify({ type: 'tool_done'",
    "            prompt: promptName,\n        }, undefined, undefined, undefined, callerLive);\n        if (!savedResult || !callerLive()) return;\n        this.runtime.notify({ type: 'tool_done'");
  source = replace(source, "        this.applyStopBindings(call, result, config, side);",
    "        if (callerLive()) this.applyStopBindings(call, result, config, side);");
  // Do not immediately regenerate the very tool call that the client removed.
  // This only ends the current root side turn, not queued successor turns.
  source = replace(source, "                    await this.executeToolCall(call, side, config, prompt.name, undefined, parentMessage);",
    "                    await this.executeToolCall(call, side, config, prompt.name, undefined, parentMessage);\n                    if (!this.thread.messages.some(m => m.id === parentMessage.id))\n                        return { kind: 'turn', reason: 'message_deleted' };");
  return source;
}
