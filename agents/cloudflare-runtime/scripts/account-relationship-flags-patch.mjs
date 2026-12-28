/** Subagents §1/§5, Hooks §1.3, Threads §2.3. */
export function accountRelationshipFlagsPatch(part, source, replace) {
  if (part === "thread") {
    // All supported environment authorities are synchronous inside the host.
    // Keep the public async resolver while using the *same* precedence for
    // synchronous relationship/hook selection.
    source = replace(source, "    async resolveEnv(name) {",
      "    async resolveEnv(name) { return this.resolveEnvValue(name); }\n    resolveEnvValue(name) {");
    source = replace(source, "        if (this.activeEnvDefaults[name] !== undefined)",
      "        if (this.activePrompt && this.activeEnvDefaults[name] !== undefined)");
    source = replace(source,
      "(flag) => this.data.env[flag] ?? this.agent.env?.[flag] ?? this.runtime.instanceEnv(flag)",
      "(flag) => this.resolveEnvValue(flag)");
  }
  if (part !== "runtime") return source;
  source = replace(source, "(flag) => thread.data.env[flag] ?? this.envLookup(flag)",
    "(flag) => thread.resolveEnvValue(flag)");
  source = replace(source, "(flag) => thread.data.env[flag] ?? thread.agent.env?.[flag] ?? this.envLookup(flag)",
    "(flag) => thread.resolveEnvValue(flag)");
  const old = "(flag) => this.thread.data.env[flag] ?? this.runtime.instanceEnv(flag)";
  for (const prefix of ["(config.subagents ?? []).filter((relationship) => !relationship.hidden && relationshipEnabled(relationship, ",
    "(config?.subagents ?? []).filter((relationship) => relationshipEnabled(relationship, "]) {
    source = replace(source, prefix + old, prefix + "(flag) => this.thread.resolveEnvValue(flag)");
  }
  source = replace(source, "        const relationship = (config.subagents ?? []).find(r => !r.hidden &&",
    `        // Deferred acceptance is at rest. Evaluate persisted owner/values
        // and the original owning side's prompt, not a stale live Thread.
        const promptDefaults = config.prompt ? this.registry.prompts.get(config.prompt)?.env : undefined;
        const own = (map, flag) => map && Object.hasOwn(map, flag) ? map[flag] : undefined;
        const resolveFlag = flag => own(parentData.env, flag) ?? own(parentAgent.env, flag) ??
            own(promptDefaults, flag) ?? this.userEnv(parentData.user_id, flag) ?? this.instanceEnv(flag);
        const relationship = (config.subagents ?? []).find(r => !r.hidden &&`);
  source = replace(source, "flag => parentData.env[flag] ?? this.instanceEnv(flag)", "resolveFlag");
  source = replace(source, "flag => parentData.env[flag] ?? parentAgent.env?.[flag] ?? this.instanceEnv(flag)", "resolveFlag");
  // Relationship eligibility can change during a tool or context hook.
  // Build model-facing tools at the request boundary, after hooks and queued
  // work, and use that exact snapshot to dispatch the resulting calls.
  source = replace(source, `        this.toolSpecs = this.buildToolSpecs(prompt, config, side);
    const names = this.toolSpecs.map(spec => spec.name);
    if (new Set(names).size !== names.length) throw new Error("Ambiguous model tool aliases");
`, "");
  source = replace(source, "        const tools = this.toolSpecs.map((spec) => this.runtime.providerTool(spec));",
    `        const config = side === 'a' ? thread.agent.sideA : thread.agent.sideB;
        this.toolSpecs = this.buildToolSpecs(prompt, config, side);
        const names = this.toolSpecs.map(spec => spec.name);
        if (new Set(names).size !== names.length) throw new Error("Ambiguous model tool aliases");
        const tools = this.toolSpecs.map((spec) => this.runtime.providerTool(spec));`);
  // Neither a handler nor a parked/settled thread has an active prompt.
  source = replace(source, "    async handlerTurn(side, config) {", `    async handlerTurn(side, config) {
        this.thread.activePrompt = null;
        this.thread.activeEnvDefaults = {};`);
  source = replace(source, "        this.thread.activePrompt = null;\n        this.thread.activeSide = null;",
    "        this.thread.activePrompt = null;\n        this.thread.activeEnvDefaults = {};\n        this.thread.activeSide = null;");
  return source;
}
