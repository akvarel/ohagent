/** SDK ProviderDefinition.createFetch: one transport construction per model
 * request, not per conversation or cached provider. A failed factory must
 * never degrade to the base provider's default network transport. */
export function providerTransportPatch(part, source, replace) {
  if (part !== "runtime") return source;
  source = replace(source, "        if (cached && !extension) return cached;",
    `        const definition = factory.providerDefinition;
        const requestScoped = definition?.createFetch !== undefined;
        if (cached && !extension && !requestScoped) return cached;`);
  source = replace(source, `        let provider;
        try { provider = factory(config, { state: thread }); }
        catch (error) { throw sanitizeProviderError(error, secrets, thread.knownSecretEnv()); }`,
    `        let provider;
        try {
            if (requestScoped) {
                if (typeof definition.createFetch !== "function") throw new Error("Invalid provider transport factory");
                const transport = definition.createFetch({ providerName: definition.name, config, state: thread });
                if (typeof transport !== "function") throw new Error("Invalid provider request transport");
                config.fetch = transport;
            }
            provider = factory(config, { state: thread });
        }
        catch (error) { throw sanitizeProviderError(error, secrets, thread.knownSecretEnv()); }`);
  source = replace(source, "        this.providers.set(providerKey, connection);",
    `        if (requestScoped) {
            // A transport can close over private/mutable state. Do not retain
            // the instance or inherit a preceding static connection's origin.
            this.providers.delete(providerKey);
            this.providerFingerprints?.delete(providerKey);
        } else {
            this.providers.set(providerKey, connection);
        }`);
  source = replace(source, "        if (this.registry.revision && !factory.providerDefinition?.createFetch)",
    "        if (this.registry.revision && !requestScoped)");
  source = replace(source, "                    const { provider, secrets } = await this.providerFor(thread, model);",
    "                    let { provider, secrets } = await this.providerFor(thread, model);");
  source = replace(source, "                    const fingerprint = base && thread.store.providerConfigFingerprint([base, effective.providerOptions]);",
    "                    let fingerprint = base && thread.store.providerConfigFingerprint([base, effective.providerOptions]);");
  // The bounded required-tool retry is an additional upstream request within
  // the same outer attempt. It needs a newly resolved transport too.
  source = replace(source, "                        retryRequired = false;\n                    }",
    `                        retryRequired = false;
                        ({ provider, secrets } = await this.providerFor(thread, model));
                        attemptSecrets = secrets;
                        const retryBase = this.providerFingerprints?.get(JSON.stringify([thread.threadId, this.registry.qualify(model.name)]));
                        fingerprint = retryBase && thread.store.providerConfigFingerprint([retryBase, effective.providerOptions]);
                        effective.messages = nestedProviderMessages(request.messages, model, provider, fingerprint, prompt.reasoning?.include !== false);
                    }`);
  return source;
}
