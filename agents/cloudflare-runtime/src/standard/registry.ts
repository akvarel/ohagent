import { hasErrors, validateRegistry } from "./.engine/loader.js";
import type { Registry } from "./.engine/loader.js";

const CATEGORIES = ["agents", "prompts", "tools", "models", "hooks", "handlers", "effects"] as const;
type Loader = () => Promise<unknown>;
export type PackedModule = Partial<Record<typeof CATEGORIES[number], Record<string, Loader>>> & {
  __meta: { packageId: string; version: string; entryAgents: string[]; packedAt: number };
};
const definitionName = /^[A-Za-z][A-Za-z0-9_-]{0,127}$/;
const packageName = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;

export async function registerPacked(pack: PackedModule) {
  const { packageId, version, entryAgents, packedAt } = pack.__meta;
  if (!packageName.test(packageId) || !/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(version) ||
      !Number.isSafeInteger(packedAt) || !Array.isArray(entryAgents) || entryAgents.length === 0)
    throw Error("Invalid packed agent metadata");
  const registry: Registry = {
    agents: new Map(), prompts: new Map(), tools: new Map(), models: new Map(),
    hooks: new Map(), handlers: new Map(), effects: new Map(), sources: Object.create(null),
  };
  for (const kind of CATEGORIES) {
    for (const [name, load] of Object.entries(pack[kind] ?? {})) {
      if (!definitionName.test(name) || typeof load !== "function") throw Error("Invalid packed definition loader");
      const definition = await load();
      if (!definition) throw Error("Packed definition did not resolve");
      if (kind === "agents" || kind === "prompts" || kind === "models" || kind === "hooks") {
        const d = definition as { name?: unknown; id?: unknown };
        if ((kind === "hooks" ? d.id : d.name) !== name) throw Error("Packed definition name mismatch");
      }
      (registry[kind] as Map<string, unknown>).set(name, definition);
      registry.sources[kind + ":" + name] = packageId + "/" + name;
    }
  }
  if (new Set(entryAgents).size !== entryAgents.length ||
    entryAgents.some(name => !registry.agents.has(name))) throw Error("Invalid packed entry agents");
  const issues = validateRegistry(registry);
  if (hasErrors(issues)) throw Error("Invalid packed agent registry: " + JSON.stringify(issues));
  return { registry, packageId, version, entryAgents: new Set(entryAgents) };
}
