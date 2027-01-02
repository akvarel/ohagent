import { toolResultParents } from "./message-lineage";
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { Buffer } from "node:buffer";
import type { Message, ProviderToolCallPart, ScheduledEffect } from "@standardagents/spec";
import type { CreateThreadInput, QueueEntry, QueuedMessage, QueuedTool, ThreadRecord } from "./.engine/store.js";
import { SqliteThreadFiles } from "./files";
import type { ScopedFileBinding } from "./scoped-attachments";

const DOCUMENT_PART_BYTES = 256 * 1024;

export type DeferredScopedLaunch = {
  agent: string;
  name: string;
  nameProperty?: string;
  args: Record<string, unknown>;
  content: string;
  files?: ScopedFileBinding[];
};
export type ScopedBootstrapRequest = {
  id: string;
  parentAgent: string;
  side: "a" | "b";
  relationship: string;
  missing: string[];
  expiresAt: number;
  sealedLaunch?: string;
  childThreadId?: string;
};
type EffectClaim = { id: string; name: string; scheduledAt: number; claimedAt: number };
type EffectOutcome = "completed" | "failed" | "interrupted";
type EffectReceipt = EffectClaim & { outcome: EffectOutcome; settledAt: number };
const effectClaimKind = "effect_claim";
const effectReceiptsKind = "effect_receipts";
const effectReceiptLimit = 64;
type QueuedToolClaim = { id: string; name: string; side: "a" | "b"; draftId: string;
  handoff?: { target: string; content: string; sourceSince?: number } };
type QueuedHandoffSettlement = { target: string; sourceSince: number; claimId: string };
const queuedHandoffSettlementKind = "queued_handoff_settlement";
type ProviderOriginRecord = { fingerprint: string; snapshot: string; sealedExtensions?: string };
type ProviderExtensions = Array<Record<string, unknown> | null>;
function providerExtensionsAad(thread: string, message: string, origin: ProviderOriginRecord) {
  return ["provider-extensions-v1", thread, message, origin.fingerprint, origin.snapshot];
}

const scopedBootstrapKind = "scoped_bootstrap_requests";
function scopedLaunchAad(parent: string, request: ScopedBootstrapRequest) {
  return ["deferred-scoped-launch-v1", parent, request.id, request.parentAgent, request.side,
    request.relationship, request.expiresAt, request.missing];
}

