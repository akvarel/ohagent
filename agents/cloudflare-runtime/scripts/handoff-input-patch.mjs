/** Apply Prompts §3.3 and fence source prompt loops after a same-thread handoff. */
export function handoffInputPatch(part, source, replace) {
  if (part !== "runtime") return source;
  source = replace(source, "async handoff(thread, spec, args)", "async handoff(thread, spec, args, lineage)");
  source = replace(source, "return this.handoff(thread, spec, args);", "return this.handoff(thread, spec, args, lineage);");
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
        const result = 'Handed off to ' + agent.name + '.';
        if (!this.store.commitHandoff(thread.data, target, validated.value, initial,
            lineage ? { draftId: lineage.id, content: result } : undefined))
            return { status: 'error', error: 'Thread is no longer available for handoff' };
        // Do not change the live owner if the durable commit was rejected.
        thread.data.agent_id = target;
        thread.data.arguments = validated.value;
        const pause = this.store.pauseFixtureHandoffAfterCommit?.(initial?.content ?? '');
        if (pause) {
            this.emit(thread, 'fixture_after_handoff_commit', { messageId: initial?.id ?? null });
            await pause;
        }`);
  source = replace(source, `    agentArgsSchema(agent, ref) {
        const side = agent.sideA;`, `    agentArgsSchema(agent, ref) {
        const side = agent.sideA?.human === true ? agent.sideB : agent.sideA;`);
  source = replace(source, `                    await this.executeToolCall(call, side, config, prompt.name);
                    if (this.sessionEnded)`, `                    await this.executeToolCall(call, side, config, prompt.name);
                    // Later calls in this batch were proposed for the old owner.
                    if (this.sessionEnded || this.handoffRequested)`);
  source = replace(source, `    async runSubPrompt(thread, spec, args, execution, side) {
        const prompt = this.registry.prompts.get(spec.promptName);`, `    async runSubPrompt(thread, spec, args, execution, side) {
        const sourceOwner = thread.data.agent_id;
        const transferred = () => thread.data.agent_id !== sourceOwner || execution?.handoffRequested === true;
        const prompt = this.registry.prompts.get(spec.promptName);`);
  source = replace(source, `        for (let step = 0; step < this.maxSteps; step++) {
            const response = await this.callModel(thread, prompt, {
                model: model.model,
                messages: await context.contextMessages(prompt, side, model, omitted, null, messages),`,
    `        nested: for (let step = 0; step < this.maxSteps; step++) {
            if (transferred()) break;
            const requestMessages = await context.contextMessages(prompt, side, model, omitted, null, messages);
            if (transferred()) break;
            const response = await this.callModel(thread, prompt, {
                model: model.model,
                messages: requestMessages,`);
  source = replace(source, `            });
            if (response.reasoning) {
                messages.push`, `            });
            if (transferred()) break;
            if (response.reasoning) {
                messages.push`);
  source = replace(source, `            for (const call of calls) {
                const target = tools.find((tool) => tool.name === call.name);`, `            for (const call of calls) {
                // A deeper prompt can transfer this same thread. Keep its
                // result, but never run another call selected by the old owner.
                if (transferred()) break nested;
                const target = tools.find((tool) => tool.name === call.name);`);
  return source;
}
