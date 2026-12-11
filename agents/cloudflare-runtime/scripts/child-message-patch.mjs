// Initial and later parent deliveries commit referenced copies with the queue
// entry. Preserve the boot order, and start only after SQLite commits.
export function childMessagePatch(part, source, replace) {
  if (part === "runtime") {
    source = replace(source, `    async settle() {
        while (this.runs.size) {`, `    blockingChildInputs = new Map();
    watchBlockingChildInput(threadId, id, signal) {
        const inputs = this.blockingChildInputs.get(threadId) ?? new Map();
        this.blockingChildInputs.set(threadId, inputs);
        let finish;
        const result = new Promise(resolve => {
            const onAbort = () => finish({ status: 'error', error: 'Blocking call interrupted' });
            finish = outcome => {
                if (!inputs.delete(id)) return;
                if (!inputs.size) this.blockingChildInputs.delete(threadId);
                signal.removeEventListener('abort', onAbort);
                resolve(outcome);
            };
            inputs.set(id, finish);
            if (signal.aborted) onAbort();
            else signal.addEventListener('abort', onAbort, { once: true });
        });
        return { result, finish };
    }
    cancelBlockingChildInputs(threadId) {
        for (const finish of this.blockingChildInputs.get(threadId)?.values() ?? [])
            finish({ status: 'error', error: 'Child thread no longer available' });
    }
    finishBlockingChildRun(execution, settled) {
        const thread = execution.thread;
        const inputs = this.blockingChildInputs.get(thread.threadId);
        if (!inputs) return;
        const queued = new Set(this.store.loadQueue(thread.threadId).map(entry => entry.id));
        const delivered = new Set(thread.messages.map(message => message.id));
        // One execution owns this thread. At its close, resolve only the
        // watched receipts it drained/claimed, before start resets its result.
        for (const [id, finish] of inputs) {
            if (queued.has(id)) continue;
            if (!delivered.has(id))
                finish({ status: 'error', error: 'Child input no longer available' });
            else if (!settled || (execution.abort.signal.aborted && !execution.committedTerminalStatus))
                finish({ status: 'error', error: 'Child session interrupted' });
            else
                finish({ status: 'success', result: thread.lastSessionResult ?? 'The subagent session ended without a result.' });
        }
    }
    async settle() {
        while (this.runs.size) {`);
    source = replace(source, "        const done = execution.run().finally(() => {", `        const done = execution.run().then(
            () => this.finishBlockingChildRun(execution, true),
            error => { this.finishBlockingChildRun(execution, false); throw error; },
        ).finally(() => {`);
    source = replace(source, "    requestTerminate(thread) {", `    requestTerminate(thread) {
        this.cancelBlockingChildInputs(thread.threadId);`);
    source = replace(source, `    async waitForDeletion(ids) {
        const draining = [];`, `    async waitForDeletion(ids) {
        for (const id of ids) this.cancelBlockingChildInputs(id);
        const draining = [];`);
    source = replace(source, `        const initProperty = relationship.initUserMessageProperty;
        const content = initProperty ? asText(options.args[initProperty]) : options.message;
        // §8.1: the copy belongs to the child, not to its initial text — a blocking child with
        // no message mapping still gets the files, on the JSON arguments subagent_create queues.
        const attachments = options.attachments?.length ? child.copyAttachmentsFrom(parent, options.attachments) : undefined;
        if (content) {
            await child.queueMessage({
                role: 'user',
                content,
                attachments,
                metadata: { subagent_id: child.threadId, forwarded_from: parent.threadId },
            }, { trigger: false });
        }
        if (options.start !== false && (content || childAgent.sideA.handler)) {`, `        const initProperty = relationship.initUserMessageProperty;
        const mapped = initProperty ? asText(options.args[initProperty]) : options.message;
        const content = mapped || (options.blockingArgsFallback ? JSON.stringify(options.args) : '');
        const hasInput = Boolean(content || options.attachments?.length);
        if (hasInput) {
            try {
                await child.queueParentMessage(parent, {
                    role: 'user', content,
                    metadata: { subagent_id: child.threadId, forwarded_from: parent.threadId },
                }, options.attachments ?? [], { trigger: false });
            }
            catch (error) {
                // Initial delivery is separate from creation: keep the registry
                // entry and any effects of completed creation hooks.
                throw new Error(\`Child \${child.threadId} was created, but its initial input was not accepted: \${errorMessage(error)}. Use subagent_message to retry delivery.\`);
            }
        }
        if (options.start !== false && (hasInput || childAgent.sideA.handler)) {`);
    source = replace(source, "        return { thread: child, entry, attachments };", "        return { thread: child, entry, hasInput };");
    source = replace(source, `            const created = await this.runtime.createChild(this.thread, side, relationship, {
                name: instanceName,
                args: validated.value,
                message: typeof args.message === 'string' ? args.message : undefined,
                start: false,
                attachments: declaredAttachments,
            });
            child = created.thread;
            const kickoff = relationship.initUserMessageProperty ? asText(validated.value[relationship.initUserMessageProperty]) : undefined;
            const hasMessage = Boolean(kickoff || args.message);
            if (relationship.blocking && !hasMessage) {
                await child.queueMessage({ role: 'user', content: JSON.stringify(validated.value), attachments: created.attachments }, { trigger: false });
            }
            if (hasMessage || relationship.blocking) {`, `            let created;
            try {
                created = await this.runtime.createChild(this.thread, side, relationship, {
                    name: instanceName,
                    args: validated.value,
                    message: typeof args.message === 'string' ? args.message : undefined,
                    start: false,
                    blockingArgsFallback: relationship.blocking,
                    attachments: declaredAttachments,
                });
            }
            catch (error) {
                return { status: 'error', error: errorMessage(error) };
            }
            child = created.thread;
            if (created.hasInput || relationship.blocking) {`);
    source = replace(source, `                const content = relationship.initUserMessageProperty
                    ? asText(validated.value[relationship.initUserMessageProperty])
                    : asText(args.message ?? validated.value.message ?? '');
                const attachments = declaredAttachments.length ? child.copyAttachmentsFrom(this.thread, declaredAttachments) : undefined;
                if (content) {
                    await child.queueMessage({ role: 'user', content, attachments });
                }
                await this.runtime.start(child, 'a');
                const result = child.lastSessionResult ?? 'The subagent session ended without a result.';
                return { status: 'success', result };`, `                const mapped = relationship.initUserMessageProperty
                    ? asText(validated.value[relationship.initUserMessageProperty])
                    : asText(args.message ?? validated.value.message ?? '');
                // A continuation is a new message, not a rewrite of spawn-time
                // arguments. Keep attachment-only input even without text.
                const content = mapped || (declaredAttachments.length ? '' : JSON.stringify(validated.value));
                let waiter;
                try {
                    ({ waiter } = await child.queueParentMessage(this.thread, {
                        role: 'user', content,
                        metadata: { subagent_id: child.threadId, forwarded_from: this.thread.threadId },
                    }, declaredAttachments, { trigger: false, blockingSignal: this.abort.signal }));
                }
                catch (error) {
                    return { status: 'error', error: errorMessage(error) };
                }
                try {
                    void this.runtime.start(child, 'a').catch(() => {
                        if (!this.runtime.isBusy(child.threadId))
                            waiter.finish({ status: 'error', error: 'Child continuation could not start' });
                    });
                }
                catch {
                    waiter.finish({ status: 'error', error: 'Child continuation could not start' });
                }
                return waiter.result;`);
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
    async queueParentMessage(parent, input, refs, options = {}) {
        const entry = this.store.commitChildMessage(parent.threadId, this.threadId, () =>
            this.queueEntry({ ...input, attachments: this.copyAttachmentsFrom(parent, refs, true) }));
        // Register immediately after the synchronous commit, before any
        // await can let an already-running child drain the new message.
        const waiter = options.blockingSignal
            ? this.runtime.watchBlockingChildInput(this.threadId, entry.id, options.blockingSignal)
            : undefined;
        const paused = this.store.pauseFixtureChildMessageAfterCommit?.(entry.content);
        if (paused) {
            this.runtime.emit(parent, 'fixture_after_child_message_commit', { messageId: entry.id, childId: this.threadId });
            await paused;
        }
        if (options.trigger !== false)
            void this.runtime.start(this, entry.side);
        return { waiter };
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
