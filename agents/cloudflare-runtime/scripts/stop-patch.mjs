// HTTP Stop is distinct from ThreadState.stopSession and from termination.
// Keep its reason on the exact active execution and pass the existing signal
// to model I/O and guest code without clearing queued work.
export function stopPatch(part, source, replace) {
  // The host reuses Thread instances across pumps. If the SQLite write
  // fails, keep the old running timestamp so recovery still recognizes
  // its durable Stop marker. Only publish an acknowledged status.
  if (part === "thread") return replace(source,
    `    setStatusRecord(status) {
        this.data.status = status;
        this.save();`,
    `    setStatusRecord(status) {
        this.store.save({ ...this.data, status });
        this.data.status = status;`);
  if (part !== "runtime") return source;
  // If Stop settlement rolled back, the watchdog (or the next pump)
  // must settle that exact run before a successor clears its Stop marker.
  source = replace(source,
    "            if (queued.length && !thread.data.terminated) {",
    "            if (queued.length && !thread.data.terminated && !(execution.userAborted && thread.data.status.state === 'running')) {");
  source = replace(source, "    requestSessionStop(thread, options) {", `    abortByUser(threadId) {
        const run = this.executions.get(threadId);
        if (!run || run.userAborted || run.thread.data.status.state !== 'running') return;
        run.userAborted = true;
        run.stopped = true;
        run.endReason = 'aborted_by_user';
        run.abort.abort(new Error('aborted_by_user'));
    }
    async waitForDeletion(ids) {
        const draining = [];
        for (const id of ids) {
            const run = this.executions.get(id);
            if (!run) continue;
            this.abortByUser(id);
            draining.push(run.done);
        }
        await Promise.allSettled(draining);
    }
    forgetDeleted(ids, parent) {
        for (const id of ids) this.threads.delete(id);
        if (parent) {
            const thread = this.threads.get(parent);
            if (thread) thread.data.children = thread.data.children.filter(child => !ids.includes(child.reference));
        }
        const deleted = new Set(ids);
        for (const key of this.providers.keys()) {
            if (deleted.has(JSON.parse(key)[0])) this.providers.delete(key);
        }
    }
    requestSessionStop(thread, options) {`);
  source = replace(source, "                this.runtime.onEvent?.({ type: 'error', threadId: this.thread.threadId, message: `Handler",
    "                if (this.userAborted) break;\n                this.runtime.onEvent?.({ type: 'error', threadId: this.thread.threadId, message: `Handler");
  source = replace(source, "                response = await this.runtime.callModel(this.thread, prompt, request, draft);",
    "                this.abort.signal.throwIfAborted();\n                response = await this.runtime.callModel(this.thread, prompt, request, draft);\n                this.abort.signal.throwIfAborted();");
  source = replace(source, "                this.endReason = 'step_error';",
    "                if (this.userAborted) return { kind: 'turn', reason: 'aborted_by_user' };\n                this.endReason = 'step_error';");
  source = replace(source, "                    await this.executeToolCall(call, side, config, prompt.name);",
    "                    if (this.userAborted) break;\n                    await this.executeToolCall(call, side, config, prompt.name);");
  source = replace(source, "        const started = nowUs();",
    "        const started = nowUs();\n        this.thread.store.put(this.thread.threadId, 'user_stop_since', null);");
  source = replace(source, `        for (const entry of tools) {
            if (entry.kind === 'tool')
                await this.executeQueuedTool(entry);
        }`, `        for (let i = 0; i < tools.length; i++) {
            if (this.userAborted) {
                this.thread.store.saveQueue(this.thread.threadId,
                    [...tools.slice(i), ...this.thread.store.loadQueue(this.thread.threadId)]);
                break;
            }
            const entry = tools[i];
            if (entry.kind === 'tool') await this.executeQueuedTool(entry);
        }`);
  source = replace(source, "        result = await this.applyToolHook('before_store_tool_result', toolCall, result);",
    "        if (this.userAborted) return;\n        result = await this.applyToolHook('before_store_tool_result', toolCall, result);");
  source = replace(source, "        const status = this.sessionFailed\n", `        const status = this.userAborted
            ? { state: 'idle', since: nowUs(), reason: 'aborted_by_user' }
            : this.sessionFailed
`);
  source = replace(source, "this.endReason === 'awaiting_human' ? 'awaiting_human' : 'idle'",
    "status.reason === 'awaiting_human' ? 'awaiting_human' : 'idle'");
  return source;
}

export function stopDeclarations(part, source, replace) {
  if (part !== "runtime") return source;
  return replace(source, "    isBusy(threadId: string): boolean;",
    "    isBusy(threadId: string): boolean;\n    abortByUser(threadId: string): void;\n    waitForDeletion(ids: string[]): Promise<void>;\n    forgetDeleted(ids: string[], parent: string | null): void;");
}
