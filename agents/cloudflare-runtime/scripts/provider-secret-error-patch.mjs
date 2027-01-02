/** Keep exact resolved connection secrets scoped to the authentic provider
 * attempt, and redact exceptions before any caller, log or tool result. */
export function providerSecretErrorPatch(part, source, replace) {
  if (part !== "runtime") return source;
  source = 'import { providerSecretValues, sanitizeProviderError } from "../provider-secrets.ts";\n' + source;
  source = replace(source, "        const provider = factory(config, { state: thread });",
    `        const secrets = providerSecretValues(factory, config);
        let provider;
        try { provider = factory(config, { state: thread }); }
        catch (error) { throw sanitizeProviderError(error, secrets, thread.knownSecretEnv()); }
        const connection = { provider, secrets };`);
  source = replace(source, "        this.providers.set(providerKey, provider);", "        this.providers.set(providerKey, connection);");
  source = replace(source, "        return provider;\n    }\n    async callModel(", "        return connection;\n    }\n    async callModel(");
  source = replace(source, `            for (let attempt = 0; attempt <= this.providerRetries; attempt++) {
                try {
                    const provider = await this.providerFor(thread, model);`, `            for (let attempt = 0; attempt <= this.providerRetries; attempt++) {
                let attemptSecrets = [];
                try {
                    const { provider, secrets } = await this.providerFor(thread, model);
                    attemptSecrets = secrets;`);
  source = replace(source, `                    if (error instanceof ProviderToolChoiceError || error instanceof ProviderTerminalError || draft?.toolActivity || draft?.published || draft?.persistenceFailed || request.signal?.aborted) throw error;
                    lastError = error;`, `                    const safeError = sanitizeProviderError(error, attemptSecrets, thread.knownSecretEnv());
                    if (error instanceof ProviderToolChoiceError || error instanceof ProviderTerminalError || draft?.toolActivity || draft?.published || draft?.persistenceFailed || request.signal?.aborted) throw safeError;
                    lastError = safeError;`);
  return source;
}
export function providerSecretErrorDeclarations(part, source, replace) {
  return part === "runtime" ? replace(source, "providerFor(thread: Thread, model: ModelDefinition): Promise<ReturnType<ModelDefinition['provider']>>;",
    "providerFor(thread: Thread, model: ModelDefinition): Promise<{ provider: ReturnType<ModelDefinition['provider']>; secrets: string[] }>;" ) : source;
}
