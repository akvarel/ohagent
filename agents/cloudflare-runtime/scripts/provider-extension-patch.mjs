/** Resolve Standard Providers §1.3 connection-level extension sources. */
export function providerExtensionPatch(part, source, replace) {
  if (part !== "runtime") return source;
  source = replace(source, "    async providerConfig(thread, label, factory) {",
    `    async providerConfig(thread, label, factory) {
        const extension = factory.providerDefinition?.config;
        if (extension) {
            const slots = factory.configSlots ?? {};
            const config = Object.create(null);
            const missing = path => new Error(label + " needs provider setting '" + path + "'");
            const invalid = path => new Error(label + " has invalid provider setting '" + path + "'");
            const convert = (value, type, path) => {
                if (type === "number") {
                    if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) throw invalid(path);
                    const number = Number(value);
                    if (!Number.isFinite(number)) throw invalid(path);
                    return number;
                }
                if (type === "boolean") {
                    if (value === true || value === "true") return true;
                    if (value === false || value === "false") return false;
                    throw invalid(path);
                }
                return value;
            };
            const resolve = (entry, path, slotType) => {
                if (entry && typeof entry === "object" && !Array.isArray(entry)) {
                    if (entry.type === "env") {
                        if (typeof entry.name !== "string" || !entry.name) throw invalid(path);
                        const value = thread.resolveEnvValue(entry.name) ?? entry.default;
                        if (value === undefined && entry.required) throw missing(path);
                        return value === undefined ? undefined : convert(value, entry.valueType ?? slotType, path);
                    }
                    if (entry.type === "const") return structuredClone(entry.value);
                    const pairs = [];
                    for (const [name, child] of Object.entries(entry)) {
                        const value = resolve(child, path + "." + name);
                        if (value !== undefined) pairs.push([name, value]);
                    }
                    return Object.fromEntries(pairs);
                }
                if (typeof entry === "string" || typeof entry === "number" || typeof entry === "boolean")
                    return convert(entry, slotType, path);
                throw invalid(path);
            };
            for (const name of new Set([...Object.keys(slots), ...Object.keys(extension)])) {
                const slot = slots[name];
                let value;
                if (Object.hasOwn(extension, name)) {
                    value = resolve(extension[name], name, slot?.type);
                } else {
                    value = slot?.defaultEnv ? thread.resolveEnvValue(slot.defaultEnv) : undefined;
                    value ??= slot?.default;
                    if (value !== undefined) value = convert(value, slot?.type, name);
                }
                if ((value === undefined || name === "apiKey" && value === "") && slot?.required) throw missing(name);
                if (value !== undefined) config[name] = value;
            }
            return config;
        }`);
  source = replace(source, `        const cached = this.providers.get(JSON.stringify([thread.threadId, this.registry.qualify(model.name)]));
        if (cached)
            return cached;
        // The host's answer wins:`, `        // The host's answer wins:`);
  source = replace(source, "        const config = await this.providerConfig(thread, `Model '${model.name}'`, factory);",
    `        const extension = factory.providerDefinition?.config;
        // An explicitly configured extension may resolve rotated account or
        // thread values on its next call. Do not retain a stale provider or
        // its provenance fingerprint when that connection config changes.
        const cached = this.providers.get(JSON.stringify([thread.threadId, this.registry.qualify(model.name)]));
        if (cached && !extension) return cached;
        const config = await this.providerConfig(thread, \`Model '\${model.name}'\`, factory);
        if (extension && Object.hasOwn(extension, "apiKey") && (config.apiKey === undefined || config.apiKey === ""))
            throw new Error("Missing configured provider API key");`);
  return source;
}
