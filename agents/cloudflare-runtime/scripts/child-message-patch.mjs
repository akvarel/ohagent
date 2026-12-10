// A later parent-to-child message owns the referenced copies and the child's
// next wake together. Start the existing child only after SQLite commits.
export function childMessagePatch(part, source, replace) {
  if (part === "runtime") {
    return replace(source, `            // §8.1 also covers later messaging: the parent names a file, the child gets its own copy.
            const attachments = child.copyAttachmentsFrom(this.thread, asAttachmentList(args.attachments));
            await child.queueMessage({
                role: 'user',
                content,
                attachments: attachments.length ? attachments : undefined,
                metadata: { subagent_id: child.threadId },
            });
            void this.runtime.start(child, 'a');`, `            try {
                await child.queueParentMessage(this.thread, {
                    role: 'user', content, metadata: { subagent_id: child.threadId },
                }, asAttachmentList(args.attachments));
            }
            catch (error) {
                return { status: 'error', error: errorMessage(error) };
            }`);
  }
  if (part !== "thread") return source;
  source = replace(source, `    async queueMessage(input, options = {}) {
        if (this.data.terminated)
            throw new Error(\`Thread \${this.data.id} is terminated\`);
        const entry = {`, `    queueEntry(input) {
        return {`);
  source = replace(source, `        const queue = this.store.loadQueue(this.data.id);
        queue.push(entry);
        this.store.saveQueue(this.data.id, queue);
        if (options.trigger !== false)
            void this.runtime.start(this, entry.side);
    }
    async updateMessage`, `    }
    async queueMessage(input, options = {}) {
        if (this.data.terminated)
            throw new Error(\`Thread \${this.data.id} is terminated\`);
        const entry = this.queueEntry(input);
        const queue = this.store.loadQueue(this.data.id);
        queue.push(entry);
        this.store.saveQueue(this.data.id, queue);
        if (options.trigger !== false)
            void this.runtime.start(this, entry.side);
    }
    async queueParentMessage(parent, input, refs) {
        const entry = this.store.commitChildMessage(parent.threadId, this.threadId, () =>
            this.queueEntry({ ...input, attachments: this.copyAttachmentsFrom(parent, refs, true) }));
        const paused = this.store.pauseFixtureChildMessageAfterCommit?.(entry.content);
        if (paused) {
            this.runtime.emit(parent, 'fixture_after_child_message_commit', { messageId: entry.id, childId: this.threadId });
            await paused;
        }
        void this.runtime.start(this, entry.side);
    }
    async updateMessage`);
  source = replace(source, "    copyAttachmentsFrom(parent, attachments) {", "    copyAttachmentsFrom(parent, attachments, strict = false) {");
  source = replace(source, `            if (!source)
                continue;
            try {
                const record = this.files.importFrom(parent.files.root, source);`, `            if (!source) {
                if (strict) throw new Error('Invalid attachment path');
                continue;
            }
            try {
                const record = this.files.importFrom(parent.files.root, source);`);
  return replace(source, `                this.runtime.log('warn', \`Could not copy attachment '\${source}' to the child: \${errorMessage(error)}\`, this.data.id);`,
    `                if (strict) throw error;
                this.runtime.log('warn', \`Could not copy attachment '\${source}' to the child: \${errorMessage(error)}\`, this.data.id);`);
}
