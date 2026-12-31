import { defineHook, parseQualifiedName, SPEC_VERSION } from "@standardagents/spec";
import type { PackageSignature, ParentHookRequirement } from "@standardagents/spec";
import { hasErrors, validateRegistry } from "./.engine/loader.js";
import type { AnyHook, Registry } from "./.engine/loader.js";

const CATEGORIES = ["agents", "prompts", "tools", "models", "hooks", "handlers", "effects"] as const;
type Loader = () => Promise<unknown>;
type Definitions = Partial<Record<typeof CATEGORIES[number], Record<string, Loader>>> & {
  threadEndpoints?: Record<string, Loader>;
};
export const GLOBAL_SCOPE = "~global"; // Reserved internal scope; not a valid packed ID.
export type LocalModule = Definitions & { revision: string };
export function publicAgentId(internal: string) {
  return internal.startsWith(GLOBAL_SCOPE + "/") ? internal.slice(GLOBAL_SCOPE.length + 1) : internal;
}
export type PackedModule = Definitions & {
  __meta: { packageId: string; version: string; entryAgents: string[]; packedAt: number; parentHooks?: Record<string, ParentHookRequirement[]> };
};
const definitionName = /^[A-Za-z][A-Za-z0-9_-]{0,127}$/;
export const packageName = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;

const discoveredSource = Symbol("discovered source");
type VerifiedPack = PackedModule & { [discoveredSource]?: "npm" | "local" };

export function verifyPackedManifest(pack: PackedModule, manifest: {
  name: string; version: string; source: "npm" | "local"; entryAgents: unknown;
  effects?: unknown; threadEndpoints?: unknown; parentHooks?: unknown;
}): PackedModule {
  const matchNames = (declared: unknown, actual: string[]) =>
    Array.isArray(declared) && declared.every(name => typeof name === "string") &&
    JSON.stringify([...declared].sort()) === JSON.stringify([...actual].sort());
  const hooks = (input: unknown) => Object.entries(input ?? {}).sort(([a], [b]) => a.localeCompare(b))
    .map(([agent, requirements]) => [agent, Array.isArray(requirements) ? requirements.map(item =>
      [item?.hook, item?.stage ?? "after_parent", item?.reason]) : null]);
  if (pack.__meta?.packageId !== manifest.name || pack.__meta.version !== manifest.version ||
      !matchNames(manifest.entryAgents, pack.__meta.entryAgents) ||
      (manifest.effects !== undefined && !matchNames(manifest.effects, Object.keys(pack.effects ?? {}))) ||
      (manifest.threadEndpoints !== undefined && !matchNames(manifest.threadEndpoints, Object.keys(pack.threadEndpoints ?? {}))) ||
      JSON.stringify(hooks(manifest.parentHooks)) !== JSON.stringify(hooks(pack.__meta.parentHooks))) {
    throw Error("Packed export does not match package.json for " + manifest.name);
  }
  return { ...pack, [discoveredSource]: manifest.source } as VerifiedPack;
}

async function loadPacked(pack: VerifiedPack, isGlobal = false) {
  const { packageId, version, entryAgents, packedAt } = pack.__meta;
  if (SPEC_VERSION !== "0.2.0") throw Error("Unexpected Standard Agent SDK spec version");
  if (!(isGlobal ? packageId === GLOBAL_SCOPE : packageName.test(packageId)) || !/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(version) ||
      !Number.isSafeInteger(packedAt) || !Array.isArray(entryAgents) || !isGlobal && entryAgents.length === 0)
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
      const signature: PackageSignature = { packageId, version, source: pack[discoveredSource] ?? "local", packedAt };
      const decorated = isGlobal ? definition : Array.isArray(definition)
        ? Object.assign([...definition], definition, { __package: signature })
        : Object.assign(Object.create(Object.getPrototypeOf(definition)), definition, { __package: signature });
      (registry[kind] as Map<string, unknown>).set(name, decorated);
      registry.sources[kind + ":" + name] = packageId + "/" + name;
    }
  }
  if (new Set(entryAgents).size !== entryAgents.length ||
    entryAgents.some(name => !registry.agents.has(name))) throw Error("Invalid packed entry agents");
  function declaration(x: readonly ParentHookRequirement[]) {
    return JSON.stringify(x.map(item => [item.hook, item.stage ?? "after_parent", item.reason]));
  }
  for (const name of isGlobal ? [] : entryAgents) {
    const actual = registry.agents.get(name)?.parentHooks ?? [];
    const disclosed = pack.__meta.parentHooks?.[name] ?? [];
    if (declaration(actual) !== declaration(disclosed))
      throw Error("Packed parent-hook declarations do not match");
  }
  for (const name of Object.keys(pack.__meta.parentHooks ?? {})) {
    if (!entryAgents.includes(name)) throw Error("Parent-hook metadata names a private agent");
  }
  return { registry, packageId, version, entryAgents: new Set(entryAgents) };
}

type Installed = Awaited<ReturnType<typeof loadPacked>>;
type Category = typeof CATEGORIES[number];
type Scope = Registry & { revision: string; scopeForAgent(name: string): Scope; qualify(name: string): string };

