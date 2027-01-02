/** Use a prompt's own context pipeline for each nested provider request. */
export function subpromptContextPatch(part, source, replace) {
  if (part !== "runtime") return source;
  source = replace(source, "return this.runSubPrompt(thread, spec, args);",
    "return this.runSubPrompt(thread, spec, args, execution, side);");
  source = replace(source, "async runToolSpec(thread, spec, args, execution) {",
    "async runToolSpec(thread, spec, args, execution, side = execution?.currentSide ?? thread.activeSide ?? 'a') {");
  source = replace(source, "this.runtime.runToolSpec(this.thread, spec, call.arguments, this)",
    "this.runtime.runToolSpec(this.thread, spec, call.arguments, this, side)");
  source = replace(source, "async runSubPrompt(thread, spec, args) {",
    "async runSubPrompt(thread, spec, args, execution, side) {");
  source = replace(source, "this.runToolSpec(thread, target, call.arguments, this.executions.get(thread.threadId) ?? null)",
    "this.runToolSpec(thread, target, call.arguments, execution, side)");
  source = replace(source, `        const messages = [
            { role: 'system', content: await this.renderPrompt(thread, prompt, new Set()) },
            { role: 'user', content: initial },
        ];`, `        // A named invocation outside a turn can project context without
        // starting a flow or exposing synthetic execution state to hooks.
        const context = execution ?? new Execution(this, thread, side);
        const messages = [{ role: 'user', content: initial }];
        const omitted = new Set();`);
  source = replace(source, `                model: model.model,
                messages,
                tools: tools.map((tool) => this.providerTool(tool)),`,
    `                model: model.model,
                messages: await context.contextMessages(prompt, side, model, omitted, null, messages),
                tools: tools.map((tool) => this.providerTool(tool)),`);
  source = replace(source, "signal: this.executions.get(thread.threadId)?.abort.signal,",
    "signal: execution?.abort.signal ?? this.endpointSignal(thread.threadId),");

  source = replace(source, "hookEntries(thread, hookName) {",
    "hookEntries(thread, hookName, promptName = thread.activePrompt) {");
  source = replace(source, "return resolveHooks(this.registry, thread.agent, thread.activePrompt, hookName,",
    "return resolveHooks(this.registry, thread.agent, promptName, hookName,");
  source = replace(source, "async buildRequest(prompt, side, omittedHistory, turnTools) {",
    "async contextMessages(prompt, side, model, omittedHistory, turnTools, nestedMessages) {");
  for (const hook of ["after_system_message", "filter_messages", "prefilter_llm_history"]) {
    source = replace(source, `this.runtime.hookEntries(thread, '${hook}')`,
      `this.runtime.hookEntries(thread, '${hook}', prompt.name)`);
  }
  source = replace(source, `        let snapshot = structuredClone(this.eligibleHistory(prompt, omittedHistory));
        if (turnTools.pastIds === null) {`,
    `        let snapshot = nestedMessages && !prompt.includeChat ? [] :
            structuredClone(this.eligibleHistory(prompt, omittedHistory));
        if (turnTools && turnTools.pastIds === null) {`);
  source = replace(source, `        const model = this.runtime.registry.models.get(prompt.model);
        let messages = [
            this.systemMessage(system),
            ...(await this.toProviderMessages(prompt, side, snapshot, model, turnTools.pastIds)),
        ];`, `        // Every persisted exchange belongs to an earlier (caller) context
        // for nested prompts. Their current tool pairs are in nestedMessages.
        const pastIds = turnTools?.pastIds ?? new Set(snapshot.map(message => message.id));
        let messages = [
            this.systemMessage(system),
            ...(await this.toProviderMessages(prompt, side, snapshot, model, pastIds)),
            ...(nestedMessages ? structuredClone(nestedMessages) : []),
        ];`);
  source = replace(source, `        const tools = this.toolSpecs.map((spec) => this.runtime.providerTool(spec));
        return {`,
    `        return messages;
    }
    async buildRequest(prompt, side, omittedHistory, turnTools) {
        const thread = this.thread;
        const model = this.runtime.registry.models.get(prompt.model);
        const messages = await this.contextMessages(prompt, side, model, omittedHistory, turnTools);
        const tools = this.toolSpecs.map((spec) => this.runtime.providerTool(spec));
        return {`);
  return source;
}
