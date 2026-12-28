/** Tools §3, Prompts §1.2/§3.2 and Threads §2.3. */
export function nestedPromptEnvPatch(part, source, replace) {
  if (part === "thread") {
    source = replace(source, "        if (this.activeEnvDefaults[name] !== undefined)",
      `        const nested = this.runtime.nestedPromptDefaults(this.threadId);
        if (nested !== undefined)
            return Object.hasOwn(nested, name) ? nested[name] : this.runtime.instanceEnv(name);
        if (this.activeEnvDefaults[name] !== undefined)`);
    source = replace(source, "return redactEnvValues(this.runtime.toolInvocationDefaults(this.threadId), {}, redactEnvValues(this.data.env, this.data.envTypes, text));",
      "return redactEnvValues(this.runtime.nestedPromptDefaults(this.threadId) ?? {}, {}, redactEnvValues(this.runtime.toolInvocationDefaults(this.threadId), {}, redactEnvValues(this.data.env, this.data.envTypes, text)));");
  }
  if (part !== "runtime") return source;
  source = replace(source, `                if (options.env && typeof options.env === 'object')
                    Object.assign(this.thread.activeEnvDefaults, options.env);
`, "");
  source = replace(source, `        // Use the parsed value for both projections. Reading raw args here`, `        return this.withNestedPromptDefaults(thread.threadId, { ...prompt.env, ...config.env }, async () => {
            const missing = await this.missingRequiredVariables(thread, prompt);
            if (missing.length)
                return { status: 'error', error: 'Missing required variables: ' + missing.join(', ') };
            if (!canContinue())
                return { status: 'error', error: 'Prompt execution stopped' };
            try {
        // Use the parsed value for both projections. Reading raw args here`);
  source = replace(source, "                !Object.entries(thread.data.env).some(([name, value]) => value && (thread.data.envTypes[name] ?? 'secret') === 'secret')",
    `                !Object.values(this.nestedPromptDefaults(thread.threadId) ?? {}).some(Boolean) &&
                !Object.entries(thread.data.env).some(([name, value]) => value && (thread.data.envTypes[name] ?? 'secret') === 'secret')`);
  source = replace(source, "                texts.push(response.content);", "                texts.push(thread.redact(response.content));");
  source = replace(source, "content: parent ? parent.content : response.content ?? null,",
    "content: parent ? parent.content : response.content == null ? null : thread.redact(response.content),");
  source = replace(source, `        return { status: 'success', result: parts.join('\\n\\n') || 'The sub-prompt returned no content.' };
    }`, `        return { status: 'success', result: thread.redact(parts.join('\\n\\n')) || 'The sub-prompt returned no content.' };
            } catch (error) {
                if (!Object.keys(this.nestedPromptDefaults(thread.threadId) ?? {}).length) throw error;
                throw new Error(thread.redact(errorMessage(error)));
            }
        });
    }`);
  return source;
}
