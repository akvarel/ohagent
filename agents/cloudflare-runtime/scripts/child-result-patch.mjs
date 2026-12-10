// Return the mapped child result and its file copies through one local
// transaction. Don't let a failed queue write leave a partial result.
export function childResultPatch(part, source, replace) {
  if (part !== "runtime") return source;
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
        });`, `        const status = this.sessionFailed ? 'failed' : 'idle';
        const result = this.thread.lastSessionResult ?? this.sessionStopOptions?.result ?? 'The session ended without a result.';
        const label = this.sessionFailed ? 'has reported a failure' : 'has returned the following result';
        const committed = this.thread.store.commitChildResult(this.thread.threadId, parent.threadId, status, () =>
            parent.queueEntry({
                role: this.thread.parentInboundRole,
                content: \`Subagent (reference: \${this.thread.threadId}) \${label}:\\n\\n\${result}\`,
                silent: true,
                attachments: parent.copyAttachmentsFrom(this.thread, this.sessionAttachments, true),
                metadata: { subagent_id: this.thread.threadId },
            }));
        if (!committed) return;
        entry.status = status;
        const queued = committed.queued;
        if (!queued) return;
        const paused = this.thread.store.pauseFixtureChildResultAfterCommit?.(queued.content);
        if (paused) {
            this.runtime.emit(parent, 'fixture_after_child_result_commit', { messageId: queued.id, childId: this.thread.threadId });
            await paused;
        }
        void this.runtime.start(parent, queued.side);`);
}
