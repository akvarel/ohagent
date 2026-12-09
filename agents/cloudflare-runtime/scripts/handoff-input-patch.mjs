/** Apply Standard Prompts §3.3 to direct, same-thread agent handoffs. */
export function handoffInputPatch(part, source, replace) {
  if (part !== "runtime") return source;
  source = replace(source, "    /** Hand off the same thread to an exposed agent; its human side waits next. */",
    "    /** Transfer the same thread and durably queue any configured initial input. */");
  source = replace(source, `        thread.data.agent_id = this.registry.qualify(spec.agentName);
        thread.data.arguments = validated.value;
        thread.save();`, `        const config = spec.config ?? {};
        const selected = field => field && Object.hasOwn(validated.value, field) ? validated.value[field] : undefined;
        let initial;
        try {
            const text = selected(config.initUserMessageProperty);
            const content = text === undefined ? '' : asText(text);
            const attachments = subPromptAttachments(selected(config.initAttachmentsProperty), thread.files, "Handoff attachment")
                .map(file => ({ id: file.path, type: 'file', path: file.path, name: file.name,
                    mimeType: file.mimeType, size: file.size, ...(file.width && { width: file.width }),
                    ...(file.height && { height: file.height }) }));
            if (content || attachments.length) {
                initial = { kind: 'message', id: newId(), role: humanSide === 'a' ? 'assistant' : 'user',
                    side: humanSide === 'a' ? 'b' : 'a', content, attachments, silent: false, createdAt: nowUs(),
                    metadata: { handoff_input: true } };
            }
        }
        catch (error) {
            return { status: 'error', error: errorMessage(error) };
        }
        const target = this.registry.qualify(spec.agentName);
        if (!this.store.commitHandoff(thread.data, target, validated.value, initial))
            return { status: 'error', error: 'Thread is no longer available for handoff' };
        // Do not change the live owner if the durable commit was rejected.
        thread.data.agent_id = target;
        thread.data.arguments = validated.value;
        const pause = initial && this.store.pauseFixtureHandoffAfterCommit?.(initial.content);
        if (pause) {
            this.emit(thread, 'fixture_after_handoff_commit', { messageId: initial.id });
            await pause;
        }`);
  source = replace(source, `    agentArgsSchema(agent, ref) {
        const side = agent.sideA;`, `    agentArgsSchema(agent, ref) {
        const side = agent.sideA?.human === true ? agent.sideB : agent.sideA;`);
  source = replace(source, `                    await this.executeToolCall(call, side, config, prompt.name);
                    if (this.sessionEnded)`, `                    await this.executeToolCall(call, side, config, prompt.name);
                    // Later calls in this batch were proposed for the old owner.
                    if (this.sessionEnded || this.handoffRequested)`);
  return source;
}
