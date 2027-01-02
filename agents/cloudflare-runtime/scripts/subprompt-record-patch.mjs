/** Persist the trace of model-invoked prompt tools without feeding it back into
 * the root provider context. The in-memory nested context remains separate. */
export function subpromptRecordPatch(part, source, replace) {
  if (part === "thread") {
    // Select the producing prompt for message lifecycle hooks without changing
    // the actual active root turn or its signal.
    source = replace(source, "        for (const hook of this.threadHooks('before_create_message')) {",
      "        const producingPrompt = input.depth > 0 ? input.prompt : this.activePrompt;\n        for (const hook of this.threadHooks('before_create_message', producingPrompt)) {");
    source = replace(source, "message = await hook.execute(this, message, this.hookContext(hook));",
      "message = await hook.execute(this, message, this.hookContext(hook, producingPrompt));");
    source = replace(source, "        for (const hook of this.threadHooks('after_create_message')) {",
      "        for (const hook of this.threadHooks('after_create_message', producingPrompt)) {");
    source = replace(source, "await hook.execute(this, message, this.hookContext(hook));",
      "await hook.execute(this, message, this.hookContext(hook, producingPrompt));");
    source = replace(source, "threadHooks(name) {\n        return this.runtimeHooks(name)",
      "threadHooks(name, promptName) {\n        return this.runtimeHooks(name, promptName)");
    source = replace(source, "runtimeHooks(name) {\n        return resolveHooks(this.runtime.registryFor(this.data.agent_id), this.agent, this.activePrompt, name,",
      "runtimeHooks(name, promptName = this.activePrompt) {\n        return resolveHooks(this.runtime.registryFor(this.data.agent_id), this.agent, promptName, name,");
    source = replace(source, "hookContext(hook) {\n        const found = this.runtimeHooks(hook.hook)",
      "hookContext(hook, promptName) {\n        const found = this.runtimeHooks(hook.hook, promptName)");
  }
  if (part !== "runtime") return source;
  source = replace(source, "async runToolSpec(thread, spec, args, execution, side = execution?.currentSide ?? thread.activeSide ?? 'a')",
    "async runToolSpec(thread, spec, args, execution, side = execution?.currentSide ?? thread.activeSide ?? 'a', lineage)");
  source = replace(source, "return this.runSubPrompt(thread, spec, args, execution, side);",
    "return this.runSubPrompt(thread, spec, args, execution, side, lineage);");
  source = replace(source, `     * Prompt tools run a nested model loop. Its messages stay in memory: only the
     * serialized result reaches the caller's thread.
     * shortcut: nested prompt traffic is not persisted with parent_id/depth; persist it when a client needs sub-prompt history.`,
    `     * Model-invoked prompt tools retain a durable, depth-scoped trace while
     * their request context stays independent of the root conversation.`);
  source = replace(source, "async runSubPrompt(thread, spec, args, execution, side) {",
    "async runSubPrompt(thread, spec, args, execution, side, lineage) {");
  source = replace(source, `        let initial;
        try {
            const attachments = subPromptAttachments`, `        let initial, attachments;
        try {
            attachments = subPromptAttachments`);
  source = replace(source, `        const context = execution ?? new Execution(this, thread, side);
        const messages =`, `        const context = execution ?? new Execution(this, thread, side);
        const depth = lineage ? lineage.depth + 1 : 0;
        const persist = async (input, draft) => lineage && canContinue() ? thread.persist({ ...input,
            parent_id: lineage.id, depth, prompt: prompt.name }, draft?.id, draft && { createdAt: draft.createdAt }) : null;
        const ownRole = side === 'a' ? 'assistant' : 'user';
        const redactJson = value => JSON.stringify(value, (_key, item) => typeof item === 'string' ? thread.redact(item) : item);
        await persist({ role: side === 'a' ? 'user' : 'assistant', content: thread.redact(userContent),
            attachments: attachments.length ? attachments.map(file => ({ id: file.path, type: 'file',
                path: file.path, name: file.name, size: file.size, mimeType: file.mimeType,
                ...(file.width !== undefined ? { width: file.width } : {}),
                ...(file.height !== undefined ? { height: file.height } : {}) })) : null });
        const messages =`);
  source = replace(source, `            const response = await this.callModel(thread, prompt, {`,
    `            // Until the live stream redactor supports split secret values,
            // retain the generate path for nested prompts with secret env data.
            const draft = lineage && side === 'a' && this.streamAssistant &&
                !Object.entries(thread.data.env).some(([name, value]) => value && (thread.data.envTypes[name] ?? 'secret') === 'secret')
                ? { id: newId(), createdAt: nowUs(), prompt: prompt.name, depth, parentId: lineage.id,
                    published: false, content: '', reasoning: '' }
                : undefined;
            let response;
            try {
                response = await this.callModel(thread, prompt, {`);
  source = replace(source, `                    : undefined,
            });
            if (!canContinue()) break;`,
    `                    : undefined,
                }, draft);
            }
            catch (error) {
                if (draft?.published && !transferred()) {
                    await thread.persist({ role: 'assistant', content: thread.redact(draft.content) || null,
                        reasoning_content: thread.redact(draft.reasoning) || null,
                        parent_id: lineage.id, depth, prompt: prompt.name },
                        draft.id, { createdAt: draft.createdAt, status: 'failed' });
                }
                throw error;
            }
            if (!canContinue()) break;`);
  source = replace(source, `            if (response.reasoning) {
                messages.push({ role: 'assistant', content: response.content ?? null, reasoning: response.reasoning });
            }
            else if (response.content) {
                messages.push({ role: 'assistant', content: response.content });
            }
`, "");
  source = replace(source, `            const calls = response.toolCalls ?? [];
            if (!calls.length)
                break;`, `            const calls = response.toolCalls ?? [];
            const parent = await persist({ role: ownRole,
                content: response.content == null ? null : thread.redact(response.content),
                tool_calls: calls.length ? toolCallJson(calls.map(call => ({ ...call, arguments: JSON.parse(redactJson(call.arguments)) }))) : null,
                reasoning_content: response.reasoning == null ? null : thread.redact(response.reasoning),
                reasoning_details: response.reasoningDetails?.length ? redactJson(response.reasoningDetails) : null }, draft);
            // One provider response is one assistant message, followed by its
            // complete ordered tool results. In particular, keep the reasoning
            // and provider tool-call extensions on the same assistant exchange.
            const assistant = { role: 'assistant', content: parent ? parent.content : response.content ?? null,
                ...(calls.length ? { toolCalls: structuredClone(calls) } : {}) };
            if (prompt.reasoning?.include !== false) {
                const reasoning = parent ? parent.reasoning_content : thread.redact(response.reasoning ?? '');
                const details = parent ? parseJson(parent.reasoning_details, null) :
                    response.reasoningDetails?.length ? JSON.parse(redactJson(response.reasoningDetails)) : null;
                if (reasoning != null && reasoning !== '') assistant.reasoning = reasoning;
                if (Array.isArray(details) && details.length) assistant.reasoningDetails = details;
            }
            messages.push(assistant);
            if (!calls.length)
                break;`);
  source = replace(source, `                messages.push({ role: 'assistant', content: null, toolCalls: [{ id: call.id, name: call.name, arguments: call.arguments }] });
`, "");
  source = replace(source, "this.runToolSpec(thread, target, call.arguments, execution, side)",
    "this.runToolSpec(thread, target, call.arguments, execution, side, parent ?? undefined)");
  source = replace(source, `                    // There is no before-store hook: this result is not written
                    // to the thread. The enclosing tool result has that hook.`,
    `                    if (lineage) result = await this.nestedToolHooks(thread, prompt.name,
                        'before_store_tool_result', hookCall, result, canContinue);`);
  source = replace(source, `const transform = name === 'after_tool_call_success' || name === 'after_tool_call_failure';`,
    `const transform = name === 'before_store_tool_result' || name === 'after_tool_call_success' || name === 'after_tool_call_failure';`);
  source = replace(source, `                if (hookCall && canContinue()) {
                    this.notify({ type: 'event', threadId: thread.threadId, event: 'tool_call_done',`,
    `                if (lineage && canContinue()) {
                    const files = await thread.materializeAttachments(result.attachments ?? []);
                    await persist({ role: 'tool', content: result.status === 'success' ? result.result ?? '' : result.error ?? 'Tool failed',
                        name: call.name, tool_call_id: call.id, tool_status: result.status,
                        attachments: files.length ? files : null, metadata: { side } });
                }
                if (hookCall && canContinue()) {
                    this.notify({ type: 'event', threadId: thread.threadId, event: 'tool_call_done',`);
  source = replace(source, `            await this.thread.persist({
                role: side === 'a' ? 'assistant' : 'user',
                content: response.content ?? null,`, `            const parentMessage = await this.thread.persist({
                role: side === 'a' ? 'assistant' : 'user',
                content: response.content ?? null,`);
  source = replace(source, "await this.executeToolCall(call, side, config, prompt.name);",
    "await this.executeToolCall(call, side, config, prompt.name, undefined, parentMessage);");
  source = replace(source, "async executeToolCall(call, side, config, promptName, namedSpec) {",
    "async executeToolCall(call, side, config, promptName, namedSpec, lineage) {");
  source = replace(source, "this.runtime.runToolSpec(this.thread, spec, call.arguments, this, side)",
    "this.runtime.runToolSpec(this.thread, spec, call.arguments, this, side, lineage)");
  source = replace(source, "            if (message.role === 'tool' || message.role === 'system')\n                continue;\n            const metadata = (message.metadata ??= {});",
    "            if ((message.depth ?? 0) > 0 || message.role === 'tool' || message.role === 'system')\n                continue;\n            const metadata = (message.metadata ??= {});");
  return source;
}
