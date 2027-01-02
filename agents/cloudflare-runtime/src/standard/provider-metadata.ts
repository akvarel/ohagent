import type { ProviderInstance, ProviderResponse, ResponseSummary } from "@standardagents/spec";
import type { SqliteThreadStore } from "./store";

// Track by execution object, never model, provider or tenant-visible thread ID.
const pending = new WeakMap<object, Set<Promise<void>>>();
const kind = "provider_log_v1";
type Row = { id: string; summary: ResponseSummary; status: string; metadata?: Record<string, unknown> };
type Scope = { threadId: string; store: SqliteThreadStore; knownSecretEnv(): Record<string,string> };

export async function joinProviderMetadata(owner: object) {
  const tasks = pending.get(owner);
  while (tasks?.size) await Promise.allSettled([...tasks]);
}

// These records are operational telemetry, not conversation metadata. Never
// copy arbitrary provider blobs, response bodies, prompts or exceptions.
function project(value: Record<string, unknown>, safe: (s: string) => boolean) {
  const out: Record<string, unknown> = {};
  for (const key of ["generation_cost", "native_tokens_prompt", "native_tokens_completion", "generation_latency"]) {
    const n = value[key];
    if (typeof n === "number" && Number.isFinite(n) && n >= 0 &&
        (!key.startsWith("native_tokens_") || Number.isSafeInteger(n))) out[key] = n;
  }
  const lab = value.actual_provider;
  if (typeof lab === "string" && /^[\w ./:-]{1,128}$/.test(lab) && safe(lab)) out.actual_provider = lab;
  return out;
}

export function startProviderMetadata(owner: object, thread: Scope, provider: ProviderInstance,
  model: string, response: ProviderResponse & { responseId?: string }, secrets: string[], signal?: AbortSignal) {
  try {
    if (!provider.getResponseMetadata || signal?.aborted) return;
    const { store, threadId } = thread;
    const forbidden = [...secrets, ...Object.values(thread.knownSecretEnv())].filter(Boolean);
    const safe = (s: string) => !forbidden.some(secret => s.includes(secret));
    const { promptTokens, completionTokens, totalTokens } = response.usage;
    if (![promptTokens, completionTokens, totalTokens].every(n => Number.isSafeInteger(n) && n >= 0)) return;
    // OpenRouter 0.45.10 emits a responseId extension on finish, but
    // generate() puts the same upstream identifier in metadata.requestId.
    const responseId = response.responseId ?? (response.metadata?.provider === "openrouter"
      ? response.metadata.requestId : undefined);
    const summary: ResponseSummary = { model, finishReason: response.finishReason,
      usage: { promptTokens, completionTokens, totalTokens } };
    if (typeof responseId === "string" && responseId.length > 0 && responseId.length <= 512 && safe(responseId))
      summary.responseId = responseId;
    if (!safe(model) || model.length > 512 || !safe(summary.finishReason)) return;
    const id = crypto.randomUUID();
    const rows = () => store.get<Row[]>(threadId, kind, []);
    const live = () => !store.deletionRoot(threadId) && store.load(threadId)?.terminated === null;
    if (!live()) return;
    store.put(threadId, kind, [...rows().slice(-63), { id, summary, status: "pending" }]);
    const update = (status: string, metadata?: Record<string,unknown>) => {
      if (!live()) return;
      const records = rows();
      const record = records.find(r => r.id === id && r.status === "pending");
      if (!record) return; // expired or removed while the hook ran
      record.status = status;
      if (metadata) record.metadata = metadata;
      store.put(threadId, kind, records);
    };
    const controller = new AbortController();
    const cancel = () => controller.abort();
    signal?.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(cancel, 5000);
    const stopped = new Promise<null>(resolve => controller.signal.addEventListener("abort", () => resolve(null), {once:true}));
    const lookup = Promise.resolve().then(() => controller.signal.aborted ? null :
      provider.getResponseMetadata!(structuredClone(summary), controller.signal));
    const tasks = pending.get(owner) ?? new Set<Promise<void>>();
    pending.set(owner, tasks);
    const task = Promise.race([lookup, stopped]).then(result => {
      if (controller.signal.aborted) update(signal?.aborted ? "cancelled" : "timeout");
      else if (result === null) update("unavailable");
      else update("complete", project(result, safe));
    }).catch(() => update(controller.signal.aborted ? (signal?.aborted ? "cancelled" : "timeout") : "failed"))
      .catch(() => { /* An optional diagnostic failure must never retry inference. */ })
      .finally(() => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
        tasks.delete(task);
      });
    tasks.add(task);
  } catch { /* Logging must not alter model acceptance or trigger fallback. */ }
}

/** Called once by a newly constructed StandardTree, before it accepts work.
 * A pending lookup belongs to the previous incarnation. Neither an ordinary
 * thread read nor the alarm pump is proof that its owner is gone.
 */
export function recoverProviderMetadata(store: SqliteThreadStore) {
  // Avoid decoding every old log when a busy package shard wakes. The store
  // writes compact JSON, with a sentinel for separately chunked payloads.
  const predicate = `kind='${kind}' AND
    (payload='chunks' OR instr(payload,'"status":"pending"')>0)`;
  store.sql.exec(`CREATE INDEX IF NOT EXISTS sa_pending_provider_logs
    ON sa_documents(id) WHERE ${predicate}`);
  const candidates = store.sql.exec<{id:string}>(`SELECT d.id FROM sa_documents d
    WHERE ${predicate}
      AND EXISTS (SELECT 1 FROM sa_documents t WHERE t.id=d.id AND t.kind='thread')
      AND NOT EXISTS (SELECT 1 FROM sa_deletion_fence f WHERE f.id=d.id)`).toArray();
  for (const {id} of candidates) settleAbandonedMetadata(store, id, true);
}

// Runtime termination is authoritative before this best-effort cleanup.
// A cold start can also retire pending records of a nonterminated thread.
export function settleAbandonedMetadata(store: SqliteThreadStore, id: string, coldStart = false) {
  try {
    if (store.deletionRoot(id)) return;
    const rows = store.get<Row[]>(id, kind, []);
    if (!Array.isArray(rows) || !rows.some(row => row?.status === "pending")) return;
    const thread = store.load(id);
    if (!thread || (!coldStart && thread.terminated === null)) return;
    const status = thread.terminated === null ? "interrupted" : "terminated";
    store.put(id, kind, rows.map(row => row?.status === "pending" ? { ...row, status } : row));
  } catch {
    // Never block a shutdown or another thread on optional telemetry.
    // Atomic replacement leaves the pending rows for the next cold start.
    console.warn("Provider metadata recovery deferred");
  }
}
