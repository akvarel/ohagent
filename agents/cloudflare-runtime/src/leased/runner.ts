import { z } from "zod";
import { boundedOutput } from "../contracts";
import type { Json } from "../contracts";
import { contextSchema, envelopeSchema, jobIdSchema, openCredential } from "./envelope";
import type { Context } from "./envelope";
import { containsLiteral, headerCredential } from "./credential";

const claimed = z.strictObject({
  state: z.literal("claimed"),
  context: contextSchema,
  envelope: envelopeSchema,
  input: z.json(),
});
const reply = z.discriminatedUnion("state", [
  claimed,
  z.strictObject({ state: z.literal("terminal") }),
  z.strictObject({ state: z.literal("deferred") }),
  z.strictObject({ state: z.literal("retry") }),
]);

type Fence = Pick<Context, "instanceId" | "tenantId" | "recipientId" | "operation" |
  "jobId" | "generation" | "dispatchId">;

export interface JobAuthority {
  /** Transport must independently authenticate both sides before decoding the claim.
   * Deferred means remaining work is durably owned by the authority. */
  claim(jobId: string, signal: AbortSignal): Promise<unknown>;
  complete(fence: Fence, idempotencyKey: string, result: Json, signal: AbortSignal):
    Promise<"accepted" | "terminal" | "retry">;
}
type Model = (request: string, signal: AbortSignal) => Promise<string>;
export interface ReadOnlyOperation {
  /** Trusted operation registration, never selected by job input. Default is one call. */
  readonly maxProviderCalls?: 1 | 2;
  run(input: Json, model: Model, signal: AbortSignal, context: Readonly<Context>): Promise<Json>;
}
export type LeasedOptions = {
  authority: JobAuthority;
  recipientId: string;
  instanceId: string;
  aadDomain: string;
  keys: ReadonlyMap<string, CryptoKey>;
  operations: ReadonlyMap<string, ReadOnlyOperation>;
  /** In-process provider adapter; it must never log, persist or redirect this credential. */
  provider: (credential: Uint8Array<ArrayBuffer>, request: string, signal: AbortSignal) => Promise<string>;
};

export function createJobRunner(opts: LeasedOptions) {
  async function deliver(id: string): Promise<"ack" | "retry"> {
    const signal = AbortSignal.timeout(20_000);
    const claim = reply.parse(await opts.authority.claim(id, signal));
    if (claim.state === "terminal" || claim.state === "deferred") return "ack";
    if (claim.state !== "claimed") return "retry";
    const ctx = claim.context;
    const remaining = () => ctx.expiresAt * 1000 - Date.now();
    const operation = opts.operations.get(ctx.operation);
    const key = opts.keys.get(ctx.keyId);
    if (!key || !operation || ctx.jobId !== id || ctx.recipientId !== opts.recipientId ||
        ctx.instanceId !== opts.instanceId || remaining() <= 0 || remaining() > 5 * 60_000)
      return "retry";
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(remaining())]);
    const secret = await openCredential(opts.aadDomain, ctx, claim.envelope, key);
    let output: Json;
    try {
      const credential = headerCredential(secret);
      if (credential && containsLiteral(claim.input, credential)) throw Error("credential_in_input");
      const maxCalls = operation.maxProviderCalls ?? 1;
      if (maxCalls !== 1 && maxCalls !== 2) throw Error("provider_limit");
      const encoder = new TextEncoder();
      let calls = 0, requestBytes = 0, responseBytes = 0, inFlight = false, faulted = false;
      const model: Model = async (request, requestSignal) => {
        deadline.throwIfAborted();
        requestSignal.throwIfAborted();
        const size = typeof request === "string" ? encoder.encode(request).length : Infinity;
        if (faulted || inFlight || calls >= maxCalls || size > 24_000 ||
            requestBytes + size > (maxCalls === 2 ? 32_000 : 24_000)) {
          faulted = true;
          throw Error("provider_limit");
        }
        calls++; requestBytes += size; inFlight = true;
        try {
          const result = await opts.provider(secret, request, AbortSignal.any([deadline, requestSignal]));
          const bytes = typeof result === "string" ? encoder.encode(result).length : Infinity;
          if (faulted || bytes > 32_000 || responseBytes + bytes > (maxCalls === 2 ? 48_000 : 32_000))
            throw Error("provider_limit");
          deadline.throwIfAborted();
          requestSignal.throwIfAborted();
          responseBytes += bytes;
          return result;
        } catch { faulted = true; throw Error("provider_rejected"); }
        finally { inFlight = false; }
      };
      output = boundedOutput(await operation.run(claim.input, model, deadline, Object.freeze({ ...ctx })), 32_000);
      if (faulted || inFlight) throw Error("provider_limit");
      if (credential && containsLiteral(output, credential)) throw Error("credential_in_result");
    } finally { secret.fill(0); }
    // A configured authority must validate current user permission and the lease
    // fence; an envelope alone is not authorization for completion.
    deadline.throwIfAborted();
    if (remaining() <= 0) return "retry";
    const { instanceId, tenantId, recipientId, operation: op, jobId, generation, dispatchId } = ctx;
    const fence = { instanceId, tenantId, recipientId, operation: op, jobId, generation, dispatchId };
    const accepted = await opts.authority.complete(fence, "run-v1:" + jobId, output, deadline);
    return accepted === "accepted" || accepted === "terminal" ? "ack" : "retry";
  }

  return async (value: unknown): Promise<"ack" | "retry"> => {
    const id = jobIdSchema.safeParse(value);
    if (!id.success) return "ack";
    // No envelope, provider errors or job input should reach queue logs.
    try { return await deliver(id.data); } catch { return "retry"; }
  };
}

export function createQueueRunner(opts: LeasedOptions) {
  const deliver = createJobRunner(opts);
  return async function queue(batch: MessageBatch<unknown>): Promise<void> {
    for (const message of batch.messages) {
      if (await deliver(message.body) === "ack") message.ack();
      else message.retry({ delaySeconds: 30 });
    }
  };
}
