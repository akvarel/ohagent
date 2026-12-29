/** Pending client input is already addressable; deletion fences its later materialization. */
export function pendingInputDeletionPatch(part, source, replace) {
  if (part === "thread") {
    source = replace(source, `        const target = this.messages.find(message => message.id === messageId) ??
            this.store.modelDraft(this.data.id);
        if (!target || target.id !== messageId)
            return false;`, `        const exists = this.messages.some(message => message.id === messageId) ||
            this.store.modelDraft(this.data.id)?.id === messageId ||
            this.store.loadQueue(this.data.id).some(entry => entry.kind === 'message' && entry.id === messageId);
        if (!exists) return false;`);
    return replace(source, `            if (entry.kind === 'message' && !this.messages.some(message => message.id === entry.id)) {
                const attachments = await this.materializeAttachments(entry.attachments ?? []);
                await this.persist({
                    role: entry.role,
                    content: entry.content,
                    silent: entry.silent,
                    metadata: { ...entry.metadata, queued: undefined },
                    attachments: attachments.length ? attachments : null,
                }, entry.id);`, `            if (entry.kind === 'message' && !this.messages.some(message => message.id === entry.id)) {
                // A stale snapshot cannot recreate a deleted accepted ID.
                // persist checks again after asynchronous creation hooks.
                const live = () => this.store.loadQueue(this.data.id).some(q => q.kind === 'message' && q.id === entry.id);
                if (!live()) continue;
                const attachments = await this.materializeAttachments(entry.attachments ?? []);
                await this.persist({
                    role: entry.role,
                    content: entry.content,
                    silent: entry.silent,
                    metadata: { ...entry.metadata, queued: undefined },
                    attachments: attachments.length ? attachments : null,
                }, entry.id, undefined, undefined, live);`);
  }
  if (part !== "runtime") return source;
  source = replace(source, `            await this.drainQueuedTools();
            await this.loop();`, `            const initial = this.thread.store.loadQueue(this.thread.threadId);
            const inputWakes = initial.filter(entry => entry.kind === 'message' && entry.side === this.currentSide);
            await this.drainQueuedTools();
            // The input-only wake was selected before its materialization.
            // If all of those IDs disappeared, do not invent a prompt turn
            // from prior history. The finalizer will drain any later wakes.
            if (inputWakes.length && !initial.some(entry => entry.kind === 'tool') &&
                !inputWakes.some(entry => this.thread.messages.some(message => message.id === entry.id))) {
                this.endReason = 'message_deleted';
            } else await this.loop();`);
  source = replace(source, `            if (metadata.handler_delivered)
                continue;
            const pause =`, `            if (metadata.handler_delivered || !this.thread.messages.includes(message))
                continue;
            const pause =`);
  return replace(source, `                if (this.userAborted) break;
            }
            this.thread.store.beginHandler(`, `                if (this.userAborted) break;
            }
            if (!this.thread.messages.includes(message)) continue;
            this.thread.store.beginHandler(`);
}
