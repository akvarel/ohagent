/** Apply Standard Hooks §5 to in-memory nested runtime function calls. */
export function nestedToolHooksPatch(part, source, replace) {
  if (part !== "runtime") return source;
  source = replace(source, `    /**
     * Prompt tools run a nested model loop.`, `    async nestedToolHooks(thread, promptName, name, call, value, canContinue) {
        const transform = name === 'after_tool_call_success' || name === 'after_tool_call_failure';
        for (const { hook, context } of this.hookEntries(thread, name, promptName)) {
            if (!canContinue()) break;
            try {
                // A completion observer cannot change the text or status
                // carried to the nested provider.
                const input = name === 'tool_call_done' ? { ...value } : value;
                const callView = { ...call, function: { ...call.function } };
                const next = await hook.execute(thread, callView, input, context);
                if (transform && next) value = next;
            }
            catch (error) {
                this.log('warn', thread.redact(name + " '" + hook.id + "' failed: " + errorMessage(error)), thread.threadId);
            }
        }
        return value;
    }
    /**
     * Prompt tools run a nested model loop.`);
  source = replace(source, `        const transferred = () => thread.data.agent_id !== sourceOwner || execution?.handoffRequested === true;`,
    `        const transferred = () => thread.data.agent_id !== sourceOwner || execution?.handoffRequested === true;
        const canContinue = () => !transferred() && execution?.abort.signal.aborted !== true;`);
  source = replace(source, `            if (transferred()) break;
            const requestMessages = await context.contextMessages(prompt, side, model, omitted, null, messages);
            if (transferred()) break;`, `            if (!canContinue()) break;
            const requestMessages = await context.contextMessages(prompt, side, model, omitted, null, messages);
            if (!canContinue()) break;`);
  source = replace(source, `            if (transferred()) break;
            if (response.reasoning) {`, `            if (!canContinue()) break;
            if (response.reasoning) {`);
  source = replace(source, "if (transferred()) break nested;", "if (!canContinue()) break nested;");
  source = replace(source, `                const target = tools.find((tool) => tool.name === call.name);
                let result;`, `                const target = tools.find((tool) => tool.name === call.name);
                const runtimeFunction = target?.kind === 'function' && target.definition.executionMode !== 'provider';
                const hookCall = runtimeFunction ? { id: call.id, type: 'function',
                    function: { name: call.name, arguments: JSON.stringify(call.arguments) } } : null;
                if (hookCall) {
                    const argument = target.definition.progressArgument;
                    const progress = argument ? thread.redact(asText(call.arguments?.[argument])) : undefined;
                    this.notify({ type: 'event', threadId: thread.threadId, event: 'tool_call_started',
                        data: { id: call.id, name: call.name, ...(progress !== undefined ? { progress } : {}) } });
                    await this.nestedToolHooks(thread, prompt.name, 'tool_call_started', hookCall, progress, canContinue);
                    if (!canContinue()) break nested;
                }
                let result;`);
  source = replace(source, `                toolLog.push(\`\${call.name}`, `                if (hookCall && canContinue()) {
                    // There is no before-store hook: this result is not written
                    // to the thread. The enclosing tool result has that hook.
                    const name = result.status === 'success' ? 'after_tool_call_success' : 'after_tool_call_failure';
                    result = await this.nestedToolHooks(thread, prompt.name, name, hookCall, result, canContinue);
                }
                result = {
                    ...result,
                    ...(result.result !== undefined ? { result: thread.redact(result.result) } : {}),
                    ...(result.error !== undefined ? { error: thread.redact(result.error) } : {}),
                };
                if (hookCall && canContinue()) {
                    this.notify({ type: 'event', threadId: thread.threadId, event: 'tool_call_done',
                        data: { id: call.id, name: call.name, status: result.status } });
                    await this.nestedToolHooks(thread, prompt.name, 'tool_call_done', hookCall, result, canContinue);
                }
                toolLog.push(\`\${call.name}`);
  return source;
}
