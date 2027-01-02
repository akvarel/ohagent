/** Standard 0.2.0 §5.2: reject an on-demand create before making a child
 * when declared required scoped inputs are missing, then allow scoped launch. */
export function scopedBootstrapPatch(part, source, replace) {
  if (part !== "runtime") return source;
  source = 'import { importScopedFiles, matchScopedFiles, snapshotScopedFiles } from "../scoped-attachments.ts";\n' + source;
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
  // Both ordinary creation and synchronous deferred acceptance share the
  // child identity/registry constructor. Hook execution stays outside it.
  source = replace(source, create + '\n        const { env, scoped } = this.childEnvironment(parent, relationship, childAgent);',
    create.replace("async createChild(parent, owningSide, relationship, options)",
        "createChildRecord(parent, owningSide, relationship, options, values)") + `
        const { env, scoped } = this.childEnvironment(parent, relationship, childAgent);
        if (values) Object.assign(env, values);
        // Only a validated, explicitly mapped creation argument is a display
        // override. Neither thread env nor a later continuation can name it.
        const property = relationship.initAgentNameProperty;
        const mapped = property && Object.hasOwn(options.args, property) ? options.args[property] : undefined;
        const displayName = typeof mapped === 'string' ? mapped.trim() : '';`);
  source = replace(source, "            threadName: options.name,\n            blocking: !!relationship.blocking,",
    "            threadName: displayName || options.name,\n            mappedDisplayName: Boolean(displayName),\n            blocking: !!relationship.blocking,");
  source = replace(source, "            threadName: options.name,\n            initialArguments: options.args,",
    "            threadName: record.thread_name,\n            initialArguments: options.args,");
  source = replace(source, `        parent.data.children.push(entry);
        parent.save();
        this.notify({ type: 'subagent', threadId: parent.threadId, reference: entry.reference, relationship: entry.relationship, name: entry.name, status: entry.status });`, `        parent.data.children.push(entry);
        this.store.save(parent.data);
        return { record, entry, childAgent };
    }
    completeScopedChild(parentData, pending, launch, values) {
        const parentAgent = this.registry.agents.get(parentData.agent_id);
        if (!parentAgent || parentData.status.state === 'running' || this.isBusy(parentData.id)) return null;
        const config = pending.side === 'a' ? parentAgent.sideA : parentAgent.sideB;
        const relationship = (config.subagents ?? []).find(r => !r.hidden &&
            (r.as ?? unqualify(r.agent)) === pending.relationship &&
            relationshipEnabled(r, flag => parentData.env[flag] ?? this.instanceEnv(flag)));
        if (!relationship || relationship.blocking || relationship.immediate ||
            relationship.initAgentNameProperty !== launch.nameProperty ||
            this.registry.qualify(relationship.agent) !== launch.agent ||
            (relationship.maxInstances !== undefined && parentData.children.filter(c => c.relationship === pending.relationship).length >= relationship.maxInstances))
            return null;
        const childAgent = this.registry.agents.get(relationship.agent);
        if (!childAgent?.sideA?.prompt ||
            [childAgent.sideA, childAgent.sideB].some(side => side?.subagents?.some(r => r.immediate))) return null;
        // Don't skip hooks whose original execution cannot be checkpointed by
        // this bounded boot path. Recheck on completion, not just issuance.
        if (resolveHooks(this.registry, parentAgent, config.prompt ?? null, 'after_subagent_created',
            flag => parentData.env[flag] ?? parentAgent.env?.[flag] ?? this.instanceEnv(flag)).length)
            return null;
        const parent = { data: parentData, agent: parentAgent, userId: parentData.user_id, threadId: parentData.id };
        const missing = this.missingChildScopedVariables(parent, relationship, childAgent);
        if (JSON.stringify(missing) !== JSON.stringify(pending.missing)) return null;
        const source = this.store.files(parentData.id);
        const files = launch.files ?? [];
        // Never reinterpret the caller's payload, and never swap in whatever
        // now happens to occupy an authorized source path.
        if (files.length && (!relationship.initAttachmentsProperty || !matchScopedFiles(source, files))) return null;
        const { record } = this.createChildRecord(parent, pending.side, relationship, launch, values);
        const attachments = importScopedFiles(source, this.store.files(record.id), files);
        this.store.saveQueue(record.id, [{
            kind: 'message', id: newId(), role: 'user', side: 'a', content: launch.content,
            attachments, silent: false, createdAt: nowUs(),
            metadata: { subagent_id: record.id, forwarded_from: parentData.id },
        }]);
        return record.id;
    }
    async createChild(parent, owningSide, relationship, options) {
        const { record, entry, childAgent } = this.createChildRecord(parent, owningSide, relationship, options);
        this.notify({ type: 'subagent', threadId: parent.threadId, reference: entry.reference, relationship: entry.relationship, name: entry.name, status: entry.status });`);
  source = replace(source, "            let created;\n            try {\n                created = await this.runtime.createChild", `            const missing = this.runtime.missingChildScopedVariables(this.thread, relationship, childAgent);
            if (missing.length) {
                if (this.abort.signal.aborted) return { status: 'error', error: 'Child creation stopped' };
                const content = relationship.initUserMessageProperty
                    ? asText(validated.value[relationship.initUserMessageProperty])
                    : typeof args.message === 'string' ? args.message : '';
                let launch;
                if (modelCall && !relationship.blocking && !relationship.immediate) {
                    const pathField = relationship.initAttachmentsProperty;
                    try {
                        const files = snapshotScopedFiles(this.thread.files, pathField && Object.hasOwn(validated.value, pathField)
                            ? validated.value[pathField] : undefined);
                        if (content || files.length)
                            launch = { name: instanceName, nameProperty: relationship.initAgentNameProperty,
                                args: validated.value, content, files,
                                agent: this.runtime.registry.qualify(relationship.agent) };
                    } catch {
                        return { status: 'error', error: 'Invalid deferred child attachments' };
                    }
                }
                const requestId = this.thread.store.requestScopedBootstrap(
                    this.thread.threadId, this.thread.data.agent_id, side, label, missing, launch);
                if (!requestId)
                    return { status: 'error', error: 'Cannot open a scoped variable request' };
                return { status: 'error', error: 'subagent_env_required: required scoped variables are missing',
                    error_code: 'subagent_env_required', error_data: { requestId } };
            }
            let created;
            try {
                created = await this.runtime.createChild`);
  source = replace(source, 'Started ${instanceName} (', 'Started ${created.entry.threadName} (');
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

export function scopedBootstrapDeclarations(part, source, replace) {
  if (part !== "runtime") return source;
  return replace(source, "    threadFor(record: ThreadRecord): Thread;",
    `    threadFor(record: ThreadRecord): Thread;
    completeScopedChild(parent: ThreadRecord, pending: import("../store.js").ScopedBootstrapRequest,
        launch: import("../store.js").DeferredScopedLaunch, values: Record<string, string>): string | null;`);
}
