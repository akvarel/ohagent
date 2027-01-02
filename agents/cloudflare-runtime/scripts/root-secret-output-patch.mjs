/** Threads §2.3: redact resolved classified secrets at output boundaries. */
export function rootSecretOutputPatch(part, source, replace) {
  if (part === "thread") {
    source = replace(source,
      "    /** Mask every secret env value in `text` before it reaches a model, client or log. */",
      `    knownSecretEnv() {
        // Only declared names and definition defaults may be looked up;
        // never enumerate instance bindings. Display classification belongs
        // to the resolved thread value, not a declaration's input type.
        const agent = this.runtime.registryFor(this.data.agent_id).agents.get(this.data.agent_id);
        const nested = this.runtime.nestedPromptDefaults(this.threadId);
        const defaults = {
            ...(nested ?? { ...this.prompt?.env, ...this.activeEnvDefaults }),
            ...this.runtime.toolInvocationDefaults(this.threadId),
        };
        // Tool configuration is below agent defaults and above prompt defaults.
        const known = Object.assign(Object.create(null), defaults, agent?.env, this.data.env);
        const declared = new Set([
            ...(this.runtime.nestedPromptVariables(this.threadId) ?? (this.prompt?.variables ?? []).map(variable => variable.name)),
            ...this.runtime.toolInvocationVariables(this.threadId),
        ]);
        for (const name of declared) {
            if (!Object.hasOwn(known, name)) {
                const value = this.runtime.instanceEnv(name);
                if (typeof value === 'string') known[name] = value;
            }
        }
        return Object.fromEntries(Object.entries(known).filter(([name, value]) =>
            typeof value === 'string' && value &&
            !(Object.hasOwn(this.data.env, name) && this.data.envTypes[name] === 'text')));
    }
    /** Mask known resolved secret env values before text leaves its scope. */`);
    source = replace(source, "return redactEnvValues(this.runtime.nestedPromptDefaults(this.threadId) ?? {}, {}, redactEnvValues(this.runtime.toolInvocationDefaults(this.threadId), {}, redactEnvValues(this.data.env, this.data.envTypes, text)));",
      "return redactEnvValues(this.knownSecretEnv(), {}, text);");
  }
  if (part !== "runtime") return source;
  source = replace(source, "            const draft = side === 'a' && this.runtime.streamAssistant",
    `            // The live delta path cannot safely mask a credential split
            // over multiple chunks. Do not publish raw deltas when known
            // secret values are available to this prompt.
            const draft = side === 'a' && this.runtime.streamAssistant && !Object.keys(this.thread.knownSecretEnv()).length`);
  source = replace(source, "message: \`Model call failed (\${prompt.model}): \${errorMessage(error)}\`",
    "message: this.thread.redact(\`Model call failed (\${prompt.model}): \${errorMessage(error)}\`)");
  source = replace(source, "content: draft.content || null,\n                        reasoning_content: draft.reasoning || null, prompt: prompt.name",
    "content: this.thread.redact(draft.content) || null,\n                        reasoning_content: this.thread.redact(draft.reasoning) || null, prompt: prompt.name");
  source = replace(source, "                content: response.content ?? null,\n                tool_calls: calls.length ? toolCallJson(calls) : null,\n                reasoning_content: response.reasoning ?? null,",
    "                content: response.content == null ? null : this.thread.redact(response.content),\n                tool_calls: calls.length ? toolCallJson(calls) : null,\n                reasoning_content: response.reasoning == null ? null : this.thread.redact(response.reasoning),");
  return source;
}
