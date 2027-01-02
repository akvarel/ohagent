/** Keep untouched queued calls durable, and never replay a claimed call. */
export function queuedClaimPatch(part, source, replace) {
  if (part === "thread") {
    source = replace(source, "if (entry.kind !== 'message') return true;", "if (entry.kind !== 'message') return false;");
    source = replace(source, "async persist(input, acceptedId, presentation) {",
      "async persist(input, acceptedId, presentation, commitQueuedCall) {");
    source = replace(source, "        this.store.saveMessages(this.data.id, [...this.messages, message]);",
      `        const next = [...this.messages, message];
        if (commitQueuedCall) {
            if (!commitQueuedCall(next, message)) return null;
        } else {
            this.store.saveMessages(this.data.id, next);
        }`);
  }
  if (part !== "runtime") return source;
  source = replace(source, `        for (let i = 0; i < tools.length; i++) {
            if (this.userAborted) {
                this.thread.store.saveQueue(this.thread.threadId,
                    [...tools.slice(i), ...this.thread.store.loadQueue(this.thread.threadId)]);
                break;
            }
            const entry = tools[i];
            if (entry.kind === 'tool') await this.executeQueuedTool(entry);
        }`, `        for (const entry of tools) {
            if (this.abort.signal.aborted || this.handoffRequested) break;
            if (entry.kind === 'tool') await this.executeQueuedTool(entry);
        }`);
  // A named queued handoff can change ownership between two model steps.
  // Stop before assembling context with the old prompt or tool aliases;
  // untouched queue entries stay durable for the next execution.
  source = replace(source, `            await this.drainQueuedTools();
            const request =`, `            await this.drainQueuedTools();
            if (this.handoffRequested)
                return { kind: 'turn', reason: this.endReason ?? 'forced_human_turn' };
            const request =`);
  source = replace(source, `    async executeScopedQueuedTool(entry) {
        await this.thread.persist({`, `    async executeScopedQueuedTool(entry) {
        const draft = await this.thread.persist({`);
  source = replace(source, `            metadata: { queued_tool: true },
        });
        await this.executeToolCall({ id: entry.id, name: entry.name, arguments: entry.args },
            entry.side, null, this.thread.activePrompt, this.runtime.globalToolSpec(entry.name));`,
    `            metadata: { queued_tool: true },
        }, undefined, undefined, (next, message) => !this.abort.signal.aborted &&
            this.thread.store.claimQueuedTool(this.thread.threadId, entry, next, message.id));
        if (!draft) return;
        try {
            if (!this.abort.signal.aborted)
                await this.executeToolCall({ id: entry.id, name: entry.name, arguments: entry.args },
                    entry.side, null, this.thread.activePrompt, this.runtime.globalToolSpec(entry.name));
        } finally {
            this.runtime.finishQueuedTool(this.thread, this.userAborted ? 'aborted' : 'interrupted');
        }
        const pause = this.handoffRequested && this.thread.store.pauseFixtureQueuedHandoffAfterResult?.(entry.name);
        if (pause) {
            this.runtime.emit(this.thread, 'fixture_after_queued_handoff_result', { toolCallId: entry.id });
            await pause;
        }`);
  // tool_call_started hooks may await; a Stop during that wait must not
  // launch a tool. Preserve the existing result/error pipeline otherwise.
  source = replace(source, `        let result;
        try {
            result = spec
                ? await this.runtime.runToolSpec`, `        if (this.abort.signal.aborted) return;
        let result;
        try {
            result = spec
                ? await this.runtime.runToolSpec`);
  return source;
}