class Lookup<T> extends Map<string, T> {
  constructor(values: Iterable<readonly [string, T]>, private readonly resolve: (name: string) => T | undefined) {
    super(values);
  }
  override get(key: string) { return this.resolve(key); }
  override has(key: string) { return this.get(key) !== undefined; }
}

const lifecycleTools = new Set(["subagents", "subagent_create", "subagent_message"]);

function validatePackedDependencies(project: Installed, view: Scope) {
  for (const [name, tool] of view.tools) {
    if (tool.uses === undefined) continue;
    if (!Array.isArray(tool.uses) || tool.uses.some(ref => typeof ref !== "string" || ref.length === 0))
      throw Error(`Invalid uses list for packed tool '${project.packageId}/${name}'`);
    for (const ref of tool.uses) {
      // Use the same namespace as a named call. Lifecycle tools are injected
      // by the runtime, not definitions that can be included in a package.
      if (lifecycleTools.has(ref) || view.tools.has(ref) || view.prompts.has(ref) || view.agents.has(ref)) continue;
      throw Error(`Packed tool '${project.packageId}/${name}' uses unavailable dependency '${ref}'`);
    }
  }
  // Check original definitions before wrapping them in an executable
  // namespace adapter. A malformed body must not appear callable after wrapping.
  for (const [name, agent] of view.agents) {
    for (const requirement of agent.parentHooks ?? []) {
      const hook = project.registry.hooks.get(requirement.hook);
      const label = `'${requirement.hook}' from '${project.packageId}/${name}'`;
      if (!hook) throw Error(`Missing required parent hook ${label}`);
      if (["user_client_attached", "user_client_detached", "user_value_changed"].includes(hook.hook))
        throw Error(`Required parent hook ${label} is user-scoped`);
      try {
        if (typeof hook.execute !== "function") throw Error("Missing implementation");
        defineHook(hook);
      } catch {
        throw Error(`Invalid required parent hook ${label}`);
      }
    }
  }
}

export async function registerCatalog(packs: ReadonlyMap<string, PackedModule>,
  wrapHooks?: (packageId: string, hook: AnyHook) => AnyHook, local?: LocalModule) {
  const installed = new Map<string, Installed>();
  for (const [id, pack] of packs) {
    const project = await loadPacked(pack);
    if (id !== project.packageId || installed.has(id)) throw Error("Packed package identity mismatch");
    installed.set(id, project);
  }
  if (local) {
    const project = await loadPacked({ ...local, __meta: {
      packageId: GLOBAL_SCOPE, version: local.revision, packedAt: 0, entryAgents: Object.keys(local.agents ?? {}),
    } }, true);
    installed.set(GLOBAL_SCOPE, project);
  }
  const views = new Map<string, Scope>();
  function scope(id: string): Scope {
    const previous = views.get(id);
    if (previous) return previous;
    const project = installed.get(id);
    if (!project) throw Error("Package namespace not installed");
    const view = {
      sources: project.registry.sources,
      revision: project.version,
      qualify(ref: string) { const [explicit, short] = parseQualifiedName(ref); return (explicit ?? id) + "/" + short; },
      scopeForAgent(ref: string) {
        if (!view.agents.has(ref)) throw Error("Agent is not visible from this package");
        const [explicit] = parseQualifiedName(ref);
        return scope(explicit ?? id);
      },
    } as Scope;
    for (const kind of CATEGORIES) {
      const current = project.registry[kind] as Map<string, unknown>;
      // Iteration intentionally exposes only this package's definitions to the
      // loader's per-package validation. Foreign entry lookup uses qualified IDs.
      (view as unknown as Record<Category, Map<string, unknown>>)[kind] =
        new Lookup(current, name => {
          const [explicit, short] = parseQualifiedName(name);
          if (!explicit || explicit === id) return current.get(short);
          if (explicit === GLOBAL_SCOPE) return undefined;
          const target = installed.get(explicit);
          if (kind !== "agents" || !target?.entryAgents.has(short)) return undefined;
          return target.registry.agents.get(short);
        });
    }
    views.set(id, view);
    return view;
  }
  for (const [id, project] of installed) {
    const view = scope(id);
    const issues = validateRegistry(view);
    if (hasErrors(issues)) throw Error("Invalid packed agent registry: " + JSON.stringify(issues));
    validatePackedDependencies(project, view);
  }
  if (wrapHooks) {
    for (const [id, project] of installed) {
      for (const [name, hook] of project.registry.hooks) {
        project.registry.hooks.set(name, wrapHooks(id, hook));
      }
    }
    // Lookup snapshots insertion order for iteration. Rebuild the validated
    // views so both lookup and iteration return the wrapped definitions.
    views.clear();
  }
  return { installed, scope,
    versions: () => [...installed.values()].map(({ packageId, version }) => [packageId, version]).sort((a,b) => a[0]!.localeCompare(b[0]!)),
  };
}

export async function registerPacked(pack: PackedModule) {
  const catalog = await registerCatalog(new Map([[pack.__meta.packageId, pack]]));
  return { ...catalog.installed.get(pack.__meta.packageId)!, registry: catalog.scope(pack.__meta.packageId) };
}
