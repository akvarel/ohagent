/** Bind runtime-owned work to an effect's live scope, including termination. */
export function effectTerminationPatch(part, source, replace) {
  if (part === "thread") {
    // These are public ThreadState mutation/work entry points. Inspection
    // remains possible, including from unrelated authorized client routes.
    // The guard follows the originating asynchronous effect, even when it
    // obtains a different ThreadState through a parent/child reference.
    for (const signature of [
      "async injectMessage(input)", "async queueMessage(input, options = {})",
      "async updateMessage(messageId, updates)", "async deleteMessage(messageId)",
      "async setEnv(propertyName, value, options = {})", "async notifyParent(content)",
      "async setStatus(status)", "async stopSession(options = {})",
      "queueTool(toolName, args)", "async invokeTool(toolName, args)",
      "async scheduleEffect(name, args, delay = 0)", "async removeScheduledEffect(id)",
      "emit(event, data)", "async setValue(key, value)",
      "async moveFile(sourcePath, destinationPath)", "async renameFile(path, newName)",
      "async writeFile(path, data, mimeType, options)", "async unlinkFile(path)",
      "async mkdirFile(path)", "async rmdirFile(path)", "runCode(source, options)",
    ]) {
      source = replace(source, `    ${signature} {\n`,
        `    ${signature} {\n        this.runtime.assertEffectScope();\n`);
    }
    // A hook can yield to termination between entry and its final write.
    source = replace(source, "        const next = {\n            ...this.messages[index],",
      "        this.runtime.assertEffectScope();\n        const next = {\n            ...this.messages[index],");
    source = replace(source, "        // A message hook can yield to a client deletion. Check again at commit.",
      "        this.runtime.assertEffectScope();\n        // A message hook can yield to a client deletion. Check again at commit.");
    source = replace(source, "        const entry = parent.data.children.find((child) => child.reference === this.data.id);\n        if (!entry)",
      "        this.runtime.assertEffectScope();\n        const entry = parent.data.children.find((child) => child.reference === this.data.id);\n        if (!entry)");
    source = replace(source, "        this.runtime.requestSessionStop(this, options);",
      "        this.runtime.assertEffectScope();\n        this.runtime.requestSessionStop(this, options);");

    // Explicit termination, unlike a session Stop, closes new work. Keep
    // historical reads/updates independent of this work-admission fence.
    for (const signature of ["async injectMessage(input)", "queueTool(toolName, args)",
      "async invokeTool(toolName, args)", "async scheduleEffect(name, args, delay = 0)"]) {
      source = replace(source, `    ${signature} {\n        this.runtime.assertEffectScope();\n`,
        `    ${signature} {\n        this.runtime.assertEffectScope();\n        if (this.data.terminated !== null) throw Error("Thread is terminated");\n`);
    }
    // Independent decisions do not own a conversation execution, but their
    // provider receives the effect's cancellation in addition to the
    // explicit caller signal. Preserve the latter when no effect is active.
    source = replace(source, `    async decide(options) {
        const provider = await this.runtime.decisionProvider(this, options.provider);
        return provider.decide({
            model: options.model,
            context: options.context,
            questions: options.questions,
            signal: options.signal,
        });
    }`, `    async decide(options) {
        this.runtime.assertEffectScope();
        const provider = await this.runtime.decisionProvider(this, options.provider);
        this.runtime.assertEffectScope();
        const owner = this.runtime.effectSignal() ?? this.runtime.endpointSignal(this.threadId);
        const signal = owner && options.signal ? AbortSignal.any([owner, options.signal]) : owner ?? options.signal;
        if (owner && signal?.aborted) throw signal.reason;
        const result = await provider.decide({
            model: options.model,
            context: options.context,
            questions: options.questions,
            signal,
        });
        this.runtime.assertEffectScope();
        return result;
    }`);
    // Both effects and endpoints run without a conversation execution.
    // Bind their own cancellation to the sandbox and its listener cleanup.
    source = replace(source, "        const signal = this.execution?.abortSignal;",
      "        const signal = this.runtime.effectSignal() ?? this.runtime.endpointSignal(this.threadId) ?? this.execution?.abortSignal;");
  }
  if (part === "runtime") {
    // A directly invoked function may await variable resolution before
    // actually entering its body. Recheck the originating effect scope.
    source = replace(source, "                const missing = await this.missingRequiredVariables(thread, tool);",
      "                const missing = await this.missingRequiredVariables(thread, tool);\n                this.assertEffectScope();");
  }
  return source;
}
