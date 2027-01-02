/** Exact edits to the pinned MIT engine; keep local tool/relationship display names. */
export function namespacePatch(part, source, replace) {
  if (["runtime", "thread", "hooks", "loader"].includes(part)) {
    // All current arguments here are simple identifiers or property paths.
    // Keep qualifiers on registry keys instead of stripping them into aliases.
    source = source.replace(/\.(get|has)\(unqualify\(([\w.]+)\)\)/g, ".$1($2)");
  }
  if (part === "loader" || part === "hooks") {
    source = replace(source, "registry.hooks.get(requirement.hook)",
      "registry.scopeForAgent(relationship.agent).hooks.get(requirement.hook)");
  }
  if (part === "loader") {
    source = replace(source, "const target = unqualify(relationship.agent);", "const target = relationship.agent;");
    source = replace(source, "const target = unqualify(ref);", "const target = ref;");
  }
  if (part === "thread") {
    source = source.replaceAll("this.runtime.registry.agents.get(this.data.agent_id)",
      "this.runtime.registryFor(this.data.agent_id).agents.get(this.data.agent_id)");
    source = replace(source, "this.runtime.registry.agents.get(agentId)",
      "this.runtime.registryFor(agentId).agents.get(agentId)");
    source = replace(source, "this.runtime.registry.prompts.get(side.prompt)",
      "this.runtime.registryFor(agentId).prompts.get(side.prompt)");
    source = replace(source, "resolveHooks(this.runtime.registry, this.agent,",
      "resolveHooks(this.runtime.registryFor(this.data.agent_id), this.agent,");
    source = replace(source, "async scheduleEffect(name, args, delay = 0) {",
      `async scheduleEffect(name, args, delay = 0) {
        if (!this.runtime.registry.effects.has(name)) throw new Error("Effect is not visible from this package");`);
    source = replace(source, "name: unqualify(name),", "name: this.runtime.registry.qualify(name),");
    source = replace(source, "effect.name === unqualify(name)",
      "effect.name === this.runtime.registry.qualify(name) || effect.name === name");
  }
  if (part === "runtime") {
    source = replace(source, "const LIFECYCLE_TOOLS =", `function packedToolAlias(registry, ref) {
    const local = unqualify(ref);
    if (registry.qualify(ref) === registry.qualify(local)) return local;
    let hash = 14695981039346656037n;
    for (const char of ref) hash = BigInt.asUintN(64, (hash ^ BigInt(char.charCodeAt(0))) * 1099511628211n);
    return "packed_" + local.slice(0, 40) + "_" + hash.toString(16).padStart(16, "0");
}
const LIFECYCLE_TOOLS =`);
    source = replace(source, "name: unqualify(name),\n                    description: options.description",
      "name: packedToolAlias(this.runtime.registry, name),\n                    description: options.description");
    // Prevent any colliding aliases (including deliberately named local tools)
    // from reaching the provider with ambiguous semantics.
    source = replace(source, "this.toolSpecs = this.buildToolSpecs(prompt, config, side);", `this.toolSpecs = this.buildToolSpecs(prompt, config, side);
    const names = this.toolSpecs.map(spec => spec.name);
    if (new Set(names).size !== names.length) throw new Error("Ambiguous model tool aliases");`);

    source = replace(source, "const key = unqualify(name);\n        const tool = this.registry.tools.get(key);",
      "const key = unqualify(name);\n        const tool = this.registry.tools.get(name);");
    source = replace(source, "const prompt = this.registry.prompts.get(key);", "const prompt = this.registry.prompts.get(name);");
    source = replace(source, "const agent = this.registry.agents.get(key);", "const agent = this.registry.agents.get(name);");
    source = replace(source, "kind: 'prompt', promptName: key", "kind: 'prompt', promptName: name");
    source = replace(source, "kind: 'agent', agentName: key", "kind: 'agent', agentName: name");
    source = replace(source, "thread.data.agent_id = agent.name;", "thread.data.agent_id = this.registry.qualify(spec.agentName);");
    source = replace(source, "const scoped = this.scopedNames(childAgent);",
      "const scoped = this.scopedNames(childAgent, this.registry.scopeForAgent(relationship.agent));");
    source = replace(source, "agentId: childAgent.name,", "agentId: this.registry.qualify(relationship.agent),");
    source = replace(source, "scopedNames(agent) {", "scopedNames(agent, registry) {");
    source = replace(source, "const prompt = this.registry.prompts.get(side.prompt);",
      "const prompt = registry.prompts.get(side.prompt);");
    source = replace(source, "agentArgsSchema(agent) {", "agentArgsSchema(agent, ref) {");
    source = replace(source, "return this.registry.prompts.get(side.prompt)?.requiredSchema;",
      "return this.registry.scopeForAgent(ref ?? agent.name).prompts.get(side.prompt)?.requiredSchema;");
    source = replace(source, "parameters: jsonSchemaOf(this.agentArgsSchema(agent))",
      "parameters: jsonSchemaOf(this.agentArgsSchema(agent, name))");
    source = replace(source, "validateArgs(this.agentArgsSchema(agent), args)",
      "validateArgs(this.agentArgsSchema(agent, spec.agentName), args)");
    source = replace(source, "this.runtime.agentArgsSchema(agent)", "this.runtime.agentArgsSchema(agent, name)");
    source = replace(source, "agentName: agent.name,", "agentName: name,");
    source = replace(source, "this.runtime.registry.prompts.get(childAgent.sideA.prompt)?.requiredSchema",
      "this.runtime.registry.scopeForAgent(relationship.agent).prompts.get(childAgent.sideA.prompt)?.requiredSchema");
    source = replace(source, "unqualify(target) === unqualify(name)",
      "this.registry.qualify(target) === this.registry.qualify(name)");
  }
  return source;
}
