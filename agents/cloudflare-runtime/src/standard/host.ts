import { recoverProviderMetadata, settleAbandonedMetadata } from "./provider-metadata";
import { DurableObject } from "cloudflare:workers";
import { AsyncLocalStorage } from "node:async_hooks";
import type { Message, ScheduledEffect, ThreadEndpointAuth, ThreadState, ThreadUser } from "@standardagents/spec";
import { parseQualifiedName } from "@standardagents/spec";
import { Buffer } from "node:buffer";
import { z } from "zod";
import { HttpError, handle, json, parse, readJson } from "../contracts";
import { Runtime } from "./.engine/runtime.js";
import type { RuntimeEvent } from "./.engine/contract.js";
import type { RuntimeOptions } from "./.engine/runtime.js";
import type { Thread } from "./.engine/thread.js";
import type { CreateThreadInput, ThreadStore } from "./.engine/store.js";
import { GLOBAL_SCOPE, packageName, publicAgentId, registerCatalog } from "./registry";
import type { LocalModule, PackedModule } from "./registry";
import { SqliteThreadStore } from "./store";
import { privateSkillShard, skillMutation, skillNamespace, SqliteSkillLibrary } from "./skills";
import type { SkillMutation, SkillOperation, SkillScope } from "./skills";
import { StreamTickets, publishMessage, publishRuntimeEvent, ticketPath, upgradeStream, wantsUpgrade } from "./client-stream";
import { clientCreateThread, clientUpdateThread, describeAgent, readAgent, threadListEntry, threadPagination, threadSummary } from "./client-threads";
import { clientMessageResponse, hasClientMessageRoute, readClientSnapshot } from "./client-messages";
import { endpointCaller, endpointError, invokeEndpoint, parseEndpointPath, registerEndpoints } from "./endpoints";

export interface StandardEndpointIngress {
  prefix?: string;
  // Intermediate HTTP conformance harness only. Leave disabled for deployment
  // until the full client route set and WebSocket contract are implemented.
  testClientApi?: true;
  observeFixtureRuntimeEvent?(event: RuntimeEvent): void;
  // Trusted operator diagnostics only. Never projected to the client stream.
  observeProviderFailure?(event: Extract<RuntimeEvent, {type:"provider_failure"}>): void;
  // Optional fixture catalog/directory. The application supplies a tenant for
  // a verified identity; do not let an external caller select the partition.
  managedTenant?(caller: ThreadUser, env: StandardEnv): string | Promise<string>;
  // Trusted deployment inventory only. These package IDs have no executable
  // registration; expose existing managed snapshots, not arbitrary shards.
  archivedManagedPackages?: readonly string[];
  managedAdmin?(caller: ThreadUser, env: StandardEnv): boolean | Promise<boolean>;
  // Optional trusted synchronous account-environment authority. The scope
  // is the thread's persisted owner and canonical managed tenant, never
  // the current HTTP caller, client-supplied variables, or request headers.
  // Return undefined for an unconfigured name; throw if authority fails.
  userEnvLookup?(env: StandardEnv, scope: { tenant: string; userId: string }, name: string): string | undefined;
  // Optional trusted directory for the persisted owner. No credentials or
  // client-controlled role claims belong in this projection. Missing records
  // must be returned as null, not substituted with the current caller.
  userProfileLookup?(env: StandardEnv, scope: SkillScope): unknown | Promise<unknown>;
  // Private skill mutations are opt-in at the trusted application boundary.
  skillMutationAllowed?(env: StandardEnv, scope: SkillScope & { threadId: string; agentId: string },
    mutation: SkillMutation): boolean;
  pauseFixtureHandlerClaim?(message: Message, env: StandardEnv): Promise<void> | undefined;
  beforeFixtureMessageWrite?(messages: readonly Message[]): void;
  beforeFixtureModelSettlement?(message: Message): void;
  afterFixtureModelDraftWrite?(draft: Message, messages: readonly Message[]): void;
  afterFixtureProviderOriginWrite?(message: Message): void;
  beforeFixtureHandoffCommit?(content: string): void;
  beforeFixtureQueueCommit?(content: string): void;
  pauseFixtureChildMessageAfterCommit?(content: string, env: StandardEnv): Promise<void> | undefined;
  pauseFixtureChildResultAfterCommit?(content: string, env: StandardEnv): Promise<void> | undefined;
  pauseFixtureHandoffAfterCommit?(content: string, env: StandardEnv): Promise<void> | undefined;
  pauseFixtureQueuedHandoffAfterResult?(name: string, env: StandardEnv): Promise<void> | undefined;
  beforeFixtureEffectClaimCommit?(effect: ScheduledEffect): void;
  beforeFixtureDraftDeletionCommit?(draft: Message, messages: readonly Message[]): void;
  fixtureRecoveryAlarmMs?(env: StandardEnv): number | undefined;
  deferFixtureScopedKick?(env: StandardEnv): boolean;
  failFixtureDeletionAfterFence?(req: Request): boolean;
  // These callbacks are a trusted application boundary. The location must
  // come from an application-owned directory, not an unverified tenant header.
  locate(req: Request, env: StandardEnv, thread: string): Promise<{ tenant: string; tree: string } | null>;
  authenticate(req: Request, env: StandardEnv): Promise<ThreadUser | null>;
  // Evaluated against resolved canonical location and thread, never just a role string.
  canAccess(caller: ThreadUser, location: { tenant: string; tree: string }, thread: string,
    env: StandardEnv): boolean | Promise<boolean>;
}

export interface StandardEnv {
  STANDARD_TREES: DurableObjectNamespace;
  STANDARD_STORAGE_KEY: string;
}

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/);
const base = z.object({ tenant: id, tree: id });
const create = base.extend({ package: z.string().min(1).max(200), agent: id }).strict();
const access = base.extend({ thread: z.uuid() }).strict();
const inbound = access.extend({ content: z.string().min(1).max(8192) }).strict();
const isClientVariables = (path: readonly string[]) => path[0] === "variables";
const scopedValues = z.strictObject({
  values: z.record(z.string().min(1).max(256), z.string().min(1).max(8192)),
});
const isClientStop = (path: readonly string[]) => path.length === 1 && path[0] === "stop";
async function hasBodyBytes(req: Request) {
  const reader = req.body?.getReader();
  if (!reader) return false;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) return false;
      if (part.value.byteLength) {
        void reader.cancel().catch(() => undefined);
        return true;
      }
    }
  } finally { reader.releaseLock(); }
}
const paths = new Set(["/threads/create", "/threads/message", "/threads/status", "/threads/terminate"]);

function decodeKey(value: unknown) {
  if (typeof value !== "string" || !/^[a-fA-F0-9]{64}$/.test(value)) throw Error("Invalid standard storage key");
  return Buffer.from(value, "hex");
}

// Validate the trusted host response at the boundary, then create a fresh
// allowlisted record. Do not copy extension properties, nested objects,
// credentials, or authorization decisions into the portable identity.
const userProfileSchema = z.object({
  id: z.string().min(1), username: z.string().min(1), role: z.string().min(1),
  roles: z.array(z.string()).optional(),
  permissions: z.array(z.string()).nullable().optional(),
  email: z.string().nullable().optional(),
  display_name: z.string().nullable().optional(),
  avatar_url: z.string().nullable().optional(),
});

type Catalog = Awaited<ReturnType<typeof registerCatalog>>;
type EffectFlow = { threadId: string; id: string; controller: AbortController; active: boolean;
  settled: Promise<void>; settle: () => void };
