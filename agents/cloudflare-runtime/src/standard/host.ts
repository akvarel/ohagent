import { DurableObject } from "cloudflare:workers";
import { AsyncLocalStorage } from "node:async_hooks";
import { parseQualifiedName } from "@standardagents/spec";
import { Buffer } from "node:buffer";
import { z } from "zod";
import { HttpError, handle, json, parse, readJson } from "../contracts";
import { Runtime } from "./.engine/runtime.js";
import type { RuntimeOptions } from "./.engine/runtime.js";
import type { Thread } from "./.engine/thread.js";
import type { CreateThreadInput, ThreadStore } from "./.engine/store.js";
import { registerCatalog } from "./registry";
import type { PackedModule } from "./registry";
import { SqliteThreadStore } from "./store";

export interface StandardEnv {
  STANDARD_TREES: DurableObjectNamespace;
  STANDARD_STORAGE_KEY: string;
}

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/);
const base = z.object({ tenant: id, tree: id });
const create = base.extend({ package: z.string().min(1).max(200), agent: id }).strict();
const access = base.extend({ thread: z.uuid() }).strict();
const inbound = access.extend({ content: z.string().min(1).max(8192) }).strict();
const paths = new Set(["/threads/create", "/threads/message", "/threads/status", "/threads/terminate"]);

function decodeKey(value: unknown) {
  if (typeof value !== "string" || !/^[a-fA-F0-9]{64}$/.test(value)) throw Error("Invalid standard storage key");
  return Buffer.from(value, "hex");
}

type Catalog = Awaited<ReturnType<typeof registerCatalog>>;
class CloudRuntime extends Runtime {
  constructor(options: RuntimeOptions, private readonly catalog: Catalog,
    private readonly rootPackage: string, private readonly namespace: AsyncLocalStorage<string>) {
    super(options);
    Object.defineProperty(this, "registry", {
      get: () => catalog.scope(namespace.getStore() ?? rootPackage),
    });
  }
  private packageOf(ref: string) { return parseQualifiedName(ref)[0] ?? this.rootPackage; }
  registryFor(ref: string) { return this.catalog.scope(this.packageOf(ref)); }
  override createThread(input: CreateThreadInput): Promise<Thread> {
    return this.namespace.run(this.packageOf(input.agentId), () => super.createThread(input));
  }
  override start(thread: Thread, side: "a" | "b" = "a") {
    return this.namespace.run(this.packageOf(thread.data.agent_id), () => super.start(thread, side));
  }
  override runEffect(threadId: string, effectId: string) {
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
  envLookup: (env: StandardEnv, name: string) => string | undefined = () => undefined) {
  class StandardTree extends DurableObject<StandardEnv> {
    #store: SqliteThreadStore;
    #active: Promise<void> | undefined;
    #catalog: ReturnType<typeof registerCatalog> | undefined;
    #namespace = new AsyncLocalStorage<string>();
    #runtime: CloudRuntime | undefined;

    constructor(ctx: DurableObjectState, env: StandardEnv) {
      super(ctx, env);
      this.#store = new SqliteThreadStore(ctx.storage, decodeKey(env.STANDARD_STORAGE_KEY));
    }

    async #getProject(packageId: string) {
      const pack = packages.get(packageId);
      if (!pack || pack.__meta.packageId !== packageId) throw new HttpError(404, "package_not_installed");
      const expected = this.#store.get<string | null>("", "package", null);
      if (expected && expected !== packageId + "@" + pack.__meta.version) throw new HttpError(409, "package_version_conflict");
      this.#catalog ??= registerCatalog(packages, (origin, hook) => ({
        ...hook, execute: (...args: Parameters<typeof hook.execute>) =>
          this.#namespace.run(origin, () => hook.execute(...args)),
      })).catch(error => { this.#catalog = undefined; throw error; });
      const catalog = await this.#catalog;
      const versions = catalog.versions();
      const checkpoint = this.#store.get<unknown | null>("", "package_versions", null);
      if (checkpoint && JSON.stringify(checkpoint) !== JSON.stringify(versions))
        throw new HttpError(409, "package_version_conflict");
      return { catalog, project: catalog.installed.get(packageId)! };
    }
    #createRuntime(catalog: Catalog, packageId: string) {
      return new CloudRuntime({ registry: catalog.scope(packageId),
        store: this.#store as unknown as ThreadStore, instanceEnv: key => envLookup(this.env, key), providerRetries: 0 },
        catalog, packageId, this.#namespace);
    }

    #kick() {
      if (this.#active) return;
      const run = this.#pump().finally(() => { this.#active = undefined; });
      this.#active = run;
      this.ctx.waitUntil(run);
    }

    async #pump() {
      // Make sure eviction or a process crash cannot silently leave the tree
      // without a wake. Ambiguous steps are not reported as successful.
      await this.ctx.storage.setAlarm(Date.now() + 30_000);
      const full = this.#store.get<string | null>("", "package", null);
      if (!full) { await this.ctx.storage.deleteAlarm(); return; }
      const packageId = full.slice(0, full.lastIndexOf("@"));
      const { catalog } = await this.#getProject(packageId);
      this.#runtime ??= this.#createRuntime(catalog, packageId);
      const runtime = this.#runtime;
      for (const row of this.#store.list()) {
        if (row.terminated) continue;
        if (row.status.state === "running" && !runtime.isBusy(row.id)) {
          row.status = { state: "failed", since: Date.now() * 1000, reason: "execution_lost" };
          this.#store.save(row);
        }
        const thread = runtime.threadFor(row);
        await runtime.drainDueEffects(thread);
        const first = this.#store.loadQueue(row.id)[0];
        if (first) await runtime.start(thread, first.side);
      }
      await runtime.settle();
      await this.ctx.blockConcurrencyWhile(async () => {
        let next = Infinity;
        for (const row of this.#store.list()) {
          if (row.terminated) continue;
          if (this.#store.loadQueue(row.id).length) next = Math.min(next, Date.now() + 1);
          for (const eff of this.#store.loadEffects(row.id)) next = Math.min(next, Math.ceil(eff.scheduledAt / 1000));
        }
        if (Number.isFinite(next)) await this.ctx.storage.setAlarm(Math.max(Date.now() + 1, next));
        else await this.ctx.storage.deleteAlarm();
      });
    }

    override async alarm() {
      this.#kick();
      await this.#active;
    }

    override async fetch(req: Request) {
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