export class SqliteThreadStore {
  readonly sql;
  constructor(readonly storage: DurableObjectStorage, private readonly key: Buffer,
    private readonly beforeFixtureMessageWrite?: (messages: readonly Message[]) => void,
    readonly pauseFixtureHandlerClaim?: (message: Message) => Promise<void> | undefined,
    private readonly beforeFixtureHandoffCommit?: (content: string) => void,
    readonly pauseFixtureHandoffAfterCommit?: (content: string) => Promise<void> | undefined,
    private readonly beforeFixtureQueueCommit?: (content: string) => void,
    readonly pauseFixtureChildMessageAfterCommit?: (content: string) => Promise<void> | undefined,
    readonly pauseFixtureChildResultAfterCommit?: (content: string) => Promise<void> | undefined,
    private readonly beforeFixtureModelSettlement?: (message: Message) => void,
    private readonly afterFixtureModelDraftWrite?: (draft: Message, messages: readonly Message[]) => void,
    private readonly afterFixtureProviderOriginWrite?: (message: Message) => void,
    readonly pauseFixtureQueuedHandoffAfterResult?: (name: string) => Promise<void> | undefined,
    private readonly beforeFixtureEffectClaimCommit?: (effect: ScheduledEffect) => void,
    private readonly beforeFixtureDraftDeletionCommit?: (draft: Message, messages: readonly Message[]) => void) {
    this.sql = storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS sa_documents(id TEXT, kind TEXT, payload TEXT NOT NULL, PRIMARY KEY(id,kind))");
    this.sql.exec("CREATE TABLE IF NOT EXISTS sa_document_parts(id TEXT, kind TEXT, part INT, data BLOB NOT NULL, PRIMARY KEY(id,kind,part))");
    this.sql.exec("CREATE TABLE IF NOT EXISTS sa_files(id TEXT, path TEXT, record TEXT NOT NULL, PRIMARY KEY(id,path))");
    this.sql.exec("CREATE TABLE IF NOT EXISTS sa_deletion_fence(id TEXT PRIMARY KEY, root TEXT NOT NULL)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS sa_deletion_root ON sa_deletion_fence(root)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS sa_file_parts(id TEXT,path TEXT,part INT,data BLOB NOT NULL,PRIMARY KEY(id,path,part))");
  }
  get<T>(id: string, kind: string, fallback: T): T {
    const row = this.sql.exec<{ payload: string }>("SELECT payload FROM sa_documents WHERE id=? AND kind=?", id, kind).toArray()[0];
    if (!row) return fallback;
    if (row.payload !== "chunks") return JSON.parse(row.payload) as T;
    // A missing part inside a string can leave perfectly valid JSON. Check
    // the writer's layout before handing a shortened document to the engine.
    const decoder = new TextDecoder("utf8", { fatal: true, ignoreBOM: false });
    const text: string[] = [];
    let previousSize = DOCUMENT_PART_BYTES;
    for (const { part, data } of this.sql.exec<{ part: number; data: ArrayBuffer }>(
      "SELECT part,data FROM sa_document_parts WHERE id=? AND kind=? ORDER BY part", id, kind,
    )) {
      if (part !== text.length || previousSize !== DOCUMENT_PART_BYTES ||
          !(data instanceof ArrayBuffer) || !data.byteLength || data.byteLength > DOCUMENT_PART_BYTES)
        throw Error("Invalid thread document part");
      previousSize = data.byteLength;
      text.push(decoder.decode(data, { stream: true }));
    }
    // A single part (including one exactly at the limit) is stored inline.
    if (text.length < 2) throw Error("Incomplete thread document");
    text.push(decoder.decode());
    return JSON.parse(text.join("")) as T;
  }
  put(id: string, kind: string, value: unknown) {
    // A package can still unwind an interrupted promise after the deletion
    // fence. Its late writes must not resurrect data or queue new work.
    if (id && this.deletionRoot(id)) return;
    const payload = JSON.stringify(value);
    const bytes = new TextEncoder().encode(payload);
    const chunk = DOCUMENT_PART_BYTES;
    this.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM sa_document_parts WHERE id=? AND kind=?", id, kind);
      if (bytes.length <= chunk) {
        this.sql.exec("INSERT OR REPLACE INTO sa_documents VALUES(?,?,?)", id, kind, payload);
        return;
      }
      this.sql.exec("INSERT OR REPLACE INTO sa_documents VALUES(?,?,?)", id, kind, "chunks");
      for (let k = 0; k < bytes.length; k += chunk)
        this.sql.exec("INSERT INTO sa_document_parts VALUES(?,?,?,?)", id, kind, k / chunk, bytes.slice(k, k + chunk).buffer);
    });
  }
  requestScopedBootstrap(parent: string, parentAgent: string, side: "a" | "b",
    relationship: string, missing: string[], launch?: DeferredScopedLaunch) {
    if (!missing.length || missing.length > 64 || missing.some(name => !name.length || name.length > 256)) return null;
    return this.storage.transactionSync(() => {
      const row = this.load(parent);
      if (!row || row.terminated !== null || row.agent_id !== parentAgent || this.deletionRoot(parent)) return null;
      const now = Date.now();
      const pending = this.get<ScopedBootstrapRequest[]>(parent, scopedBootstrapKind, [])
        .filter(request => request.expiresAt > now && request.parentAgent === parentAgent);
      if (pending.length >= 16) return null;
      const id = crypto.randomUUID();
      const request: ScopedBootstrapRequest = { id, parentAgent, side, relationship, missing, expiresAt: now + 5 * 60_000 };
      if (launch) {
        const payload = JSON.stringify(launch);
        if (Buffer.byteLength(payload, "utf8") <= 16_384)
          request.sealedLaunch = this.#seal(scopedLaunchAad(parent, request), payload);
      }
      this.put(parent, scopedBootstrapKind, [...pending, request]);
      return id;
    });
  }
  readScopedBootstrap(parent: string, id: string) {
    const row = this.load(parent);
    if (!row || row.terminated !== null || this.deletionRoot(parent)) return null;
    return this.get<ScopedBootstrapRequest[]>(parent, scopedBootstrapKind, []).find(request =>
      request.id === id && request.parentAgent === row.agent_id && request.expiresAt > Date.now()) ?? null;
  }
  completeScopedBootstrap(parent: string, id: string, caller: string, values: Record<string, string>,
    create: (record: ThreadRecord, request: ScopedBootstrapRequest, launch: DeferredScopedLaunch) => string | null) {
    return this.storage.transactionSync(() => {
      const row = this.load(parent);
      const request = this.readScopedBootstrap(parent, id);
      if (!row || row.user_id !== caller || !request) return { status: "unavailable" } as const;
      if (request.childThreadId) return { status: "completed" } as const;
      if (!request.sealedLaunch) return { status: "unsupported" } as const;
      if (Object.keys(values).length !== request.missing.length ||
          request.missing.some(name => !Object.hasOwn(values, name))) return { status: "invalid" } as const;
      const launch = JSON.parse(this.#open(scopedLaunchAad(parent, request), request.sealedLaunch)) as DeferredScopedLaunch;
      const childThreadId = create(row, request, launch);
      if (!childThreadId) return { status: "stale" } as const;
      const { sealedLaunch: _, ...receipt } = request;
      const requests = this.get<ScopedBootstrapRequest[]>(parent, scopedBootstrapKind, []);
      this.put(parent, scopedBootstrapKind, requests.map(item => item.id === id
        ? { ...receipt, childThreadId, missing: [] } : item));
      return { status: "accepted", childThreadId, parent: row } as const;
    });
  }
  create(input: CreateThreadInput & { mappedDisplayName?: boolean }): ThreadRecord {
    if (input.parentId) {
      const parent = this.load(input.parentId);
      if (!parent || parent.terminated !== null || this.deletionRoot(input.parentId))
        throw Error("Parent thread cannot accept new children");
    }
    const record: ThreadRecord = {
      id: crypto.randomUUID(), agent_id: input.agentId, user_id: input.userId ?? null,
      created_at: Date.now() * 1000, terminated: null,
      status: { state: "idle", since: 0, reason: null }, arguments: input.arguments ?? {},
      env: input.env ?? {}, ...(input.runtimeOnlyEnv?.length ? { runtimeOnlyEnv: input.runtimeOnlyEnv } : {}),
      envTypes: {}, children: [], parent_id: input.parentId ?? null,
      owning_side: input.owningSide ?? null, relationship: input.relationship ?? null,
      thread_name: input.threadName ?? null, blocking: input.blocking ?? false,
    };
    if (input.mappedDisplayName && record.thread_name) {
      this.storage.transactionSync(() => {
        this.save(record);
        this.put(record.id, "tags", ["name:" + record.thread_name]);
      });
    } else this.save(record);
    return record;
  }
  #seal(aad: unknown, value: string) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(Buffer.from(JSON.stringify(aad)));
    return Buffer.concat([iv, cipher.update(value, "utf8"), cipher.final(), cipher.getAuthTag()]).toString("base64");
  }
  #open(aad: unknown, ciphertext: string) {
    const input = Buffer.from(ciphertext, "base64");
    if (input.length < 28) throw Error("Invalid encrypted thread value");
    const decipher = createDecipheriv("aes-256-gcm", this.key, input.subarray(0, 12));
    decipher.setAAD(Buffer.from(JSON.stringify(aad)));
    decipher.setAuthTag(input.subarray(-16));
    return Buffer.concat([decipher.update(input.subarray(12, -16)), decipher.final()]).toString("utf8");
  }
  save(record: ThreadRecord) {
    // Keep the existing thread-env AAD format for stored threads.
    const env = Object.fromEntries(Object.entries(record.env).map(([name, value]) =>
      [name, this.#seal([record.id, name], value)]));
    const pending = this.get<QueuedHandoffSettlement | null>(record.id, queuedHandoffSettlementKind, null);
    if (pending && (record.terminated !== null || record.status.state !== "running" ||
        record.status.since !== pending.sourceSince || record.agent_id !== pending.target)) {
      // The exact old run's terminal status (or a new generation) retires
      // its receipt in the same commit, never leaving a sticky handoff flag.
      this.storage.transactionSync(() => {
        this.put(record.id, "thread", { ...record, env });
        this.put(record.id, queuedHandoffSettlementKind, null);
      });
    } else this.put(record.id, "thread", { ...record, env });
  }
  load(id: string): ThreadRecord | null {
    const record = this.get<ThreadRecord | null>(id, "thread", null);
    if (!record) return null;
    record.env = Object.fromEntries(Object.entries(record.env).map(([name, value]) =>
      [name, this.#open([id, name], value)]));
    return record;
  }
  list(): ThreadRecord[] {
    return this.sql.exec<{ id: string }>("SELECT id FROM sa_documents WHERE kind='thread'")
      .toArray().map(x => this.load(x.id)!).sort((a, b) => a.created_at - b.created_at);
  }
  loadMessages(id: string) { return this.get<Message[]>(id, "messages", []); }
  saveMessages(id: string, messages: Message[]) {
    this.beforeFixtureMessageWrite?.(messages);
    this.put(id, "messages", messages);
  }
  // Private, keyed provenance. The digest never exposes provider credentials
  // or creates a new plaintext copy of the message's opaque reasoning.
  providerIdentity(parts: unknown) {
    return createHmac("sha256", this.key)
      .update(JSON.stringify(["provider-origin-v1", parts])).digest("hex");
  }
  providerConfigFingerprint(parts: unknown) {
    try {
      // A function or other non-JSON slot cannot establish a stable origin.
      const encoded = JSON.stringify(parts, (_name, value) => {
        if (["function", "symbol", "bigint"].includes(typeof value) ||
            typeof value === "number" && !Number.isFinite(value)) throw Error("Non-JSON provider configuration");
        return value;
      });
      return this.providerIdentity(["configuration", encoded]);
    } catch { return undefined; }
  }
  providerSourceSnapshot(message: Message) {
    return this.providerIdentity(["source", message.id, message.role, message.depth, message.parent_id,
      message.content, message.tool_calls, message.name, message.tool_call_id, message.attachments,
      message.reasoning_content, message.reasoning_details]);
  }
  // Preserve only JSON-object tool extensions, with null placeholders so the
  // exact order of the canonical tool calls is never lost.
  encodeProviderExtensions(calls: readonly ProviderToolCallPart[]) {
    const extensions: ProviderExtensions = calls.map(call => {
      const value = call.extraContent;
      if (!value || typeof value !== "object" || Array.isArray(value)) return null;
      try {
        return JSON.parse(JSON.stringify(value, (_name, item) => {
          if (["function", "symbol", "bigint", "undefined"].includes(typeof item) ||
              typeof item === "number" && !Number.isFinite(item) ||
              item && typeof item === "object" && !Array.isArray(item) &&
                ![Object.prototype, null].includes(Object.getPrototypeOf(item)))
            throw Error("Non-JSON tool extension");
          return item;
        })) as Record<string, unknown>;
      } catch { return null; }
    });
    return extensions.some(extension => extension !== null) ? JSON.stringify(extensions) : undefined;
  }
  providerOrigin(id: string, message: Message, includeExtensions: boolean) {
    const records = this.get<Record<string, ProviderOriginRecord>>(id, "provider_origins", {});
    const origin = Object.hasOwn(records, message.id) ? records[message.id] : undefined;
    if (!origin || origin.snapshot !== this.providerSourceSnapshot(message)) return undefined;
    let extensions: ProviderExtensions | undefined;
    if (includeExtensions && origin.sealedExtensions) {
      try {
        const decoded = JSON.parse(this.#open(providerExtensionsAad(id, message.id, origin), origin.sealedExtensions));
        if (Array.isArray(decoded) && decoded.every(item => item === null ||
            item && typeof item === "object" && !Array.isArray(item))) extensions = decoded;
      } catch { /* An unverifiable extension must never reach a provider. */ }
    }
    return { fingerprint: origin.fingerprint, extensions };
  }
  saveProviderMessage(id: string, messages: Message[], message: Message, draft: boolean,
    fingerprint: string, originalSnapshot: string, extensions?: string) {
    this.storage.transactionSync(() => {
      if (draft) this.saveModelSettlement(id, messages, message);
      else this.saveMessages(id, messages);
      if ((message.reasoning_details || extensions && message.tool_calls) &&
          originalSnapshot === this.providerSourceSnapshot(message)) {
        const records = this.get<Record<string, ProviderOriginRecord>>(id, "provider_origins", {});
        const origin: ProviderOriginRecord = { fingerprint, snapshot: originalSnapshot };
        if (extensions && message.tool_calls)
          origin.sealedExtensions = this.#seal(providerExtensionsAad(id, message.id, origin), extensions);
        this.put(id, "provider_origins", { ...records, [message.id]: origin });
        this.afterFixtureProviderOriginWrite?.(message);
      }
    });
  }
  modelDraft(id: string) {
    return this.get<Message | null>(id, "model_draft", null);
  }
  // Persist only the published identity, never raw live provider deltas.
  beginModelDraft(id: string, draft: Message) {
    this.storage.transactionSync(() => {
      if (this.deletionRoot(id)) throw Error("Thread is being deleted");
      if (this.get<Message | null>(id, "model_draft", null)) throw Error("Unsettled model draft");
      this.put(id, "model_draft", draft);
      if (this.afterFixtureModelDraftWrite) this.afterFixtureModelDraftWrite(draft, this.loadMessages(id));
    });
  }
  saveModelSettlement(id: string, messages: Message[], message: Message) {
    this.storage.transactionSync(() => {
      const draft = this.get<Message | null>(id, "model_draft", null);
      if (draft && draft.id !== message.id) throw Error("Model draft identity changed");
      if (draft) {
        // The published lineage is authoritative across final-message hooks.
        message.depth = draft.depth;
        message.parent_id = draft.parent_id;
        message.created_at = draft.created_at;
      }
      this.saveMessages(id, messages);
      if (draft) {
        this.beforeFixtureModelSettlement?.(message);
        this.put(id, "model_draft", null);
      }
    });
  }
  recoverModelDraft(id: string, messages: Message[], outcome: "interrupted" | "aborted") {
    if (this.deletionRoot(id)) return null;
    const draft = this.get<Message | null>(id, "model_draft", null);
    if (!draft) return null;
    // The final message and marker are atomically settled. Keep this check
    // for old/partially migrated records; never create a duplicate or orphan.
    const exists = messages.some(message => message.id === draft.id);
    const parentExists = !draft.parent_id || messages.some(message => message.id === draft.parent_id);
    const failed: Message | null = !exists && parentExists ? { ...draft, status: "failed",
      metadata: { ...draft.metadata, model_draft_outcome: outcome } } : null;
    this.storage.transactionSync(() => {
      if (failed) this.saveMessages(id, [...messages, failed]);
      this.put(id, "model_draft", null);
    });
    if (failed) messages.push(failed);
    return failed;
  }
  #ackQueuedMessage(id: string, messageId: string) {
    const queue = this.loadQueue(id);
    const remaining = queue.filter(entry => entry.kind !== "message" || entry.id !== messageId);
    if (remaining.length !== queue.length) this.saveQueue(id, remaining);
  }
  saveMessageDeletion(id: string, messages: Message[], removed: ReadonlySet<string>) {
    this.storage.transactionSync(() => {
      this.saveMessages(id, messages);
      const origins = this.get<Record<string, unknown>>(id, "provider_origins", {});
      const retained = Object.fromEntries(Object.entries(origins).filter(([messageId]) => !removed.has(messageId)));
      if (Object.keys(retained).length !== Object.keys(origins).length) this.put(id, "provider_origins", retained);
      const draft = this.get<Message | null>(id, "model_draft", null);
      if (draft && (removed.has(draft.id) || draft.parent_id && removed.has(draft.parent_id)))
        this.put(id, "model_draft", null);
      const queue = this.loadQueue(id);
      const remaining = queue.filter(entry => entry.kind !== "message" || !removed.has(entry.id));
      if (remaining.length !== queue.length) this.saveQueue(id, remaining);
      if (draft && removed.has(draft.id)) this.beforeFixtureDraftDeletionCommit?.(draft, messages);
    });
  }
  beginHandler(id: string, messages: Message[], message: Message) {
    const metadata = { ...message.metadata, handler_delivered: true };
    this.storage.transactionSync(() => {
      this.saveMessages(id, messages.map(item => item === message ? { ...message, metadata } : item));
      this.put(id, "handler_in_flight", message.id);
      this.#ackQueuedMessage(id, message.id);
    });
    message.metadata = metadata;
  }
  finishHandler(id: string, messages: Message[], outcome: "failed" | "interrupted" | "aborted" | null) {
    const messageId = this.get<string | null>(id, "handler_in_flight", null);
    if (!messageId) return null;
    const message = outcome ? messages.find(item => item.id === messageId) : undefined;
    if (!message) {
      this.put(id, "handler_in_flight", null);
      return { messageId, message: null };
    }
    const metadata = { ...message.metadata, handler_outcome: outcome };
    this.storage.transactionSync(() => {
      this.saveMessages(id, messages.map(item => item === message ? { ...message, metadata } : item));
      this.put(id, "handler_in_flight", null);
    });
    message.metadata = metadata;
    return { messageId, message };
  }
  claimQueuedTool(id: string, entry: QueuedTool, messages: Message[], draftId: string) {
    return this.storage.transactionSync(() => {
      if (this.deletionRoot(id)) return false;
      const queue = this.loadQueue(id);
      if (!queue.some(item => item.kind === "tool" && item.id === entry.id)) return false;
      if (this.get(id, "queued_tool_in_flight", null)) throw Error("Unsettled queued tool claim");
      this.saveMessages(id, messages);
      this.put(id, "queued_tool_in_flight", { id: entry.id, name: entry.name, side: entry.side, draftId });
      this.saveQueue(id, queue.filter(item => item.kind !== "tool" || item.id !== entry.id));
      return true;
    });
  }
  finishQueuedTool(id: string, messages: Message[], outcome: "interrupted" | "aborted", recovering = false) {
    if (this.deletionRoot(id)) return null;
    const claim = this.get<QueuedToolClaim | null>(id, "queued_tool_in_flight", null);
    if (!claim) return null;
    const draft = messages.find(message => message.id === claim.draftId);
    const parents = toolResultParents(messages);
    const existing = messages.some(message => message.role === "tool" && message.tool_call_id === claim.id &&
      parents.get(message.id) === claim.draftId);
    // Do not change a durable result, or resurrect an explicitly deleted call.
    const handoff = claim.handoff;
    const message: Message | null = draft && !existing ? {
      id: crypto.randomUUID(), role: "tool", name: claim.name, tool_call_id: claim.id,
      tool_status: handoff ? "success" : "error",
      content: handoff?.content ?? (outcome === "aborted" ? "Queued tool stopped" : "Queued tool interrupted; outcome may be unknown"),
      created_at: Date.now() * 1000, parent_id: null, depth: draft.depth, silent: false, status: "completed",
      tool_calls: null, metadata: { side: claim.side, queued_tool_outcome: handoff ? "handoff_committed" : outcome,
        ...(handoff ? { handoff_target: handoff.target } : {}) }, attachments: null,
      reasoning_content: null, reasoning_details: null, prompt: draft.prompt,
    } : null;
    // A committed internal ownership transition is not an ambiguous
    // external tool effect. On eviction settle the old run as well as its
    // claim, atomically, before a successor can start under the new owner.
    let status: ThreadRecord["status"] | undefined;
    this.storage.transactionSync(() => {
      if (message) this.saveMessages(id, [...messages, message]);
      if (handoff) {
        const authority = this.load(id);
        if (authority?.status.state === "running" && authority.agent_id === handoff.target &&
            (handoff.sourceSince === undefined || authority.status.since === handoff.sourceSince)) {
          if (recovering) {
            status = { state: "idle", since: Date.now() * 1000,
              reason: this.get<number | null>(id, "user_stop_since", null) === authority.status.since
                ? "aborted_by_user" : "forced_human_turn" };
            this.save({ ...authority, status });
          } else if (handoff.sourceSince !== undefined) {
            // The result is durable but the old execution has not yet
            // settled its status. Preserve only this generation's receipt.
            this.put(id, queuedHandoffSettlementKind, {
              target: handoff.target, sourceSince: handoff.sourceSince, claimId: claim.id,
            } satisfies QueuedHandoffSettlement);
          }
        }
      }
      this.put(id, "queued_tool_in_flight", null);
    });
    if (message) messages.push(message);
    return { message, status };
  }
  recoverQueuedHandoffStatus(id: string): ThreadRecord["status"] | undefined {
    if (this.deletionRoot(id)) return;
    return this.storage.transactionSync(() => {
      const receipt = this.get<QueuedHandoffSettlement | null>(id, queuedHandoffSettlementKind, null);
      if (!receipt) return;
      const authority = this.load(id);
      let status: ThreadRecord["status"] | undefined;
      // Do not mistake a different owner or later run for the committed
      // source execution. There is no tool result to synthesize here.
      if (authority && authority.terminated === null && authority.status.state === "running" &&
          authority.status.since === receipt.sourceSince && authority.agent_id === receipt.target) {
        status = { state: "idle", since: Date.now() * 1000,
          reason: this.get<number | null>(id, "user_stop_since", null) === authority.status.since
            ? "aborted_by_user" : "forced_human_turn" };
        this.save({ ...authority, status });
      }
      this.put(id, queuedHandoffSettlementKind, null);
      return status;
    });
  }
  commitHandoff(record: ThreadRecord, agentId: string, args: Record<string, unknown>, input?: QueuedMessage,
    queuedHandoff?: { draftId: string; content: string }) {
    return this.storage.transactionSync(() => {
      if (this.deletionRoot(record.id)) return false;
      const authority = this.load(record.id);
      if (!authority || authority.terminated !== null || authority.agent_id !== record.agent_id) return false;
      const claim = this.get<QueuedToolClaim | null>(record.id, "queued_tool_in_flight", null);
      const directClaim = queuedHandoff && claim?.draftId === queuedHandoff.draftId ? claim : null;
      if (directClaim && !this.loadMessages(record.id).some(message => message.id === directClaim.draftId)) return false;
      this.save({ ...authority, agent_id: agentId, arguments: args });
      if (directClaim && queuedHandoff) this.put(record.id, "queued_tool_in_flight", {
        ...directClaim, handoff: { target: agentId, content: queuedHandoff.content, sourceSince: authority.status.since },
      });
      // A round trip through another owner must not revive authority to
      // complete an invocation proposed before the handoff.
      if (this.get<ScopedBootstrapRequest[]>(record.id, scopedBootstrapKind, []).length)
        this.put(record.id, scopedBootstrapKind, []);
      if (input) {
        this.saveQueue(record.id, [...this.loadQueue(record.id), input]);
        this.beforeFixtureHandoffCommit?.(input.content);
      } else if (directClaim && typeof args.task === "string") {
        this.beforeFixtureHandoffCommit?.(args.task);
      }
      return true;
    });
  }
  commitChildMessage(parent: string, child: string, build: () => QueuedMessage) {
    return this.storage.transactionSync(() => {
      if (this.deletionRoot(parent) || this.deletionRoot(child)) throw Error("Thread is being deleted");
      const source = this.load(parent);
      const target = this.load(child);
      if (!source || source.terminated !== null || !source.children.some(entry => entry.reference === child) ||
        !target || target.parent_id !== parent || target.terminated !== null)
        throw Error("No active child for the parent");
      const entry = build();
      this.saveQueue(child, [...this.loadQueue(child), entry]);
      return entry;
    });
  }
  commitChildResult(child: string, parent: string, startedAt: number, status: ThreadRecord["status"],
    build: () => QueuedMessage) {
    if (status.state !== "idle" && status.state !== "failed") throw Error("Invalid terminal child status");
    return this.storage.transactionSync(() => {
      if (this.deletionRoot(child) || this.deletionRoot(parent)) return null;
      const source = this.load(child);
      const target = this.load(parent);
      if (!source || source.parent_id !== parent || source.terminated !== null ||
        source.status.state !== "running" || source.status.since !== startedAt ||
        !target || target.terminated !== null) return null;
      const entry = target.children.find(item => item.reference === child);
      if (!entry) return null;
      // Use the persisted relationship mode. Explicit completion changes
      // the registry status but must not copy files, queue or wake the parent.
      const queued = entry.parentCommunication === "explicit" ? null : build();
      entry.status = status.state;
      // A restart after accepting the parent delivery must not declare the
      // source execution lost. Persist the terminal state in this transaction;
      // no recovery marker can be inherited by a later execution.
      this.save({ ...source, status });
      this.save(target);
      if (queued) this.saveQueue(parent, [...this.loadQueue(parent), queued]);
      return { queued };
    });
  }
  loadQueue(id: string) { return this.get<QueueEntry[]>(id, "queue", []); }
  saveQueue(id: string, queue: QueueEntry[]) {
    const tail = queue.at(-1);
    if (!this.beforeFixtureQueueCommit || tail?.kind !== "message") {
      this.put(id, "queue", queue);
      return;
    }
    this.storage.transactionSync(() => {
      this.put(id, "queue", queue);
      this.beforeFixtureQueueCommit?.(tail.content);
    });
  }
  loadEffects(id: string) { return this.get<ScheduledEffect[]>(id, "effects", []); }
  saveEffects(id: string, effects: ScheduledEffect[]) { this.put(id, "effects", effects); }
  claimEffect(id: string, effectId: string, now: number): ScheduledEffect | null {
    return this.storage.transactionSync(() => {
      const row = this.load(id);
      if (!row || row.terminated !== null || this.deletionRoot(id) ||
          this.get<EffectClaim | null>(id, effectClaimKind, null)) return null;
      const effects = this.loadEffects(id);
      const effect = effects.find(item => item.id === effectId && item.scheduledAt <= now);
      if (!effect) return null;
      // Remove only the exact pending ID and persist its claim in the same
      // transaction. Arguments remain in the queue until this boundary.
      const claim: EffectClaim = { id: effect.id, name: effect.name,
        scheduledAt: effect.scheduledAt, claimedAt: now };
      this.put(id, effectClaimKind, claim);
      this.saveEffects(id, effects.filter(item => item.id !== effectId));
      this.beforeFixtureEffectClaimCommit?.(effect);
      return effect;
    });
  }
  saveEffectInjection(id: string, effectId: string, messages: Message[], message: Message, side: "a" | "b") {
    return this.storage.transactionSync(() => {
      const row = this.load(id);
      const claim = this.get<EffectClaim | null>(id, effectClaimKind, null);
      if (!row || row.terminated !== null || this.deletionRoot(id) || claim?.id !== effectId)
        return false;
      if (message.role !== "user" && message.role !== "assistant" && message.role !== "system")
        return false;
      // The injected message is immediately visible. Use its exact ID as
      // the durable wake so draining skips re-creation and lifecycle hooks.
      const wake: QueuedMessage = { kind: "message", id: message.id, side, role: message.role,
        content: message.content ?? "", silent: message.silent ?? false, metadata: message.metadata ?? {},
        createdAt: message.created_at, attachments: [] };
      this.saveMessages(id, messages);
      this.saveQueue(id, [...this.loadQueue(id), wake]);
      return true;
    });
  }
  finishEffect(id: string, effectId: string, outcome: EffectOutcome, now: number) {
    return this.storage.transactionSync(() => {
      const row = this.load(id);
      if (!row || this.deletionRoot(id)) return null;
      const claim = this.get<EffectClaim | null>(id, effectClaimKind, null);
      if (!claim || claim.id !== effectId) return null;
      const receipt: EffectReceipt = { ...claim,
        outcome: row.terminated !== null ? "interrupted" : outcome, settledAt: now };
      const previous = this.get<EffectReceipt[]>(id, effectReceiptsKind, []);
      this.put(id, effectReceiptsKind, [...previous, receipt].slice(-effectReceiptLimit));
      this.put(id, effectClaimKind, null);
      return receipt;
    });
  }
  recoverEffect(id: string, now: number) {
    const claim = this.get<EffectClaim | null>(id, effectClaimKind, null);
    return claim ? this.finishEffect(id, claim.id, "interrupted", now) : null;
  }

  loadKv(id: string): Record<string, unknown> {
    // A missing row is empty; a present scalar or array is not. Coercing
    // either into a dictionary would let the next write erase the evidence.
    const kv = this.get<unknown>(id, "kv", {});
    if (kv === null || typeof kv !== "object" || Array.isArray(kv))
      throw Error("Invalid thread KV container");
    return Object.assign(Object.create(null), kv);
  }
  saveKv(id: string, kv: Record<string, unknown>) {
    const encoder = new TextEncoder();
    const entries = Object.entries(kv);
    if (entries.length > 1024) throw Error("Thread KV 1024-key cap exceeded");
    for (const [name, value] of entries) {
      if (encoder.encode(name).length > 512) throw Error("Thread KV 512-byte key cap exceeded");
      if (encoder.encode(JSON.stringify(value)).length > 64 * 1024) throw Error("Thread KV 64-KiB value cap exceeded");
    }
    if (encoder.encode(JSON.stringify(kv)).length > 1024 * 1024) throw Error("Thread KV 1-MiB store cap exceeded");
    this.put(id, "kv", kv);
  }
  filesRoot(id: string) { return id; }
  files(id: string) { return new SqliteThreadFiles(this, id); }
  deletionRoot(id: string) {
    return this.sql.exec<{ root: string }>("SELECT root FROM sa_deletion_fence WHERE id=?", id).toArray()[0]?.root ?? null;
  }

  terminateSubtree(root: string, now: number) {
    return this.storage.transactionSync(() => {
      const rows = new Map(this.list().map(row => [row.id, row]));
      const addressed = rows.get(root);
      if (!addressed || this.deletionRoot(root)) throw Error("Thread cannot be terminated");
      // Use persisted parent linkage, not mutable in-memory child caches.
      // An already fenced deletion is unavailable and owns its own cleanup.
      const byParent = new Map<string, string[]>();
      for (const row of rows.values()) {
        if (!row.parent_id) continue;
        const children = byParent.get(row.parent_id) ?? [];
        children.push(row.id);
        byParent.set(row.parent_id, children);
      }
      const selected = new Set([root]);
      for (const parent of selected)
        for (const child of byParent.get(parent) ?? [])
          if (!this.deletionRoot(child)) selected.add(child);
      const records: ThreadRecord[] = [];
      const statusChanged: string[] = [];
      for (const id of selected) {
        const row = rows.get(id)!;
        const stamp = row.terminated ?? now;
        let changed = row.terminated !== stamp || row.status.state !== "idle" ||
          row.status.reason !== "terminated" || row.status.since !== stamp;
        if (changed) {
          row.terminated = stamp;
          row.status = { state: "idle", since: stamp, reason: "terminated" };
          statusChanged.push(id);
        }
        for (const child of row.children) {
          if (selected.has(child.reference) && child.status !== "terminated") {
            child.status = "terminated";
            changed = true;
          }
        }
        if (changed) this.save(row);
        records.push(row);
      }
      const parent = addressed.parent_id && !selected.has(addressed.parent_id) && !this.deletionRoot(addressed.parent_id)
        ? rows.get(addressed.parent_id) : undefined;
      const link = parent?.children.find(child => child.reference === root);
      if (parent && link && link.status !== "terminated") {
        link.status = "terminated";
        this.save(parent);
      }
      return { records, parent: parent ?? null, statusChanged };
    });
  }

  beginDeletion(root: string) {
    return this.storage.transactionSync(() => {
      const row = this.load(root);
      if (!row) return null;
      const byParent = new Map<string, string[]>();
      for (const record of this.list()) {
        if (!record.parent_id) continue;
        const ids = byParent.get(record.parent_id) ?? [];
        ids.push(record.id);
        byParent.set(record.parent_id, ids);
      }
      const selected = new Set([root]);
      for (const parent of selected) {
        for (const id of byParent.get(parent) ?? []) selected.add(id);
      }
      for (const id of selected) {
        const existing = this.deletionRoot(id);
        if (existing && existing !== root) throw Error("An overlapping thread deletion remains in progress");
        this.sql.exec("INSERT OR IGNORE INTO sa_deletion_fence VALUES(?,?)", id, root);
      }
      return { ids: [...selected], parent: row.parent_id };
    });
  }

  completeDeletion(root: string, parent: string | null) {
    return this.storage.transactionSync(() => {
      const ids = this.sql.exec<{ id: string }>("SELECT id FROM sa_deletion_fence WHERE root=?", root).toArray().map(r => r.id);
      if (parent) {
        const row = this.load(parent);
        if (row && !this.deletionRoot(parent)) {
          row.children = row.children.filter(child => child.reference !== root);
          this.save(row);
        }
      }
      for (const id of ids) {
        for (const table of ["sa_file_parts", "sa_files", "sa_document_parts", "sa_documents"])
          this.sql.exec("DELETE FROM " + table + " WHERE id=?", id);
      }
      // The fence remains as a tombstone; it contains UUIDs, not thread data.
      return ids;
    });
  }

  destroy(id: string) {
    for (const child of this.load(id)?.children ?? []) this.destroy(child.reference);
    this.storage.transactionSync(() => {
      for (const table of ["sa_file_parts", "sa_files", "sa_document_parts", "sa_documents"]) this.sql.exec("DELETE FROM " + table + " WHERE id=?", id);
    });
  }
}