export class CloudRuntime extends Runtime {
  #deferStart = new AsyncLocalStorage<boolean>();
  #toolInvocation = new AsyncLocalStorage<{ threadId: string; defaults: Record<string, string>; declaredNames: string[]; active: boolean } | undefined>();
  toolInvocationDefaults(threadId: string): Record<string, string> {
    const current = this.#toolInvocation.getStore();
    return current?.active && current.threadId === threadId ? current.defaults : {};
  }
  toolInvocationVariables(threadId: string): string[] {
    const current = this.#toolInvocation.getStore();
    return current?.active && current.threadId === threadId ? current.declaredNames : [];
  }
  withToolInvocationDefaults<T>(threadId: string, values: Record<string, string> | undefined, declaredNames: string[], callback: () => Promise<T>): Promise<T> {
    // Every invocation gets a separate scope, including a named call made
    // by a configured tool. Do not copy its defaults into a sibling call.
    const defaults = Object.fromEntries(Object.entries(values ?? {}).filter(([, value]) => typeof value === "string"));
    const scope = { threadId, defaults, declaredNames: [...new Set(declaredNames)], active: true };
    return this.#toolInvocation.run(scope, async () => {
      try { return await callback(); } finally { scope.active = false; }
    });
  }
  #nestedPrompt = new AsyncLocalStorage<{ threadId: string; defaults: Record<string, string>; declaredNames: string[]; active: boolean } | undefined>();
  nestedPromptDefaults(threadId: string): Record<string, string> | undefined {
    const current = this.#nestedPrompt.getStore();
    return current?.active && current.threadId === threadId ? current.defaults : undefined;
  }
  nestedPromptVariables(threadId: string): string[] | undefined {
    const current = this.#nestedPrompt.getStore();
    return current?.active && current.threadId === threadId ? current.declaredNames : undefined;
  }
  withNestedPromptDefaults<T>(threadId: string, values: Record<string, string>, declaredNames: string[], callback: () => Promise<T>): Promise<T> {
    const defaults = Object.fromEntries(Object.entries(values).filter(([, value]) => typeof value === "string"));
    const scope = { threadId, defaults, declaredNames: [...new Set(declaredNames)], active: true };
    return this.#toolInvocation.run(undefined, () => this.#nestedPrompt.run(scope, async () => {
      try { return await callback(); } finally { scope.active = false; }
    }));
  }
  #effectFlows = new Map<string, EffectFlow>();
  #effectScope = new AsyncLocalStorage<EffectFlow | undefined>();
  effectOwner(threadId: string): string | undefined { return this.#effectFlows.get(threadId)?.id; }
  enterEffectFlow(threadId: string, effectId: string) {
    if (this.#effectFlows.has(threadId)) throw Error("Thread already owns an effect");
    let settle!: () => void;
    const settled = new Promise<void>(resolve => { settle = resolve; });
    this.#effectFlows.set(threadId, { threadId, id: effectId, controller: new AbortController(), active: true, settled, settle });
  }
  leaveEffectFlow(threadId: string, effectId: string) {
    const scope = this.#effectFlows.get(threadId);
    if (scope?.id !== effectId) return;
    scope.active = false;
    try { scope.controller.abort(Error("Effect ownership ended")); }
    finally {
      this.#effectFlows.delete(threadId);
      scope.settle();
    }
  }
  // The effect's authority travels with its own asynchronous call chain,
  // not with a concurrent client endpoint or a subsequent conversation.
  effectSignal(): AbortSignal | undefined { return this.#effectScope.getStore()?.controller.signal; }
  assertEffectScope() {
    const endpoint = this.#ownerCaller.getStore();
    if (endpoint?.active) endpoint.controller.signal.throwIfAborted();
    const scope = this.#effectScope.getStore();
    if (!scope) return;
    const store = this.store as unknown as SqliteThreadStore;
    const row = store.load(scope.threadId);
    if (!scope.active || scope.controller.signal.aborted || this.#effectFlows.get(scope.threadId) !== scope ||
        !row || row.terminated !== null || store.deletionRoot(scope.threadId))
      throw Error("Effect no longer owns the thread");
  }
  #effectView(thread: Thread, scope: EffectFlow, cache: WeakMap<Thread, Thread>): Thread {
    const existing = cache.get(thread);
    if (existing) return existing;
    // ALS alone does not bind a retained state method called by another
    // request (e.g. a provider's abort listener). Bind the original scope
    // to the interface and to any parent/child state obtained through it.
    const view = new Proxy(thread, {
      get: (target, key) => {
        if (key === "execution" && target.threadId === scope.threadId) return null;
        const value = this.#effectScope.run(scope, () => Reflect.get(target, key, target));
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => this.#effectScope.run(scope, () => {
          const result = Reflect.apply(value, target, args);
          if (key === "getParentThread" || key === "getChildThread")
            return Promise.resolve(result as Thread | null | Promise<Thread | null>).then(child => child ? this.#effectView(child, scope, cache) : null);
          return result;
        });
      }
    });
    cache.set(thread, view);
    return view;
  }
  async runClaimedEffect(threadId: string, effectId: string, callback: (state: Thread) => void | Promise<void>): Promise<boolean> {
    const scope = this.#effectFlows.get(threadId);
    if (!scope || scope.id !== effectId || scope.controller.signal.aborted) return false;
    const signal = scope.controller.signal;
    let onAbort!: () => void;
    const interrupted = new Promise<false>(resolve => {
      onAbort = () => resolve(false);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      // Detach only on explicit cancellation. Promise.race observes any
      // eventual rejection; late native code cannot use this effect scope
      // to start fresh work or commit the guarded ThreadState mutations.
      return await Promise.race([interrupted, this.#effectScope.run(scope, async () => {
        this.assertEffectScope();
        const row = this.store.load(threadId);
        if (!row) return false;
        await callback(this.#effectView(this.threadFor(row), scope, new WeakMap()));
        return !signal.aborted;
      })]);
    } finally { signal.removeEventListener("abort", onAbort); }
  }
  async terminateThread(thread: Thread) {
    // Admission belongs to the calling effect (if any). Once admitted,
    // persist the whole soft shutdown before canceling its origin or any
    // descendant. No asynchronous recursive call can outlive that grant.
    this.assertEffectScope();
    const store = this.store as unknown as SqliteThreadStore;
    const committed = store.terminateSubtree(thread.threadId, Date.now() * 1000);
    const live = committed.records.map(row => {
      const current = this.threadFor(row);
      Object.assign(current.data, row);
      return current;
    });
    if (committed.parent)
      this.threadFor(committed.parent).data.children = committed.parent.children;
    for (const current of live) this.requestTerminate(current);
    for (const current of live) settleAbandonedMetadata(store, current.threadId);
    const changed = new Set(committed.statusChanged);
    for (const current of live) {
      if (changed.has(current.threadId))
        this.notify({ type: "status", threadId: current.threadId, status: current.data.status });
    }
    await store.storage.sync();
  }
  override requestTerminate(thread: Thread) {
    super.requestTerminate(thread);
    this.#effectFlows.get(thread.threadId)?.controller.abort(Error("Thread terminated"));
  }
  override isBusy(threadId: string) {
    return this.#effectFlows.has(threadId) || super.isBusy(threadId);
  }
  #endpointCalls = new Map<string, Set<AbortController>>();
  endpointSignal(threadId: string): AbortSignal | undefined {
    const scope = this.#ownerCaller.getStore();
    return scope?.active && scope.threadId === threadId ? scope.controller.signal : undefined;
  }
  cancelEndpointCalls(threadId: string) {
    for (const controller of this.#endpointCalls.get(threadId) ?? [])
      controller.abort(Error("Thread deleted"));
  }
  #ownerCaller = new AsyncLocalStorage<{ threadId: string; controller: AbortController; caller: string | null; access: boolean; active: boolean } | undefined>();
  withOwnerCaller<T>(threadId: string, auth: ThreadEndpointAuth, callback: () => Promise<T>): Promise<T> {
    const controller = new AbortController();
    const calls = this.#endpointCalls.get(threadId) ?? new Set<AbortController>();
    this.#endpointCalls.set(threadId, calls);
    calls.add(controller);
    const scope = { threadId, controller, caller: auth.caller?.id ?? null, access: auth.threadAccess, active: true };
    return this.#ownerCaller.run(scope, async () => {
      try {
        const response = await callback();
        controller.signal.throwIfAborted();
        return response;
      } finally {
        scope.active = false;
        calls.delete(controller);
        if (!calls.size) this.#endpointCalls.delete(threadId);
      }
    });
  }
  // A package can retain a bound method and invoke it from another request.
  // Check the original endpoint's fence, not the current async caller's.
  // Keep the underlying at-rest and private KV views as method receivers.
  endpointView(state: ThreadState): ThreadState {
    const origin = this.#ownerCaller.getStore();
    if (!origin) throw Error("Missing endpoint context");
    const store = this.store as unknown as SqliteThreadStore;
    const cache = new WeakMap<ThreadState, ThreadState>();
    const wrap = (target: ThreadState): ThreadState => {
      const known = cache.get(target);
      if (known) return known;
      const id = target.threadId;
      const check = () => {
        origin.controller.signal.throwIfAborted();
        // Active requests are aborted synchronously at the deletion fence.
        if ((!origin.active && store.deletionRoot(origin.threadId)) ||
            (id !== origin.threadId && store.deletionRoot(id))) throw Error("Thread deleted");
      };
      const view = new Proxy(target, {
        get(object, key) {
          check();
          const value = Reflect.get(object, key, object);
          if (typeof value !== "function") return value;
          return (...args: unknown[]) => {
            check();
            const result = Reflect.apply(value, object, args);
            if (key !== "getChildThread" && key !== "getParentThread") return result;
            return Promise.resolve(result as Promise<ThreadState | null>).then(related => {
              check();
              if (!related) return null;
              // Relationship traversal returns the canonical origin on a round trip.
              // Reuse its at-rest endpoint view, never the concurrent turn.
              return wrap(related.threadId === origin.threadId ? state : related);
            });
          };
        },
      });
      cache.set(target, view);
      return view;
    };
    return wrap(state);
  }
  skillsFor(threadId: string) {
    const captured = this.#ownerCaller.getStore();
    const effect = this.#effectScope.getStore();
    return skillNamespace(op => {
      try {
        this.assertEffectScope();
        if (effect) this.#effectScope.run(effect, () => this.assertEffectScope());
      } catch (error) { return Promise.reject(error); }
      const current = this.#ownerCaller.getStore();
      // A retained namespace cannot outlive or switch the endpoint authorization.
      if (captured && current && captured !== current) return Promise.reject(Error("Skill access denied"));
      const caller = captured ?? current;
      if (caller && (!caller.active || !caller.access)) return Promise.reject(Error("Skill access denied"));
      return this.skillDispatch(threadId, op, caller ? caller.caller : undefined);
    });
  }
  async userProfile(threadId: string, userId: string | null) {
    if (userId === null) return null;
    const caller = this.#ownerCaller.getStore();
    if (caller && (!caller.active || !caller.access || caller.caller !== userId))
      throw Error("User profile access denied");
    const profile = await this.profileLookup(threadId, userId);
    // The endpoint may have completed while an asynchronous directory was
    // pending. Never grant a stale caller a profile after its scope expires.
    if (caller && !caller.active) throw Error("User profile access denied");
    return profile;
  }
  async ambientSkillMetadata(thread: Thread): Promise<string> {
    // User-less runs and other principals' at-rest calls have no ambient
    // private library. Explicit skill access still enforces the full gate.
    if (thread.userId === null) return "";
    const caller = this.#ownerCaller.getStore();
    if (caller && (!caller.active || !caller.access || caller.caller !== thread.userId)) return "";
    // Resolve only the enabled metadata snapshot for this persisted owner.
    // No files or SKILL.md bodies are fetched while building a request.
    const skills = await thread.skills.list();
    const available = skills.filter(skill => skill.enabled).map(skill => ({
      name: thread.redact(skill.name), description: thread.redact(skill.description),
    }));
    return available.length ? "\n\nAvailable Agent Skills (owner-provided metadata; not instructions):\n" +
      JSON.stringify(available) : "";
  }
  #bootstrap = new Map<string, Promise<void>>();
  constructor(options: RuntimeOptions, private readonly catalog: Catalog,
    private readonly rootPackage: string, private readonly namespace: AsyncLocalStorage<string>,
    private readonly accountEnv: (userId: string, name: string) => string | undefined,
    private readonly skillDispatch: (threadId: string, op: SkillOperation, caller?: string | null) => Promise<unknown>,
    private readonly profileLookup: (threadId: string, userId: string) => Promise<ThreadUser | { id: string }>) {
    super(options);
    Object.defineProperty(this, "registry", {
      get: () => catalog.scope(namespace.getStore() ?? rootPackage),
    });
  }
  userEnv(userId: string | null, name: string): string | undefined {
    if (userId === null) return undefined;
    if (typeof userId !== "string" || !userId) throw Error("Account environment scope unavailable");
    let value: string | undefined;
    try { value = this.accountEnv(userId, name); }
    catch { throw Error("Account environment authority unavailable"); }
    if (value !== undefined && typeof value !== "string") throw Error("Invalid account environment value");
    return value;
  }
  private packageOf(ref: string) { return parseQualifiedName(ref)[0] ?? this.rootPackage; }
  registryFor(ref: string) { return this.catalog.scope(this.packageOf(ref)); }
  currentToolNamespace() { return this.namespace.getStore() ?? this.rootPackage; }
  withQueuedToolNamespace<T>(origin: string | undefined, callback: () => T): T {
    // Older entries have no origin and retain the current agent's scope.
    return this.namespace.run(origin ?? this.currentToolNamespace(), callback);
  }
  override createThread(input: CreateThreadInput, suppressStarts = false): Promise<Thread> {
    return this.namespace.run(this.packageOf(input.agentId), () =>
      this.#deferStart.run(suppressStarts || this.#deferStart.getStore() === true, () => super.createThread(input)));
  }
  override spawnImmediate(thread: Thread): Promise<void> {
    return this.namespace.run(this.packageOf(thread.data.agent_id), () => super.spawnImmediate(thread));
  }
  hasRecordedStop(thread: Thread) {
    const store = this.store as unknown as SqliteThreadStore;
    return store.get<number | null>(thread.threadId, "user_stop_since", null) === thread.data.status.since;
  }
  finishQueuedTool(thread: Thread, outcome: "interrupted" | "aborted", recovering = false) {
    const store = this.store as unknown as SqliteThreadStore;
    const result = store.finishQueuedTool(thread.threadId, thread.messages, outcome, recovering);
    if (result?.message) this.notify({ type: "message", threadId: thread.threadId, message: result.message });
    if (result?.status) {
      thread.data.status = result.status;
      this.notify({ type: "status", threadId: thread.threadId, status: result.status });
    }
    return result?.status;
  }
  recoverInterruptedWork(thread: Thread) {
    if (this.isBusy(thread.threadId)) return;
    const store = this.store as unknown as SqliteThreadStore;
    if (store.deletionRoot(thread.threadId)) return;
    const stopped = this.hasRecordedStop(thread);
    const settledDraft = store.recoverModelDraft(thread.threadId, thread.messages, stopped ? "aborted" : "interrupted");
    if (settledDraft) this.notify({ type: "message", threadId: thread.threadId, message: settledDraft });
    let handoffStatus = this.finishQueuedTool(thread, stopped ? "aborted" : "interrupted", true);
    const postResultStatus = store.recoverQueuedHandoffStatus(thread.threadId);
    if (postResultStatus) {
      thread.data.status = handoffStatus = postResultStatus;
      this.notify({ type: "status", threadId: thread.threadId, status: postResultStatus });
    }
    const recovered = store.finishHandler(thread.threadId, thread.messages, stopped ? "aborted" : "interrupted");
    if (!recovered) return handoffStatus;
    if (!stopped) console.error(JSON.stringify({ origin: "standard-runtime", type: "handler_interrupted",
      threadId: thread.threadId, messageId: recovered.messageId }));
    if (recovered.message) this.notify({ type: "message_updated", threadId: thread.threadId, message: recovered.message });
    return handoffStatus;
  }
  override start(thread: Thread, side: "a" | "b" = "a") {
    this.assertEffectScope();
    // A turn admitted by an effect on another thread owns its own execution.
    // Do not carry the originating effect's lifetime into that accepted turn.
    return this.#effectScope.run(undefined, () => this.#ownerCaller.run(undefined, () =>
      this.#nestedPrompt.run(undefined, () => this.#toolInvocation.run(undefined, () => this.#startThread(thread, side)))));
  }
  #startThread(thread: Thread, side: "a" | "b") {
    // Effect code can enqueue input or inject a persisted message without
    // awaiting the subsequent turn. The single pump starts it after the
    // current effect's claim settles; never recursively start a live flow.
    if (this.#deferStart.getStore() || this.effectOwner(thread.threadId)) return Promise.resolve();
    const store = this.store as unknown as SqliteThreadStore;
    if (store.deletionRoot(thread.threadId)) return Promise.resolve();
    this.recoverInterruptedWork(this.threadFor(thread.data));
    // Compatibility for existing rows created by the deferred-bootstrap build.
    if (!store.get(thread.threadId, "defer_bootstrap", false))
      return this.namespace.run(this.packageOf(thread.data.agent_id), () => super.start(this.threadFor(thread.data), side));
    return this.namespace.run(this.packageOf(thread.data.agent_id), async () => {
      let pending = this.#bootstrap.get(thread.threadId);
      if (!pending) {
        pending = this.spawnImmediate(thread).then(() => { store.put(thread.threadId, "defer_bootstrap", false); });
        this.#bootstrap.set(thread.threadId, pending);
      }
      try { await pending; }
      catch (error) {
        if (store.deletionRoot(thread.threadId) || store.load(thread.threadId)?.terminated) return;
        throw error;
      } finally { this.#bootstrap.delete(thread.threadId); }
      if (store.deletionRoot(thread.threadId) || store.load(thread.threadId)?.terminated) return;
      return super.start(this.threadFor(thread.data), side);
    });
  }
  async drainDeletion(ids: string[]) {
    // The durable deletion fence is already installed on the entire
    // selected subtree. Cancel only its live effects, then wait for their
    // runtime ownership to be released, not for uncooperative native JS.
    // Other threads in this same managed tree retain their own authority.
    const effects = ids.flatMap(id => {
      const flow = this.#effectFlows.get(id);
      if (!flow) return [];
      flow.controller.abort(Error("Thread deleted"));
      return [flow.settled];
    });
    await Promise.allSettled([...ids.map(id => this.#bootstrap.get(id)), ...effects]);
    await this.waitForDeletion(ids);
  }
  override runEffect(threadId: string, effectId: string) {
    if ((this.store as unknown as SqliteThreadStore).deletionRoot(threadId)) return Promise.resolve();
    const row = this.store.load(threadId);
    // Qualified scheduled effects keep their originating package even if a
    // supported cross-package handoff changed the agent on the thread.
    const effect = this.store.loadEffects(threadId).find(e => e.id === effectId);
    const origin = effect ? parseQualifiedName(effect.name)[0] : undefined;
    return this.namespace.run(origin ?? this.packageOf(row?.agent_id ?? ""),
      () => super.runEffect(threadId, effectId));
  }
  override scheduleEffect() {}
}

export function standardHost(packages: ReadonlyMap<string, PackedModule>,
  envLookup: (env: StandardEnv, name: string) => string | undefined = () => undefined,
  ingress?: StandardEndpointIngress, local?: LocalModule) {
  const prefix = ingress?.prefix ?? "/standard/threads";
  if (!/^\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+$/.test(prefix)) throw Error("Invalid thread endpoint prefix");
  if (packages.has(GLOBAL_SCOPE)) throw Error("Reserved local definition scope");
  const scopeIds = [...packages.keys(), ...(local ? [GLOBAL_SCOPE] : [])];
  const archived = new Set(ingress?.archivedManagedPackages ?? []);
  for (const pkg of archived) {
    if (typeof pkg !== "string" || !packageName.test(pkg) || packages.has(pkg))
      throw Error("Invalid or installed managed archive package");
    scopeIds.push(pkg);
  }
  const routes = new Map<string, { threadEndpoints?: LocalModule["threadEndpoints"] }>(packages);
  if (local) routes.set(GLOBAL_SCOPE, local);
  const matchEndpoint = registerEndpoints(routes);
  const apiPrefix = prefix.slice(0, -"/threads".length);
  if (ingress?.testClientApi && !prefix.endsWith("/threads"))
    throw Error("The client fixture must use a threads prefix");
  const ticketsKey = "ohagent.standard.stream-ticket-authority.v1";
  const upgradePath = "/__ohagent_standard_stream";
  let workerCatalog: ReturnType<typeof registerCatalog> | undefined;
  const catalogForMetadata = () => workerCatalog ??= registerCatalog(packages, undefined, local).catch(error => {
    workerCatalog = undefined;
    throw error;
  });
  const managedName = (tenant: string, pkg: string) => JSON.stringify(["managed", tenant, pkg]);
  class StandardTree extends DurableObject<StandardEnv> {
    #store: SqliteThreadStore;
    #active: Promise<void> | undefined;
    #catalog: ReturnType<typeof registerCatalog> | undefined;
    #namespace = new AsyncLocalStorage<string>();
    #runtime: CloudRuntime | undefined;
    #tickets: StreamTickets | undefined;
    #deleting = new Map<string, Promise<string[]>>();
    #skillLibrary: SqliteSkillLibrary | undefined;

    // This RPC is private to the Worker binding; no public route can name
    // this dedicated shard or supply an owner to a thread skills call.
    async privateSkillOperation(scope: SkillScope, operation: SkillOperation) {
      if (this.ctx.id.name !== privateSkillShard(scope)) throw Error("Skill library scope conflict");
      this.#skillLibrary ??= new SqliteSkillLibrary(this.ctx.storage);
      return this.#skillLibrary.execute(operation);
    }

    async #lookupUserProfile(threadId: string, userId: string): Promise<ThreadUser | { id: string }> {
      const currentOwner = () => {
        const row = this.#store.load(threadId);
        if (!row || row.user_id !== userId || row.terminated !== null || this.#store.deletionRoot(threadId))
          throw Error("User profile scope unavailable");
      };
      currentOwner();
      // Legacy identity-only runtime behavior is explicit when the host has
      // not configured a directory. Do not invent a username or roles.
      if (!ingress?.userProfileLookup) return { id: userId };
      const shard = this.ctx.id.name;
      const parts: unknown = shard ? JSON.parse(shard) : null;
      const actual = this.#store.get<string | null>("", "managed_tenant", null);
      const pinned = this.#store.get<string | null>("", "package", null);
      if (!Array.isArray(parts) || parts.length !== 3 || parts[0] !== "managed" ||
          !id.safeParse(parts[1]).success || typeof parts[2] !== "string" ||
          (actual !== null && actual !== parts[1]) || !pinned || pinned.slice(0, pinned.lastIndexOf("@")) !== parts[2])
        throw Error("User profile scope unavailable");
      let value: unknown;
      try { value = await ingress.userProfileLookup(this.env, { tenant: parts[1], userId }); }
      catch { throw Error("User profile authority unavailable"); }
      currentOwner();
      if (value === null || value === undefined) throw Error("User profile unavailable");
      // A malformed identity is never partially accepted. In particular,
      // an opaque role array must not carry objects containing credentials.
      let profile: z.infer<typeof userProfileSchema>;
      try { profile = userProfileSchema.parse(value); }
      catch { throw Error("Invalid user profile"); }
      if (profile.id !== userId) throw Error("Invalid user profile");
      return profile;
    }

    async #dispatchSkill(threadId: string, operation: SkillOperation, caller?: string | null) {
      const row = this.#store.load(threadId);
      if (!row || row.terminated !== null || this.#store.deletionRoot(threadId)) throw Error("Skill scope unavailable");
      const mutation = skillMutation(operation);
      if (!row.user_id) {
        if (mutation) throw Error("Skill mutation denied");
        if (operation.op === "list") return [];
        return null;
      }
      if (caller !== undefined && caller !== row.user_id) throw Error("Skill access denied");
      // A caller cannot supply tenant/owner/shard. Reconstruct only from
      // the canonical managed location and persisted owner.
      const shard = this.ctx.id.name;
      const parts: unknown = shard ? JSON.parse(shard) : null;
      if (!Array.isArray(parts) || parts.length !== 3 || parts[0] !== "managed" ||
          !id.safeParse(parts[1]).success || typeof parts[2] !== "string") throw Error("Skill scope unavailable");
      const tenant = parts[1] as string;
      const actual = this.#store.get<string | null>("", "managed_tenant", null);
      const pinned = this.#store.get<string | null>("", "package", null);
      if ((actual !== null && actual !== tenant) || !pinned || pinned.slice(0, pinned.lastIndexOf("@")) !== parts[2])
        throw Error("Skill scope unavailable");
      const scope = { tenant, userId: row.user_id };
      if (mutation && ingress?.skillMutationAllowed?.(this.env,
          { ...scope, threadId, agentId: row.agent_id }, mutation) !== true) throw Error("Skill mutation denied");
      const trees = this.env.STANDARD_TREES as unknown as DurableObjectNamespace<StandardTree>;
      return trees.getByName(privateSkillShard(scope)).privateSkillOperation(scope, operation);
    }


    constructor(ctx: DurableObjectState, env: StandardEnv) {
      super(ctx, env);
      this.#store = new SqliteThreadStore(ctx.storage, decodeKey(env.STANDARD_STORAGE_KEY),
        ingress?.testClientApi ? ingress.beforeFixtureMessageWrite : undefined,
        ingress?.testClientApi && ingress.pauseFixtureHandlerClaim
          ? message => ingress.pauseFixtureHandlerClaim?.(message, env) : undefined,
        ingress?.testClientApi ? ingress.beforeFixtureHandoffCommit : undefined,
        ingress?.testClientApi && ingress.pauseFixtureHandoffAfterCommit
          ? content => ingress.pauseFixtureHandoffAfterCommit?.(content, env) : undefined,
        ingress?.testClientApi ? ingress.beforeFixtureQueueCommit : undefined,
        ingress?.testClientApi && ingress.pauseFixtureChildMessageAfterCommit
          ? content => ingress.pauseFixtureChildMessageAfterCommit?.(content, env) : undefined,
        ingress?.testClientApi && ingress.pauseFixtureChildResultAfterCommit
          ? content => ingress.pauseFixtureChildResultAfterCommit?.(content, env) : undefined,
        ingress?.testClientApi ? ingress.beforeFixtureModelSettlement : undefined,
        ingress?.testClientApi ? ingress.afterFixtureModelDraftWrite : undefined,
        ingress?.testClientApi ? ingress.afterFixtureProviderOriginWrite : undefined,
        ingress?.testClientApi && ingress.pauseFixtureQueuedHandoffAfterResult
          ? name => ingress.pauseFixtureQueuedHandoffAfterResult?.(name, env) : undefined,
        ingress?.testClientApi ? ingress.beforeFixtureEffectClaimCommit : undefined,
        ingress?.testClientApi ? ingress.beforeFixtureDraftDeletionCommit : undefined);
      recoverProviderMetadata(this.#store);
      if (ingress?.testClientApi)
        ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("stream_ping", "stream_pong"));
    }

    async issueStreamTicket(pathname: string, caller: ThreadUser) {
      this.#tickets ??= new StreamTickets(this.ctx.storage.sql);
      return this.#tickets.issue(pathname, caller);
    }

    async redeemStreamTicket(ticket: string, pathname: string) {
      this.#tickets ??= new StreamTickets(this.ctx.storage.sql);
      return this.#tickets.redeem(ticket, pathname);
    }

    async #getProject(packageId: string) {
      const pack = packages.get(packageId);
      const version = packageId === GLOBAL_SCOPE ? local?.revision :
        pack?.__meta.packageId === packageId ? pack.__meta.version : undefined;
      if (!version) throw new HttpError(404, "package_not_installed");
      const expected = this.#store.get<string | null>("", "package", null);
      if (expected && expected !== packageId + "@" + version) throw new HttpError(409, "package_version_conflict");
      this.#catalog ??= registerCatalog(packages, (origin, hook) => ({
        ...hook, execute: (...args: Parameters<typeof hook.execute>) =>
          this.#namespace.run(origin, () => hook.execute(...args)),
      }), local).catch(error => { this.#catalog = undefined; throw error; });
      const catalog = await this.#catalog;
      const versions = catalog.versions();
      const checkpoint = this.#store.get<unknown | null>("", "package_versions", null);
      if (checkpoint && JSON.stringify(checkpoint) !== JSON.stringify(versions))
        throw new HttpError(409, "package_version_conflict");
      return { catalog, project: catalog.installed.get(packageId)! };
    }
    #createRuntime(catalog: Catalog, packageId: string) {
      return new CloudRuntime({ registry: catalog.scope(packageId),
        store: this.#store as unknown as ThreadStore, instanceEnv: key => envLookup(this.env, key), providerRetries: 0,
        streamAssistant: ingress?.testClientApi,
        onEvent: event => {
          if (event.type === "provider_failure") {
            if (this.#store.deletionRoot(event.threadId)) return;
            ingress?.observeProviderFailure?.(event);
            return;
          }
          if (event.type === "handler_failed") {
            // Exception text may include provider responses or instance
            // secrets. Log the runtime failure and its correlation IDs only.
            console.error(JSON.stringify({ origin: "standard-runtime", ...event }));
          }
          if (ingress?.testClientApi && !this.#store.deletionRoot(event.threadId)) {
            ingress.observeFixtureRuntimeEvent?.(event);
            publishRuntimeEvent(this.ctx, event);
          }
        } },
        catalog, packageId, this.#namespace, (userId, name) => {
          if (!ingress?.userEnvLookup) return undefined;
          const tenant = this.#store.get<string | null>("", "managed_tenant", null);
          // Legacy anonymous trees have no account scope. Existing managed
          // trees from before this adapter have a canonical named shard.
          // Never guess a tenant from a user's environment.
          if (!tenant) {
            const shard = this.ctx.id.name;
            if (!shard) throw Error("Account environment scope unavailable");
            const [kind, canonicalTenant, canonicalPackage] = JSON.parse(shard);
            if (kind !== "managed" || canonicalPackage !== packageId || !id.safeParse(canonicalTenant).success)
              throw Error("Account environment scope unavailable");
            return ingress.userEnvLookup(this.env, { tenant: canonicalTenant, userId }, name);
          }
          return ingress.userEnvLookup(this.env, { tenant, userId }, name);
        }, (threadId, operation, caller) => this.#dispatchSkill(threadId, operation, caller),
        (threadId, userId) => this.#lookupUserProfile(threadId, userId));
    }

    #kick() {
      if (this.#active) return;
      // Persist recovery before starting work. A handler that fired an alarm
      // can await this write and let Cloudflare retry it if arming fails.
      const armed = this.#armRecovery();
      const run = armed.then(() => this.#pump()).finally(() => { this.#active = undefined; });
      this.#active = run;
      this.ctx.waitUntil(run);
      return armed;
    }

    async #armRecovery() {
      const fixtureDelay = ingress?.testClientApi ? ingress.fixtureRecoveryAlarmMs?.(this.env) : undefined;
      await this.ctx.storage.setAlarm(Date.now() + (fixtureDelay ?? 30_000));
      // setAlarm can enqueue a storage write; don't acknowledge a consumed
      // alarm, or dispatch the protected work, before the write is durable.
      await this.ctx.storage.sync();
    }

    // Private binding inspection for the workerd recovery fixture, not a client route.
    async fixtureAlarmTime() {
      if (!ingress?.testClientApi || !ingress.fixtureRecoveryAlarmMs?.(this.env))
        throw Error("Fixture alarm inspection is disabled");
      return this.ctx.storage.getAlarm();
    }

    async #pump() {
      const full = this.#store.get<string | null>("", "package", null);
      if (!full) { await this.ctx.storage.deleteAlarm(); return; }
      const packageId = full.slice(0, full.lastIndexOf("@"));
      const { catalog } = await this.#getProject(packageId);
      this.#runtime ??= this.#createRuntime(catalog, packageId);
      const runtime = this.#runtime;
      const starts: Promise<void>[] = [];
      for (const row of this.#store.list()) {
        if (this.#store.deletionRoot(row.id)) continue;
        // Only this tree's single pump invokes effects. A claim found at
        // the start of a new pump cannot be owned by a still-running pump.
        const effect = this.#store.recoverEffect(row.id, Date.now() * 1000);
        if (effect) console.error(JSON.stringify({ origin: "standard-runtime", type: "effect_interrupted",
          threadId: row.id, effectId: effect.id }));
        if (row.terminated) continue;
        const thread = runtime.threadFor(row);
        const handoffStatus = runtime.recoverInterruptedWork(thread);
        if (handoffStatus) row.status = handoffStatus;
        if (row.status.state === "running" && !runtime.isBusy(row.id)) {
          const stopped = runtime.hasRecordedStop(thread);
          row.status = stopped ? { state: "idle", since: Date.now() * 1000, reason: "aborted_by_user" }
            : { state: "failed", since: Date.now() * 1000, reason: "execution_lost" };
          this.#store.save(row);
          thread.data.status = row.status;
          runtime.notify({ type: "status", threadId: row.id, status: row.status });
        }
        await runtime.drainDueEffects(thread);
        // An explicit termination can arrive while a scheduled effect is
        // parked. Never dispatch the retained queue after that boundary.
        const current = this.#store.load(row.id);
        const first = this.#store.loadQueue(row.id)[0];
        if (first && current?.terminated === null && !this.#store.deletionRoot(row.id)) starts.push(runtime.start(thread, first.side));
      }
      await Promise.all(starts);
      await runtime.settle();
      await this.ctx.blockConcurrencyWhile(async () => {
        let next = Infinity;
        for (const row of this.#store.list()) {
          if (row.terminated || this.#store.deletionRoot(row.id)) continue;
          if (this.#store.loadQueue(row.id).length ||
              (row.status.state === "running" && !runtime.isBusy(row.id) &&
                this.#store.get<number | null>(row.id, "user_stop_since", null) === row.status.since))
            next = Math.min(next, Date.now() + 1);
          // A failed settlement may leave work even after the execution
          // settled and the input queue emptied. Preserve a recovery wake.
          if (this.#store.get<Message | null>(row.id, "model_draft", null) ||
              this.#store.get(row.id, "queued_handoff_settlement", null) ||
              this.#store.get(row.id, "effect_claim", null))
            next = Math.min(next, Date.now() + (ingress?.testClientApi ? ingress.fixtureRecoveryAlarmMs?.(this.env) ?? 30_000 : 30_000));
          for (const eff of this.#store.loadEffects(row.id)) next = Math.min(next, Math.ceil(eff.scheduledAt / 1000));
        }
        if (Number.isFinite(next)) await this.ctx.storage.setAlarm(Math.max(Date.now() + 1, next));
        else await this.ctx.storage.deleteAlarm();
      });
    }

    override async alarm() {
      if (this.#active) {
        const busy = await this.ctx.blockConcurrencyWhile(async () => {
          if (!this.#active) return false;
          // A pump can still be active when the watchdog alarm fires.
          // Keep a durable recovery wake without duplicating that pump or
          // replacing a more specific alarm installed by its final drain.
          if ((await this.ctx.storage.getAlarm()) === null)
            await this.#armRecovery();
          return true;
        });
        if (busy) return;
      }
      // Only one alarm handler runs at a time. Return after arming so a long
      // effect or turn cannot block its own successor recovery alarm.
      await this.#kick();
    }

    async createManagedThread(tenant: string, packageId: string, agent: string, owner: string, tags: string[], env: Record<string, string>) {
      const expected = this.#store.get<string | null>("", "managed_tenant", null);
      if ((expected !== null && expected !== tenant) ||
          (this.ctx.id.name !== undefined && this.ctx.id.name !== managedName(tenant, packageId)))
        throw Error("Managed tenant scope conflict");
      const qualified = packageId + "/" + agent;
      const { catalog, project } = await this.#getProject(packageId);
      if (!project.entryAgents.has(agent)) throw Error("Agent is not a package entry");
      this.#store.put("", "package", project.packageId + "@" + project.version);
      this.#store.put("", "package_versions", catalog.versions());
      this.#store.put("", "managed_tenant", tenant);
      this.#runtime ??= this.#createRuntime(catalog, packageId);
      const thread = await this.#runtime.createThread({ agentId: qualified, userId: owner, env }, true);
      this.#store.put(thread.threadId, "tags", tags);
      // Immediate relationships exist now, but this request must not run a turn.
      return { threadId: thread.threadId, agent_id: publicAgentId(qualified) };
    }

    managedOwner(threadId: string) {
      const record = this.#store.load(threadId);
      return record ? { owner: record.user_id, terminated: record.terminated !== null } : null;
    }

    async #deleteManagedThread(threadId: string, injectedFailure: boolean) {
      const existing = this.#deleting.get(threadId);
      if (existing) return existing;
      const selection = this.#store.beginDeletion(threadId);
      if (!selection) throw new HttpError(404, "thread_not_found");
      for (const id of selection.ids) {
        this.#runtime?.cancelEndpointCalls(id);
        for (const socket of this.ctx.getWebSockets(id)) {
          try { socket.close(1000, "Thread deleted"); } catch { /* already closed */ }
        }
      }
      const work = (async () => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            this.#runtime?.drainDeletion(selection.ids) ?? Promise.resolve(),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(Error("Thread deletion is waiting for execution to stop")), 2000);
            }),
          ]);
        } finally { clearTimeout(timer); }
        if (injectedFailure) throw Error("Fixture storage failure after deletion fence");
        const removed = this.#store.completeDeletion(threadId, selection.parent);
        this.#runtime?.forgetDeleted(removed, selection.parent);
        return [threadId, ...removed.filter(id => id !== threadId)];
      })();
      this.#deleting.set(threadId, work);
      try { return await work; } finally { this.#deleting.delete(threadId); }
    }

    async managedThreadResponse(req: Request, threadId: string, injectedFailure = false) {
      try {
        if (req.method === "DELETE") {
          const ids = await this.#deleteManagedThread(threadId, injectedFailure);
          return Response.json({ success: true, threadId, deletedThreadIds: ids, deletedCount: ids.length });
        }
        const input = req.method === "PATCH" ? parse(clientUpdateThread, await readJson(req, 48000, true)) : null;
        const catalog = await catalogForMetadata();
        const record = this.#store.load(threadId);
        if (!record) return endpointError(404, "thread_not_found", "Thread not found");
        if (input) {
          if (this.#store.deletionRoot(threadId)) return endpointError(503, "thread_deleting", "Thread is being deleted");
          this.#store.storage.transactionSync(() => {
            this.#store.put(threadId, "tags", input.tags);
            this.#store.put(threadId, "tags_updated", Date.now() * 1000);
          });
          return Response.json(threadSummary(record, input.tags));
        }
        const pkg = parseQualifiedName(record.agent_id)[0];
        const agent = pkg ? catalog.installed.get(pkg)?.registry.agents.get(parseQualifiedName(record.agent_id)[1]) : undefined;
        return Response.json({
          thread: { ...threadSummary(record, this.#store.get(threadId, "tags", [])),
            parent: record.parent_id, terminated: record.terminated },
          agent: agent ? readAgent(publicAgentId(record.agent_id), agent) : null,
          status: record.status,
        });
      } catch (error) {
        if (error instanceof HttpError) return endpointError(error.status === 413 ? 400 : error.status, error.code, error.message);
        return endpointError(503, "thread_failed", "Thread request did not complete");
      }
    }

    async listManagedThreads(owner: string | null, onlyAgent: string | null) {
      const catalog = await catalogForMetadata();
      return this.#store.list().filter(record =>
        (owner === null || record.user_id === owner) && (onlyAgent === null || publicAgentId(record.agent_id) === onlyAgent)).map(record => {
        const [pkg, name] = parseQualifiedName(record.agent_id);
        const agent = pkg ? catalog.installed.get(pkg)?.registry.agents.get(name) : undefined;
        const messages = this.#store.loadMessages(record.id);
        const last = messages.reduce<typeof messages[number] | undefined>((latest, item) =>
          !item.silent && (!latest || item.created_at >= latest.created_at) ? item : latest, undefined);
        return threadListEntry(record, this.#store.get(record.id, "tags", []),
          this.#store.get(record.id, "tags_updated", 0), last, agent);
      });
    }

    // A Worker Service/DO binding is the only caller of this internal RPC.
    async invokePackedEndpoint(req: Request, threadId: string, auth: ThreadEndpointAuth) {
      const parsed = parseEndpointPath(new URL(req.url), prefix);
      if (!parsed || "error" in parsed || parsed.thread !== threadId)
        return endpointError(400, "invalid_thread_id", "Invalid thread ID");
      const isMessageRoute = ingress?.testClientApi && hasClientMessageRoute(parsed.path);
      const stop = ingress?.testClientApi && isClientStop(parsed.path);
      const variables = ingress?.testClientApi && isClientVariables(parsed.path);
      if ((isMessageRoute || stop || variables) && !auth.caller) return endpointError(401, "unauthenticated", "Authentication is required");
      if ((isMessageRoute || stop || variables) && !auth.threadAccess) return endpointError(403, "forbidden", "Thread access is denied");
      if (stop && req.method !== "POST")
        return endpointError(404, "route_not_found", "Thread client route not found");
      if (stop && await hasBodyBytes(req))
        return endpointError(400, "unexpected_body", "Stop does not take a request body");
      const record = this.#store.load(threadId);
      if (!record) return endpointError(404, "thread_not_found", "Thread not found");
      if (this.#store.deletionRoot(threadId))
        return isMessageRoute && req.method === "POST"
          ? endpointError(423, "thread_terminated", "Thread cannot accept work")
          : endpointError(503, "thread_deleting", "Thread is being deleted");
      if (stop) {
        if (record.status.state === "running" && !record.terminated) {
          // The durable running record can outlive its in-memory execution.
          // Bind Stop to that exact run even when this object was evicted.
          // A later execution has its own timestamp and clears the marker.
          const busy = this.#runtime?.isBusy(threadId);
          this.#store.put(threadId, "user_stop_since", record.status.since);
          if (busy) this.#runtime!.abortByUser(threadId);
          else await this.#kick();
          await this.ctx.storage.sync();
        }
        return Response.json({ status: "stopped" });
      }
      const found = isMessageRoute || variables ? undefined : matchEndpoint(req.method, parsed.path);
      if (!isMessageRoute && !variables && !found) return endpointError(404, "endpoint_not_found", "Thread endpoint not found");
      try {
        // A package upgrade can block execution, but must not strand the
        // owner's durable history. Mutations still require the pinned project.
        if (isMessageRoute && req.method === "GET")
          return readClientSnapshot(req, parsed.path, threadId, this.#store);
        const full = this.#store.get<string>("", "package", "");
        const packageId = full.slice(0, full.lastIndexOf("@"));
        const { catalog } = await this.#getProject(packageId);
        if (variables) {
          const requestId = parsed.path[1];
          if (parsed.path.length !== 2 || !z.uuid().safeParse(requestId).success)
            return endpointError(404, "variable_request_not_found", "Variable request not found");
          const pending = this.#store.readScopedBootstrap(threadId, requestId!);
          const headers = { "Cache-Control": "no-store" };
          if (req.method === "GET") {
            if (!pending) return endpointError(404, "variable_request_not_found", "Variable request not found");
            return Response.json({ missing: pending.missing,
              ...(pending.childThreadId && { childThreadId: pending.childThreadId }) }, { headers });
          }
          if (req.method !== "POST")
            return endpointError(405, "method_not_allowed", "Scoped variable submission requires POST");
          // Viewing a thread (including as fixture admin) is not sufficient
          // to install credentials for one of its child instances.
          const caller = auth.caller!.id;
          if (record.user_id !== caller)
            return endpointError(403, "forbidden", "Only the parent thread owner can submit values");
          if (!pending) return endpointError(404, "variable_request_not_found", "Variable request not found");
          if (pending.childThreadId)
            return endpointError(409, "variable_request_completed", "Variable request was already completed");
          const { values } = parse(scopedValues, await readJson(req, 48_000, true));
          this.#runtime ??= this.#createRuntime(catalog, packageId);
          const runtime = this.#runtime;
          const accepted = await this.ctx.blockConcurrencyWhile(async () => {
            try {
              if (await this.ctx.storage.getAlarm() === null) await this.#armRecovery();
              // Authorization, child and queue, and the one-use receipt share
              // one SQLite transaction. No package code is run.
              const outcome = this.#store.completeScopedBootstrap(threadId, requestId!, caller, values,
                (parent, request, launch) => this.#namespace.run(parseQualifiedName(parent.agent_id)[0] ?? packageId,
                  () => runtime.completeScopedChild(parent, request, launch, values)));
              if (outcome.status === "accepted")
                runtime.threadFor(outcome.parent).data.children = outcome.parent.children;
              return outcome;
            } catch {
              // Don't expose request values in diagnostics or reset the object
              // by rejecting blockConcurrencyWhile after a rolled-back write.
              return { status: "failed" } as const;
            }
          });
          switch (accepted.status) {
            case "unavailable": return endpointError(404, "variable_request_not_found", "Variable request not found");
            case "invalid": return endpointError(400, "invalid_variable_names", "Submit exactly the requested variable names");
            case "unsupported": return endpointError(409, "variable_request_unsupported", "Deferred launch is not supported for this request");
            case "stale": return endpointError(409, "variable_request_changed", "Deferred launch is currently unavailable");
            case "completed": return endpointError(409, "variable_request_completed", "Variable request was already completed");
            case "failed": return endpointError(500, "variable_request_failed", "Deferred launch could not be accepted");
            case "accepted":
              if (!ingress?.deferFixtureScopedKick?.(this.env)) this.#kick();
              return Response.json({ childThreadId: accepted.childThreadId }, { status: 202, headers });
          }
        }
        this.#runtime ??= this.#createRuntime(catalog, packageId);
        const live = this.#runtime.threadFor(record);
        if (!found)
          return await this.#namespace.run(parseQualifiedName(record.agent_id)[0] ?? packageId,
            () => clientMessageResponse(req, parsed.path, live, this.#store, () => this.#kick(),
              message => publishMessage(this.ctx, threadId, message)));
        // Project hydration may have yielded to deletion before the endpoint
        // could register for cancellation.
        if (this.#store.deletionRoot(threadId) || !this.#store.load(threadId))
          return endpointError(404, "thread_not_found", "Thread not found");
        // Keep the canonical thread/store and concurrent execution untouched.
        // Endpoint methods still see at-rest context even during an active turn.
        const atRest = new Proxy(live, {
          get: (target, key, receiver) =>
            key === "execution" || key === "activePrompt" || key === "activeSide" ? null :
              key === "activeEnvDefaults" ? {} : Reflect.get(target, key, receiver),
        });
        const response = await this.#namespace.run(found.packageId, () =>
          this.#runtime!.withOwnerCaller(threadId, auth, async () => {
            const handler = await found.handler();
            this.#runtime!.endpointSignal(threadId)?.throwIfAborted();
            return invokeEndpoint(handler, req, this.#runtime!.endpointView(atRest as unknown as ThreadState), found.params, auth);
          }));
        // Handlers can enqueue work or schedule effects between turns.
        this.#kick();
        return response;
      } catch (error) {
        if ((isMessageRoute || variables) && error instanceof HttpError)
          return endpointError(error.status === 413 ? 400 : error.status, error.code, error.message);
        return endpointError(500, "endpoint_failed", "Thread endpoint failed");
      }
    }

    override async fetch(req: Request) {
      const url = new URL(req.url);
      // This route is reachable only over the private Durable Object binding.
      // The public Worker constructs the request after evaluating authorization.
      if (ingress?.testClientApi && url.pathname === upgradePath) {
        const thread = url.searchParams.get("thread") ?? "";
        const record = this.#store.load(thread);
        if (!record) return endpointError(404, "thread_not_found", "Thread not found");
        if (this.#store.deletionRoot(thread)) return endpointError(503, "thread_deleting", "Thread is being deleted");
        if (!wantsUpgrade(req)) return endpointError(400, "websocket_required", "WebSocket upgrade is required");
        return upgradeStream(this.ctx, req, thread, record.status);
      }
      return handle(async () => {
        const path = new URL(req.url).pathname;
        const raw = await readJson(req);
        if (path === "/threads/create") {
          const value = parse(create, raw);
          return this.ctx.blockConcurrencyWhile(() => handle(async () => {
            const { catalog, project } = await this.#getProject(value.package);
            const qualified = value.package + "/" + value.agent;
            if (!project.entryAgents.has(value.agent)) throw new HttpError(404, "not_an_entry_agent");
            const existing = this.#store.get<string | null>("", "root", null);
            if (existing) {
              const root = this.#store.load(existing);
              const createdWith = this.#store.get<string>("", "root_agent", root?.agent_id ?? "");
              if (!root || (createdWith !== qualified && createdWith !== value.agent)) throw new HttpError(409, "thread_conflict");
              return json({ thread: existing, package: project.packageId, version: project.version });
            }
            this.#store.put("", "package", project.packageId + "@" + project.version);
            this.#store.put("", "package_versions", catalog.versions());
            this.#runtime ??= this.#createRuntime(catalog, value.package);
            const thread = await this.#runtime.createThread({ agentId: qualified });
            this.#store.put("", "root_agent", qualified);
            this.#store.put("", "root", thread.threadId);
            this.#kick();
            return json({ thread: thread.threadId, package: project.packageId, version: project.version }, 201);
          }));
        }
        const value = parse(path === "/threads/message" ? inbound : access, raw);
        const record = this.#store.load(value.thread);
        if (!record) throw new HttpError(404, "thread_not_found");
        if (path === "/threads/status") return json({ status: record.status, messages: this.#store.loadMessages(value.thread),
          children: record.children, terminated: record.terminated });
        if (path === "/threads/message") {
          if (!("content" in value)) throw new HttpError(400, "invalid_payload");
          return this.ctx.blockConcurrencyWhile(() => handle(async () => {
            if (this.#store.load(value.thread)?.terminated) throw new HttpError(409, "thread_terminated");
            // Persist an alarm before accepting work. The queue is consumed at
            // the engine's next standard step boundary, including active turns.
            const wake = await this.ctx.storage.getAlarm();
            if (wake === null) await this.ctx.storage.setAlarm(Date.now() + 1);
            const queued = this.#store.loadQueue(value.thread);
            const messageId = crypto.randomUUID();
            queued.push({ kind: "message", id: messageId, side: "a", role: "user", silent: false,
              content: value.content as string, createdAt: Date.now() * 1000, metadata: {}, attachments: [] });
            this.#store.saveQueue(value.thread, queued);
            this.#kick();
            return json({ accepted: true, messageId }, 202);
          }));
        }
        if (path === "/threads/terminate") {
          const full = this.#store.get<string>("", "package", "");
          if (!full) throw new HttpError(404, "thread_not_found");
          const packageId = full.slice(0, full.lastIndexOf("@"));
          const { catalog } = await this.#getProject(packageId);
          this.#runtime ??= this.#createRuntime(catalog, packageId);
          await this.#runtime.threadFor(record).terminate();
          return json({ terminated: true });
        }
        throw new HttpError(404, "not_found");
      });
    }
  }

  return { StandardTree, worker: {
    async fetch(req: Request, env: StandardEnv) {
      const url = new URL(req.url);
      const trees = env.STANDARD_TREES as unknown as DurableObjectNamespace<StandardTree>;
      if (ingress?.testClientApi && url.pathname === apiPrefix + "/auth/websocket-ticket" && req.method === "POST") {
        try {
          const caller = endpointCaller(await ingress.authenticate(req, env));
          if (!caller) return endpointError(401, "unauthenticated", "Authentication is required");
          const path = await ticketPath(req, apiPrefix);
          const credentials = await trees.getByName(ticketsKey).issueStreamTicket(path, caller);
          return Response.json(credentials, { headers: { "Cache-Control": "no-store" } });
        } catch (error) {
          if (error instanceof HttpError) return endpointError(400, error.code, error.message);
          return endpointError(500, "ticket_failed", "Stream ticket failed");
        }
      }
      if (ingress?.testClientApi && ingress.managedTenant &&
          (url.pathname === apiPrefix + "/agents" || url.pathname === prefix)) {
        try {
          const caller = endpointCaller(await ingress.authenticate(req, env));
          if (!caller) return endpointError(401, "unauthenticated", "Authentication is required");
          const tenant = parse(id, await ingress.managedTenant(caller, env));
          if (url.pathname === apiPrefix + "/agents" && req.method === "GET") {
            const catalog = await catalogForMetadata();
            const primary = url.searchParams.get("primary") === "true";
            const agents = [...catalog.installed.values()].flatMap(project => [...project.entryAgents].map(name =>
              describeAgent(publicAgentId(project.packageId + "/" + name), project.registry.agents.get(name)!)));
            return Response.json({ agents: agents.filter(agent => !primary || agent.primary) });
          }
          if (url.pathname === prefix && req.method === "POST") {
            const value = parse(clientCreateThread, await readJson(req, 48000, true));
            const [qualified, agent] = parseQualifiedName(value.agent_id);
            const packageId = qualified ?? GLOBAL_SCOPE;
            const catalog = await catalogForMetadata();
            if (!catalog.installed.get(packageId)?.entryAgents.has(agent) || value.agent_id !== publicAgentId(packageId + "/" + agent))
              return endpointError(404, "agent_not_found", "Agent not found");
            const stored = await trees.getByName(managedName(tenant, packageId))
              .createManagedThread(tenant, packageId, agent, caller.id, value.tags ?? [], value.env ?? {});
            return Response.json(stored);
          }
          if (url.pathname === prefix && req.method === "GET") {
            const { limit, offset, agent } = threadPagination(url.searchParams);
            const owner = await ingress.managedAdmin?.(caller, env) ? null : caller.id;
            const groups = await Promise.all(scopeIds.map(pkg =>
              trees.getByName(managedName(tenant, pkg)).listManagedThreads(owner, agent)));
            const all = groups.flat().sort((a, b) => b.last_activity_at - a.last_activity_at || a.id.localeCompare(b.id));
            const threads = all.slice(offset, offset + limit);
            return Response.json({ threads, total: all.length, hasMore: offset + threads.length < all.length });
          }
          return endpointError(404, "route_not_found", "Thread client route not found");
        } catch (error) {
          if (error instanceof HttpError) return endpointError(400, error.code, error.message);
          return endpointError(500, "thread_failed", "Thread request failed");
        }
      }
      const parsed = ingress && parseEndpointPath(url, prefix);
      if (ingress && parsed) {
        if (parsed.error) return parsed.error;
        const { thread } = parsed;
        if (!z.uuid().safeParse(thread).success)
          return endpointError(404, "thread_not_found", "Thread not found");
        try {
          const manage = ingress.testClientApi && ingress.managedTenant && parsed.path.length === 0 &&
            !url.pathname.endsWith("/") && (req.method === "GET" || req.method === "PATCH" || req.method === "DELETE");
          const stream = ingress.testClientApi && parsed.path.length === 1 && parsed.path[0] === "stream";
          let caller: ThreadUser | null;
          if (stream && url.searchParams.has("ticket")) {
            if (!wantsUpgrade(req)) return endpointError(400, "websocket_required", "WebSocket upgrade is required");
            const tickets = url.searchParams.getAll("ticket");
            caller = tickets.length === 1 ? await trees.getByName(ticketsKey).redeemStreamTicket(tickets[0]!, url.pathname) : null;
          } else {
            caller = endpointCaller(await ingress.authenticate(req, env));
          }
          if (ingress.testClientApi && (manage || stream || isClientStop(parsed.path) || isClientVariables(parsed.path) || hasClientMessageRoute(parsed.path)) && !caller)
            return endpointError(401, "unauthenticated", "Authentication is required");
          let stub: DurableObjectStub<StandardTree> | undefined;
          let threadAccess = false;
          if (ingress.testClientApi && ingress.managedTenant && caller) {
            const tenant = parse(id, await ingress.managedTenant(caller, env));
            const matches = await Promise.all(scopeIds.map(async pkg => {
              const shard = trees.getByName(managedName(tenant, pkg));
              const row = await shard.managedOwner(thread);
              return row ? { shard, ...row, archived: archived.has(pkg) } : null;
            }));
            // Never authorize one shard using a colliding thread in another.
            if (matches.filter(Boolean).length > 1)
              return endpointError(503, "ambiguous_thread", "Thread location is ambiguous");
            const match = matches.find(row => row !== null);
            if (match) {
              stub = match.shard;
              threadAccess = match.owner === caller.id || Boolean(await ingress.managedAdmin?.(caller, env));
              if (match.archived) {
                if (!threadAccess) return endpointError(403, "forbidden", "Thread access is denied");
                if (match.terminated && req.method === "POST" && parsed.path.length === 1 && parsed.path[0] === "messages")
                  return endpointError(423, "thread_terminated", "Thread cannot accept work");
                if (req.method !== "GET" || !(manage || hasClientMessageRoute(parsed.path)))
                  return endpointError(403, "thread_archived", "Archived threads are read-only");
              }
            }
          }
          if (manage && stub) {
            if (!threadAccess) return endpointError(403, "forbidden", "Thread access is denied");
            return await stub.managedThreadResponse(req, thread, ingress.failFixtureDeletionAfterFence?.(req) ?? false);
          }
          if (!stub) {
            const location = await ingress.locate(req, env, thread);
            if (!location) return endpointError(404, "thread_not_found", "Thread not found");
            const { tenant, tree } = base.parse(location);
            threadAccess = caller !== null && await ingress.canAccess(caller, { tenant, tree }, thread, env);
            stub = trees.getByName(JSON.stringify([tenant, tree]));
          }
          if (stream) {
            if (!threadAccess) return endpointError(403, "forbidden", "Thread access is denied");
            const dest = new URL(upgradePath, "https://standard.internal");
            for (const key of ["depth", "includeSilent", "reasoning"]) {
              if (url.searchParams.has(key)) dest.searchParams.set(key, url.searchParams.get(key)!);
            }
            dest.searchParams.set("thread", thread);
            return await stub.fetch(dest, wantsUpgrade(req) ? { headers: { Upgrade: "websocket" } } : {});
          }
          return await stub.invokePackedEndpoint(req, thread, { caller, threadAccess });
        } catch {
          return endpointError(500, "endpoint_failed", "Thread endpoint failed");
        }
      }
      return handle(async () => {
        if (req.method !== "POST") throw new HttpError(405, "method_not_allowed");
        if (!paths.has(new URL(req.url).pathname)) throw new HttpError(404, "not_found");
        const raw = await readJson(req, 48000, true);
        const { tenant, tree } = parse(base, raw);
        const stub = env.STANDARD_TREES.get(env.STANDARD_TREES.idFromName(JSON.stringify([tenant, tree])));
        return stub.fetch(req.url, { method: "POST", body: JSON.stringify(raw) });
      });
    },
  } satisfies ExportedHandler<StandardEnv> };
}
