// Adapt provider streams at the response boundary, while preserving the engine's
// original tool dispatch, hooks, and persistence for the final message.
export function streamPatch(part, source, replace) {
  if (part === "thread") {
    source = replace(source, "async persist(input, acceptedId)", "async persist(input, acceptedId, presentation)");
    source = replace(source, "created_at: nowUs(),", "created_at: presentation?.createdAt ?? nowUs(),");
    source = replace(source, "status: 'completed',", "status: presentation?.status ?? 'completed',");
    source = replace(source, "        if (acceptedId) message.id = acceptedId;",
      "        if (acceptedId) message.id = acceptedId;\n        if (presentation) message.created_at = presentation.createdAt;");
  }
  if (part !== "runtime") return source;
  source = 'import { retainGenerated, collectProviderStream, modelDraftRecord, ProviderToolChoiceError, ProviderTerminalError, validateProviderTerminal, requiredToolOutcome } from "../provider-stream.ts";\n' + source;
  source = replace(source, "this.onEvent = options.onEvent;", "this.onEvent = options.onEvent;\n        this.streamAssistant = options.streamAssistant ?? false;");
  source = replace(source, "async callModel(thread, prompt, request)", "async callModel(thread, prompt, request, draft)");
  source = replace(source, "        let lastError;", `        let lastError;
        const required = request.toolChoice === 'required';
        if (required && !request.tools?.length) throw new ProviderToolChoiceError('required');
        let retryRequired = required;`);
  source = replace(source, `                    return await provider.generate({
                        ...request,
                        model: model.model,
                        providerOptions: {
                            ...(model.providerOptions ?? {}),
                            ...(prompt.providerOptions ?? {}),
                            ...(request.providerOptions ?? {}),
                        },
                    });`, `                    const effective = {
                        ...request,
                        model: model.model,
                        providerOptions: {
                            ...(model.providerOptions ?? {}),
                            ...(prompt.providerOptions ?? {}),
                            ...(request.providerOptions ?? {}),
                        },
                    };
                    const publish = required ? undefined : (kind, chunk, first) => {
                        if (first) {
                            const record = modelDraftRecord(draft);
                            try {
                                thread.store.beginModelDraft(thread.threadId, record);
                            } catch (error) {
                                draft.persistenceFailed = true;
                                throw error;
                            }
                            draft.published = true;
                            this.notify({ type: 'message', threadId: thread.threadId, message: record });
                        }
                        this.notify({ type: 'model_chunk', threadId: thread.threadId,
                            messageId: draft.id, depth: draft.depth ?? 0, kind, chunk });
                    };
                    const nativeMayRun = required && effective.tools.some(tool => tool.executionMode === 'provider');
                    let response;
                    for (;;) {
                        effective.signal?.throwIfAborted();
                        let consuming = false;
                        try {
                            if (draft) {
                                const stream = await provider.stream(effective);
                                consuming = true;
                                response = await collectProviderStream(stream, draft, publish, effective.signal, effective.toolChoice);
                            }
                            else response = retainGenerated(await provider.generate(effective));
                        }
                        catch (error) {
                            if (required && !effective.signal?.aborted && (consuming || nativeMayRun))
                                throw new ProviderToolChoiceError('required');
                            throw error;
                        }
                        effective.signal?.throwIfAborted();
                        validateProviderTerminal(response);
                        if (!required) break;
                        const outcome = requiredToolOutcome(effective, response);
                        if (outcome === 'accept') break;
                        if (outcome !== 'retry' || !retryRequired) throw new ProviderToolChoiceError('required');
                        // Only one completed no-tool response can be retried.
                        // Nothing from a required-mode stream has been published.
                        retryRequired = false;
                    }
                    if (effective.toolChoice === 'none' && (response.toolCalls?.length ||
                        response.providerTools?.length || response.finishReason === 'tool_calls')) {
                        // Reject a nonconforming response before history or
                        // runtime dispatch. An upstream tool action may already
                        // have occurred; do not retry through a fallback.
                        throw new ProviderToolChoiceError('none');
                    }
                    return response;`);
  source = replace(source, "                    lastError = error;",
    "                    if (error instanceof ProviderToolChoiceError || error instanceof ProviderTerminalError || draft?.toolActivity || draft?.published || draft?.persistenceFailed || request.signal?.aborted) throw error;\n                    lastError = error;");
  source = replace(source, `            let response;
            try {
                response = await this.runtime.callModel(this.thread, prompt, request);`, `            let response;
            const draft = side === 'a' && this.runtime.streamAssistant
                ? { id: newId(), createdAt: nowUs(), prompt: prompt.name, published: false, content: '', reasoning: '' }
                : undefined;
            try {
                response = await this.runtime.callModel(this.thread, prompt, request, draft);`);
  source = replace(source, '                this.endReason = \'step_error\';',
    `                if (draft?.published) {
                    await this.thread.persist({ role: 'assistant', content: draft.content || null,
                        reasoning_content: draft.reasoning || null, prompt: prompt.name },
                        draft.id, { createdAt: draft.createdAt, status: 'failed' });
                }
                this.endReason = 'step_error';`);
  source = replace(source, `                prompt: prompt.name,
            });
            if (calls.length)`, `                prompt: prompt.name,
            }, draft?.id, draft && { createdAt: draft.createdAt });
            if (calls.length)`);
  return source;
}

export function streamDeclarations(part, source, replace) {
  if (part === "runtime") return replace(source, "export interface RuntimeOptions {",
    "export interface RuntimeOptions {\n    streamAssistant?: boolean;");
  if (part === "contract") return replace(source, "export type RuntimeEvent = {",
    "export type RuntimeEvent = { type: 'model_chunk'; threadId: string; messageId: string; depth: number; kind: 'content' | 'reasoning'; chunk: string } | {");
  return source;
}
