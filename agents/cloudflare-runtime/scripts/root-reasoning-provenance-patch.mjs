// Bind an accepted response to its actual provider configuration, then retain
// that binding with its immutable history row in the same store transaction.
export function rootReasoningProvenancePatch(part, source, replace) {
  if (part === "thread") {
    source = replace(source, "async persist(input, acceptedId, presentation, commitQueuedCall, traceLive)",
      "async persist(input, acceptedId, presentation, commitQueuedCall, traceLive, providerOrigin)");
    source = replace(source, "        const producingPrompt = input.depth > 0 ? input.prompt : this.activePrompt;",
      "        const sourceSnapshot = providerOrigin ? this.store.providerSourceSnapshot(message) : undefined;\n        const producingPrompt = input.depth > 0 ? input.prompt : this.activePrompt;");
    source = replace(source, "        } else if (presentation && acceptedId) {\n            this.store.saveModelSettlement",
      "        } else if (providerOrigin && sourceSnapshot && message.reasoning_details) {\n            this.store.saveProviderMessage(this.data.id, next, message, Boolean(presentation && acceptedId), providerOrigin, sourceSnapshot);\n        } else if (presentation && acceptedId) {\n            this.store.saveModelSettlement");
    return source;
  }
  if (part !== "runtime") return source;
  source = replace(source, "const nestedOrigins = new WeakMap();",
    `const nestedOrigins = new WeakMap();
const persistedOrigins = new WeakMap();
function inheritPersistedOrigin(original, projected) {
    const origin = persistedOrigins.get(original);
    if (origin && origin.snapshot === JSON.stringify(original))
        persistedOrigins.set(projected, { fingerprint: origin.fingerprint, snapshot: JSON.stringify(projected) });
}`);
  source = replace(source, "function nestedProviderMessages(messages, model, provider) {",
    "function nestedProviderMessages(messages, model, provider, fingerprint, includeReasoning) {");
  source = replace(source, `        const origin = nestedOrigins.get(message);
        if (origin?.model === model && origin?.provider === provider &&
            origin.snapshot === JSON.stringify(message)) return message;`,
    `        const origin = nestedOrigins.get(message);
        const persisted = persistedOrigins.get(message);
        const compatible = (origin?.model === model && origin?.provider === provider &&
            origin.fingerprint === fingerprint && origin.snapshot === JSON.stringify(message)) ||
            (fingerprint && persisted?.fingerprint === fingerprint &&
                persisted.snapshot === JSON.stringify(message));
        if (compatible && includeReasoning) return message;
        if (compatible) {
            const { reasoning, reasoningDetails, ...withoutReasoning } = message;
            return withoutReasoning;
        }`);
  source = replace(source, "        const { reasoningDetails, ...portable } = message;",
    "        const { reasoningDetails, ...portable } = message;\n        if (!includeReasoning) delete portable.reasoning;");
  source = replace(source, "        this.providers.set(JSON.stringify([thread.threadId, this.registry.qualify(model.name)]), provider);",
    `        const providerKey = JSON.stringify([thread.threadId, this.registry.qualify(model.name)]);
        this.providers.set(providerKey, provider);
        this.providerFingerprints ??= new Map();
        // Package revision, effective model, factory source, resolved slots and
        // provider protocol bind the local implementation/configuration. Only
        // keyed digests are retained; credentials never become history fields.
        if (this.registry.revision && !factory.providerDefinition?.createFetch)
            this.providerFingerprints.set(providerKey, thread.store.providerConfigFingerprint([
                this.registry.qualify(model.name), this.registry.revision, model.model,
                String(factory), config, provider.name, provider.specificationVersion
            ]));`);
  source = replace(source, "                        ...(nested ? { messages: nestedProviderMessages(request.messages, model, provider) } : {}),\n", "");
  source = replace(source, "                    const publish = required ? undefined",
    `                    const base = this.providerFingerprints?.get(JSON.stringify([thread.threadId, this.registry.qualify(model.name)]));
                    const fingerprint = base && thread.store.providerConfigFingerprint([base, effective.providerOptions]);
                    effective.messages = nestedProviderMessages(request.messages, model, provider, fingerprint, prompt.reasoning?.include !== false);
                    const publish = required ? undefined`);
  source = replace(source, "if (deleted.has(JSON.parse(key)[0])) this.providers.delete(key);",
    "if (deleted.has(JSON.parse(key)[0])) { this.providers.delete(key); this.providerFingerprints?.delete(key); }");
  source = replace(source, "responseOrigins.set(response, { model, provider });",
    "responseOrigins.set(response, { model, provider, fingerprint });");
  source = replace(source, "            }, draft?.id, draft && { createdAt: draft.createdAt });\n            if (calls.length)",
    "            }, draft?.id, draft && { createdAt: draft.createdAt }, undefined, undefined, responseOrigins.get(response)?.fingerprint);\n            if (calls.length)");
  source = replace(source, "                out.push(row);\n            }\n            else {",
    `                const fingerprint = row.reasoningDetails && this.thread.store.providerOrigin(this.thread.threadId, message);
                if (fingerprint) persistedOrigins.set(row, { fingerprint, snapshot: JSON.stringify(row) });
                out.push(row);
            }
            else {`);
  source = replace(source, "return pairToolResults(out);", "return pairToolResults(out, inheritPersistedOrigin);");
  return source;
}
