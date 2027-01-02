/** Tools §3 and Prompts §3.2: resolve required variables in the actual tool call. */
export function functionEnvPatch(part, source, replace) {
  if (part === "thread") {
    source = replace(source, "        if (this.activeEnvDefaults[name] !== undefined)",
      `        const defaults = this.runtime.toolInvocationDefaults(this.threadId);
        if (Object.hasOwn(defaults, name))
            return defaults[name];
        if (this.activeEnvDefaults[name] !== undefined)`);
    source = replace(source, "return redactEnvValues(this.data.env, this.data.envTypes, text);",
      "return redactEnvValues(this.runtime.toolInvocationDefaults(this.threadId), {}, redactEnvValues(this.data.env, this.data.envTypes, text));");
  }
  if (part !== "runtime") return source;
  source = replace(source, "relationshipScopedEnv, declaredScopedEnv } from \"./util.js\";",
    "relationshipScopedEnv, declaredScopedEnv, redactEnvValues } from \"./util.js\";");
  source = replace(source,
    "specs.push({ name: unqualify(name), description: tool.description, parameters: jsonSchemaOf(tool.args), kind: 'function', definition: tool });",
    "specs.push({ name: unqualify(name), description: tool.description, parameters: jsonSchemaOf(tool.args), kind: 'function', definition: tool, config: options });");
  source = replace(source, "return [tool.kind === 'prompt' && typeof entry !== 'string' ? { ...tool, config: entry } : tool];",
    "return [(tool.kind === 'prompt' || tool.kind === 'function') && typeof entry !== 'string' ? { ...tool, config: entry } : tool];");
  source = replace(source, `            return this.toolCaller.run({ uses: tool.uses },
                async () => normalizeToolResult(await tool.execute(thread, validated.value)));`,
    `            return this.withToolInvocationDefaults(thread.threadId, spec.config?.env, (tool.variables ?? []).map(variable => variable.name), async () => {
                const mask = text => thread.redact(text);
                const missing = await this.missingRequiredVariables(thread, tool);
                if (missing.length)
                    return { status: 'error', error: 'Missing required variables: ' + missing.join(', ') };
                if (execution?.abort.signal.aborted)
                    return { status: 'error', error: 'Tool execution stopped' };
                try {
                    const result = await this.toolCaller.run({ uses: tool.uses },
                        async () => normalizeToolResult(await tool.execute(thread, validated.value)));
                    if (!Object.keys(thread.knownSecretEnv()).length) return result;
                    // Invocation-specific configuration and declared instance
                    // values will no longer be known in the caller's scope.
                    return { ...result,
                        ...(typeof result.result === 'string' ? { result: mask(result.result) } : {}),
                        ...(typeof result.error === 'string' ? { error: mask(result.error) } : {}),
                        ...(typeof result.stack === 'string' ? { stack: mask(result.stack) } : {}),
                        ...(result.error_data ? { error_data: JSON.parse(JSON.stringify(result.error_data,
                            (_key, value) => typeof value === 'string' ? mask(value) : value)) } : {}),
                    };
                } catch (error) {
                    const message = errorMessage(error);
                    const redacted = mask(message);
                    if (message === redacted && !(error instanceof Error && error.stack && mask(error.stack) !== error.stack))
                        throw error;
                    throw new Error(redacted);
                }
            });`);
  return source;
}
