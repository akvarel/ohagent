/** Subagents §1/§3.2/§5.2 and Threads §2.3. */
export function scopedAccountValuesPatch(part, source, replace) {
  if (part === "runtime") {
    source = replace(source, `        for (const key of scopedEnv) {
            if (parent.data.env[key] !== undefined)
                env[key] = parent.data.env[key];
            else if (this.envLookup(key) !== undefined)
                env[key] = this.envLookup(key);
        }`, `        // Only explicitly granted relationship keys are copied from any
        // parent environment source; other defaults remain in their scope.
        // Keep a resolved empty string, and never copy an inherited object.
        for (const key of scopedEnv) {
            const value = parent.resolveEnvValue(key);
            if (typeof value === 'string') env[key] = value;
        }`);
    source = replace(source,
      "if ((own(env, name) ?? own(childAgent.env, name) ?? own(prompt.env, name) ?? this.envLookup(name)) === undefined)",
      "if (typeof (own(env, name) ?? own(childAgent.env, name) ?? own(prompt.env, name) ?? this.userEnv(parent.userId, name) ?? this.instanceEnv(name)) !== 'string')");
    source = replace(source,
      "const parent = { data: parentData, agent: parentAgent, userId: parentData.user_id, threadId: parentData.id };",
      "const parent = { data: parentData, agent: parentAgent, userId: parentData.user_id, threadId: parentData.id, resolveEnvValue: resolveFlag };");
  }
  if (part === "thread") {
    source = replace(source, "        return this.data.envTypes[propertyName] ?? 'secret';",
      `        if (this.data.runtimeOnlyEnv?.includes(propertyName) || declaredScopedEnv(this.agent).has(propertyName))
            return 'secret';
        return this.data.envTypes[propertyName] ?? 'secret';`);
    source = replace(source, "        const declared = new Set([",
      `        const runtimeOnly = new Set([...(this.data.runtimeOnlyEnv ?? []), ...declaredScopedEnv(this.agent)]);
        const declared = new Set([
            ...runtimeOnly,`);
    source = replace(source, "!(Object.hasOwn(this.data.env, name) && this.data.envTypes[name] === 'text')));",
      "!(Object.hasOwn(this.data.env, name) && this.data.envTypes[name] === 'text' && !runtimeOnly.has(name))));");
  }
  return source;
}
