/** Standard 0.2.0 §5.2: reject an on-demand create before making a child
 * when declared required scoped inputs are missing. Discovery only; no POST. */
export function scopedBootstrapPatch(part, source, replace) {
  if (part !== "runtime") return source;
  const create = `    async createChild(parent, owningSide, relationship, options) {
        const childAgent = this.registry.agents.get(relationship.agent);
        if (!childAgent)
            throw new Error(\`Undefined subagent '\${relationship.agent}'\`);
        const relationshipName = relationship.as ?? unqualify(relationship.agent);`;
  const env = "        const env = Object.create(null);";
  source = replace(source, create + "\n" + env,
    "    childEnvironment(parent, relationship, childAgent) {\n" + env);
  source = replace(source, `        const record = this.store.create({
            agentId: this.registry.qualify(relationship.agent),`, `        return { env, scoped: [...new Set([...scoped, ...scopedEnv])] };
    }
    missingChildScopedVariables(parent, relationship, childAgent) {
        const registry = this.registry.scopeForAgent(relationship.agent);
        const { env } = this.childEnvironment(parent, relationship, childAgent);
        const missing = new Set();
        const own = (map, key) => map && Object.hasOwn(map, key) ? map[key] : undefined;
        for (const side of [childAgent.sideA, childAgent.sideB]) {
            const prompt = side?.prompt ? registry.prompts.get(side.prompt) : undefined;
            for (const variable of prompt?.variables ?? []) {
                if (!variable.scoped || !variable.required) continue;
                const name = variable.name;
                if ((own(env, name) ?? own(childAgent.env, name) ?? own(prompt.env, name) ?? this.envLookup(name)) === undefined)
                    missing.add(name);
            }
        }
        return [...missing].sort();
    }
` + create + `
        const { env, scoped } = this.childEnvironment(parent, relationship, childAgent);
        const record = this.store.create({
            agentId: this.registry.qualify(relationship.agent),`);
  source = replace(source, "runtimeOnlyEnv: scopedEnv,", "runtimeOnlyEnv: scoped,");
  source = replace(source, "            let created;\n            try {\n                created = await this.runtime.createChild", `            const missing = this.runtime.missingChildScopedVariables(this.thread, relationship, childAgent);
            if (missing.length) {
                if (this.abort.signal.aborted) return { status: 'error', error: 'Child creation stopped' };
                const requestId = this.thread.store.requestScopedBootstrap(
                    this.thread.threadId, this.thread.data.agent_id, side, label, missing);
                if (!requestId)
                    return { status: 'error', error: 'Cannot open a scoped variable request' };
                return { status: 'error', error: 'subagent_env_required: required scoped variables are missing',
                    error_code: 'subagent_env_required', error_data: { requestId } };
            }
            let created;
            try {
                created = await this.runtime.createChild`);
  // The tool message is the existing durable client surface. Project only
  // a bound ID minted by this lifecycle call, never arbitrary hook error_data.
  source = replace(source, "        if (this.userAborted) return;\n        result = await this.applyToolHook('before_store_tool_result'", `        if (this.userAborted) return;
        const requestId = spec?.lifecycle === 'subagent_create' && result.error_code === 'subagent_env_required'
            ? result.error_data?.requestId : undefined;
        result = await this.applyToolHook('before_store_tool_result'`);
  source = replace(source, `            tool_status: result.status,
            metadata: { side },`, `            tool_status: result.status,
            metadata: { side, ...(result.status === 'error' && requestId &&
                this.thread.store.readScopedBootstrap(this.thread.threadId, requestId)
                ? { error_code: 'subagent_env_required', error_data: { requestId } } : {}) },`);
  return source;
}
