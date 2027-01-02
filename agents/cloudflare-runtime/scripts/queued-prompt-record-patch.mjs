/** Queued prompt traces attach to the committed claim, not a synthetic parent.
 * Separate the producing prompt namespace from the owning agent composition. */
export function queuedPromptRecordPatch(part, source, replace) {
  if (part === "hooks") {
    source = replace(source, "children.push({ relationship: { agent: ref }, agent: child });",
      "children.push({ relationship: { agent: ref }, agent: child, registry });");
    source = replace(source, "export function resolveHooks(registry, agent, activePrompt, hookName, flag = (name) => process.env[name]) {",
      "export function resolveHooks(registry, agent, activePrompt, hookName, flag = (name) => process.env[name], promptRegistry = registry) {");
    source = replace(source, "children.push({ relationship, agent: child });", "children.push({ relationship, agent: child, registry });");
    source = replace(source, "appendHandoffs(registry, agent, activePrompt, children, handoffs);",
      "appendHandoffs(promptRegistry, agent, activePrompt, children, handoffs);");
    source = replace(source, "for (const { relationship, agent: child } of children)",
      "for (const { relationship, agent: child, registry: childSource } of children)");
    source = replace(source, "const hook = registry.scopeForAgent(relationship.agent).hooks.get(requirement.hook);",
      "const hook = childSource.scopeForAgent(relationship.agent).hooks.get(requirement.hook);");
    source = replace(source, `    const prompt = activePrompt ? registry.prompts.get(activePrompt) : null;
    const baseIds = prompt?.hooks?.length ? prompt.hooks : (agent.hooks ?? []);`,
      `    const prompt = activePrompt ? promptRegistry.prompts.get(activePrompt) : null;
    const promptBase = !!prompt?.hooks?.length;
    const baseIds = promptBase ? prompt.hooks : (agent.hooks ?? []);
    const baseRegistry = promptBase ? promptRegistry : registry;`);
    source = replace(source, "const hook = registry.hooks.get(id);", "const hook = baseRegistry.hooks.get(id);");
    source = replace(source, "source: prompt ? { kind: 'prompt', promptName: prompt.name } : { kind: 'agent', agentName: agent.name },",
      "source: promptBase ? { kind: 'prompt', promptName: prompt.name, ...(prompt.__package ? { package: prompt.__package } : {}) } : { kind: 'agent', agentName: agent.name },");
  }
  if (part === "thread") {
    source = replace(source, `        const producingPrompt = input.depth > 0 ? input.prompt : this.activePrompt;
        for (const hook of this.threadHooks('before_create_message', producingPrompt)) {`,
      `        const producingPrompt = input.depth > 0 ? input.prompt : this.activePrompt;
        const producingRegistry = input.depth > 0 ? this.runtime.registry : undefined;
        for (const { hook, context } of this.runtimeHooks('before_create_message', producingPrompt, producingRegistry)) {`);
    source = replace(source, "message = await hook.execute(this, message, this.hookContext(hook, producingPrompt));",
      "message = await hook.execute(this, message, context);");
    source = replace(source, "for (const hook of this.threadHooks('after_create_message', producingPrompt)) {",
      "for (const { hook, context } of this.runtimeHooks('after_create_message', producingPrompt, producingRegistry)) {");
    source = replace(source, "await hook.execute(this, message, this.hookContext(hook, producingPrompt));",
      "await hook.execute(this, message, context);");
    source = replace(source, `runtimeHooks(name, promptName = this.activePrompt) {
        return resolveHooks(this.runtime.registryFor(this.data.agent_id), this.agent, promptName, name, (flag) => this.data.env[flag] ?? this.agent.env?.[flag] ?? this.runtime.instanceEnv(flag));`,
      `runtimeHooks(name, promptName = this.activePrompt, producingRegistry) {
        return resolveHooks(this.runtime.registryFor(this.data.agent_id), this.agent, promptName, name, (flag) => this.data.env[flag] ?? this.agent.env?.[flag] ?? this.runtime.instanceEnv(flag), producingRegistry);`);
  }
  if (part === "runtime") {
    source = replace(source, "entry.side, null, this.thread.activePrompt, this.runtime.globalToolSpec(entry.name));",
      "entry.side, null, this.thread.activePrompt, this.runtime.globalToolSpec(entry.name), draft);");
    source = replace(source, `hookEntries(thread, hookName, promptName = thread.activePrompt) {
        return resolveHooks(this.registry, thread.agent, promptName, hookName, (flag) => thread.data.env[flag] ?? thread.agent.env?.[flag] ?? this.envLookup(flag));`,
      `hookEntries(thread, hookName, promptName = thread.activePrompt, producingRegistry) {
        return resolveHooks(this.registryFor(thread.data.agent_id), thread.agent, promptName, hookName, (flag) => thread.data.env[flag] ?? thread.agent.env?.[flag] ?? this.envLookup(flag), producingRegistry);`);
    source = replace(source, "this.hookEntries(thread, name, promptName)",
      "this.hookEntries(thread, name, promptName, this.registry)");
    for (const hook of ["after_system_message", "filter_messages", "prefilter_llm_history"]) {
      source = replace(source, `this.runtime.hookEntries(thread, '${hook}', prompt.name)`,
        `this.runtime.hookEntries(thread, '${hook}', prompt.name, this.runtime.registry)`);
    }
  }
  return source;
}
