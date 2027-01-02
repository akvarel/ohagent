// Return the mapped child result and its file copies through one local
// transaction. Don't let a failed queue write leave a partial result.
export function childResultPatch(part, source, replace) {
  if (part !== "runtime") return source;
  source = replace(source, `    async settle() {
        const status = this.userAborted
            ? { state: 'idle', since: nowUs(), reason: 'aborted_by_user' }
            : this.sessionFailed
            ? { state: 'failed', since: nowUs(), reason: this.endReason ?? 'fatal_error' }
            : { state: 'idle', since: nowUs(), reason: this.endReason ?? (this.stopped ? 'aborted' : 'stop_on_response') };
        this.thread.data.status = status;
        this.thread.save();
        this.thread.activePrompt = null;
        this.thread.activeSide = null;
        this.runtime.notify({ type: 'status', threadId: this.thread.threadId, status });`, `    committedTerminalStatus;
    settlementStatus() {
        return this.userAborted
            ? { state: 'idle', since: nowUs(), reason: 'aborted_by_user' }
            : this.sessionFailed
            ? { state: 'failed', since: nowUs(), reason: this.endReason ?? 'fatal_error' }
            : { state: 'idle', since: nowUs(), reason: this.endReason ?? (this.stopped ? 'aborted' : 'stop_on_response') };
    }
    async settle() {
        const status = this.committedTerminalStatus ?? this.settlementStatus();
        this.thread.activePrompt = null;
        this.thread.activeSide = null;
        if (!this.committedTerminalStatus) this.thread.setStatusRecord(status);`);
  return replace(source, `        const mode = entry.parentCommunication ?? 'implicit';
        entry.status = this.sessionFailed ? 'failed' : 'idle';
        parent.save();
        if (mode === 'explicit')
            return;
        const result = this.thread.lastSessionResult ?? this.sessionStopOptions?.result ?? 'The session ended without a result.';
        const label = this.sessionFailed ? 'has reported a failure' : 'has returned the following result';
        const attachments = [];
        for (const childPath of this.sessionAttachments) {
            try {
                const record = parent.files.importFrom(this.thread.store.filesRoot(this.thread.threadId), childPath);
                attachments.push({ id: record.path, type: 'file', path: record.path, name: record.name, mimeType: record.mimeType, size: record.size });
            }
            catch (error) {
                this.log('warn', \`Could not copy attachment '\${childPath}' to the parent: \${errorMessage(error)}\`);
            }
        }
        await parent.queueMessage({
            role: this.thread.parentInboundRole,
            content: \`Subagent (reference: \${this.thread.threadId}) \${label}:\\n\\n\${result}\`,
            silent: true,
            attachments: attachments.length ? attachments : undefined,
            metadata: { subagent_id: this.thread.threadId },
        });`, `        if (this.abort.signal.aborted) return;
        const status = this.settlementStatus();
        const startedAt = this.thread.data.status.since;
        const result = this.thread.lastSessionResult ?? this.sessionStopOptions?.result ?? 'The session ended without a result.';
        const label = this.sessionFailed ? 'has reported a failure' : 'has returned the following result';
        const committed = this.thread.store.commitChildResult(this.thread.threadId, parent.threadId, startedAt, status, () =>
            parent.queueEntry({
                role: this.thread.parentInboundRole,
                content: \`Subagent (reference: \${this.thread.threadId}) \${label}:\\n\\n\${result}\`,
                silent: true,
                attachments: parent.copyAttachmentsFrom(this.thread, this.sessionAttachments, true),
                metadata: { subagent_id: this.thread.threadId },
            }));
        if (!committed) return;
        this.committedTerminalStatus = status;
        this.thread.data.status = status;
        entry.status = status.state;
        this.runtime.notify({ type: 'status', threadId: this.thread.threadId, status });
        const queued = committed.queued;
        if (!queued) return;
        const paused = this.thread.store.pauseFixtureChildResultAfterCommit?.(queued.content);
        if (paused) {
            this.runtime.emit(parent, 'fixture_after_child_result_commit', { messageId: queued.id, childId: this.thread.threadId });
            await paused;
        }
        void this.runtime.start(parent, queued.side);`);
}
