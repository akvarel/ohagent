import { z } from "zod";

export const MAX_BODY = 48_000;
const id = z.string().trim().min(1).max(200);
export const identitySchema = z.strictObject({
  tenant_id: id,
  task_id: id,
  agent_id: id,
  agent_version: id,
  deployment_id: id,
  model_id: id,
});
export const invocationSchema = z.strictObject({
  schema_version: z.literal(1),
  identity: identitySchema,
  request: z.string().min(1).max(8_000),
  input: z.json(),
});
export type Identity = z.infer<typeof identitySchema>;
export type Invocation = z.infer<typeof invocationSchema>;
export type Json = z.infer<ReturnType<typeof z.json>>;

const toolName = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const callId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export const decisionSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("tool"), id: callId, name: toolName }),
  z.strictObject({ kind: z.literal("final"), output: z.json() }),
]);
export type Decision = z.infer<typeof decisionSchema>;
export type ToolCall = Extract<Decision, { kind: "tool" }>;
export type ToolResult = { call: ToolCall; output: Json };

export function boundedOutput(value: Json, maxBytes: number): Json {
  if (new TextEncoder().encode(JSON.stringify(value)).length > maxBytes)
    throw new Error("result_too_large");
  return value;
}

export class HttpError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

export function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new HttpError(400, "invalid_payload");
  return parsed.data;
}

/** JSON.parse accepts duplicate names; security-sensitive codecs reject them. */
function rejectDuplicateKeys(text: string): void {
  let pos = 0;
  const skip = () => { while (/^[\t\n\r ]$/.test(text[pos] ?? "")) pos++; };
  function string(): string {
    const start = pos++;
    while (text[pos] !== '"') {
      if (text[pos++] === "\\") pos++;
    }
    return JSON.parse(text.slice(start, ++pos));
  }
  function descend(depth: number): void {
    if (depth > 32) throw new HttpError(400, "payload_too_deep");
    skip();
    if (text[pos] === "{") {
      const keys = new Set<string>();
      pos++;
      skip();
      while (text[pos] !== "}") {
        skip();
        const key = string();
        if (keys.has(key)) throw new HttpError(400, "duplicate_field");
        keys.add(key);
        skip();
        pos++; // :
        descend(depth + 1);
        skip();
        if (text[pos] !== ",") break;
        pos++;
      }
      pos++;
    } else if (text[pos] === "[") {
      pos++;
      skip();
      while (text[pos] !== "]") {
        descend(depth + 1);
        skip();
        if (text[pos] !== ",") break;
        pos++;
      }
      pos++;
    } else if (text[pos] === '"') {
      string();
    } else {
      while (pos < text.length && !/^[,}\]\t\n\r ]$/.test(text[pos]!)) pos++;
    }
  }
  descend(0);
}

export async function readJson(source: Request | Response, limit = MAX_BODY, strict = false): Promise<unknown> {
  const reader = source.body?.getReader();
  if (!reader) throw new HttpError(400, "invalid_payload");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        void reader.cancel().catch(() => undefined);
        throw new HttpError(413, "payload_too_large");
      }
      chunks.push(value);
    }
    const body = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(body);
    const data: unknown = JSON.parse(text);
    if (strict) rejectDuplicateKeys(text);
    const pending: [unknown, number][] = [[data, 0]];
    while (pending.length) {
      const [value, depth] = pending.pop()!;
      if (depth > 32) throw new HttpError(400, "payload_too_deep");
      if (value !== null && typeof value === "object") {
        for (const child of Object.values(value)) pending.push([child, depth + 1]);
      }
    }
    return data;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, "invalid_payload");
  } finally { reader.releaseLock(); }
}

/** Order-independent JSON fingerprint; payload nesting is bounded before persistence. */
export async function fingerprint(inv: Invocation): Promise<string> {
  function canonical(value: Json, depth: number): string {
    if (depth > 32) throw new HttpError(400, "payload_too_deep");
    if (value === null || typeof value !== "object") return JSON.stringify(value);
    if (Array.isArray(value)) return "[" + value.map(v => canonical(v, depth + 1)).join(",") + "]";
    return "{" + Object.keys(value).sort().map(key =>
      JSON.stringify(key) + ":" + canonical(value[key]!, depth + 1),
    ).join(",") + "}";
  }
  const bytes = new TextEncoder().encode(canonical(inv, 0));
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
    v => v.toString(16).padStart(2, "0")).join("");
}

export function json(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
}

export async function handle(fn: () => Promise<Response>): Promise<Response> {
  try { return await fn(); }
  catch (error) {
    return error instanceof HttpError
      ? json({ code: error.code }, error.status)
      : json({ code: "runtime_unavailable" }, 503);
  }
}
