/** Tools §3 and Threads §2.3: fence inheritance at a scoped declaration. */
export function scopedDefinitionGraphPatch(part, source, replace) {
  if (part === "runtime") {
    source = replace(source, `    scopedNames(agent, registry) {
        const names = new Set();
        for (const side of [agent.sideA, agent.sideB]) {
            if (!side?.prompt)
                continue;
            const prompt = registry.prompts.get(side.prompt);
            for (const variable of prompt?.variables ?? [])
                if (variable.scoped)
                    names.add(variable.name);
        }
        return names;
    }`, `    scopedNames(agent, registry) {
        const names = new Set();
        const seen = new Set();
        const pending = [];
        const enqueue = (kind, ref, owner, scope) => pending.push({ kind, ref, owner, scope });
        enqueue('agent', agent.name, agent, registry);
        while (pending.length) {
            const { kind, ref, owner, scope } = pending.pop();
            const key = JSON.stringify([kind, scope.qualify(owner.name), scope.qualify(ref)]);
            if (seen.has(key)) continue;
            seen.add(key);
            if (kind === 'agent') {
                const definition = scope.agents.get(ref);
                if (!definition) continue;
                const origin = scope.scopeForAgent(ref);
                for (const side of [definition.sideA, definition.sideB]) {
                    if (side?.prompt) enqueue('prompt', side.prompt, definition, origin);
                }
                // A subagent relationship starts a different thread. Its
                // declarations are checked at that boundary, not here.
                continue;
            }
            if (kind === 'callable') {
                // Named dispatch uses function, then prompt, then agent
                // precedence. The view itself enforces package visibility.
                if (scope.tools.has(ref)) enqueue('tool', ref, owner, scope);
                else if (scope.prompts.has(ref)) enqueue('prompt', ref, owner, scope);
                else {
                    const target = scope.agents.get(ref);
                    if (hasCompatibleHandoff(owner, target)) {
                        const origin = scope.scopeForAgent(ref);
                        enqueue('agent', target.name, target, origin);
                    }
                }
                continue;
            }
            const definition = (kind === 'tool' ? scope.tools : scope.prompts).get(ref);
            if (!definition) continue;
            for (const variable of definition.variables ?? []) {
                if (variable.scoped) names.add(variable.name);
            }
            const references = kind === 'tool' ? definition.uses ?? [] :
                (definition.tools ?? []).map(entry => typeof entry === 'string' ? entry : entry.name);
            for (const target of references) enqueue('callable', target, owner, scope);
            // Includes expand only prompt text, not the included tool graph.
        }
        return names;
    }`);
    // Scoped declarations fence inbound inheritance, not propagation of a
    // value explicitly provided to that declaring thread. Explicit
    // relationship grants remain runtime-only and retain their copy fence.
    source = replace(source, "return { env, scoped: [...new Set([...scoped, ...scopedEnv])] };",
      "return { env, scoped: scopedEnv };");
  }
  if (part === "thread") {
    source = replace(source, `            this.store.save(record);
            this.runtime.threadFor(record).propagateEnv(name, value, seen);`,
      `            this.store.save(record);
            const liveChild = this.runtime.threadFor(record);
            // threadFor may return an already materialized (even active)
            // thread instead of the just-loaded record. Update this exact
            // key there as well, without replacing concurrent thread state.
            liveChild.data.env[name] = value;
            liveChild.data.envTypes[name] = record.envTypes[name];
            liveChild.propagateEnv(name, value, seen);`);
    source = replace(source, `    isScopedFor(agentId, name) {
        const agent = this.runtime.registryFor(agentId).agents.get(agentId);
        if (!agent)
            return false;
        for (const side of [agent.sideA, agent.sideB]) {
            if (!side?.prompt)
                continue;
            const prompt = this.runtime.registryFor(agentId).prompts.get(side.prompt);
            if (prompt?.variables?.some((variable) => variable.name === name && variable.scoped))
                return true;
        }
        return false;
    }`, `    isScopedFor(agentId, name) {
        const registry = this.runtime.registryFor(agentId);
        const agent = registry.agents.get(agentId);
        return agent ? this.runtime.scopedNames(agent, registry).has(name) : false;
    }`);
  }
  return source;
}
