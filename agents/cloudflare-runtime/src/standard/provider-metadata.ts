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
