import { ProviderError } from "@standardagents/spec";
import type { ErrorOrigin, ProviderErrorCode } from "@standardagents/spec";

export type ProviderFailure = {
  type: "provider_failure"; threadId: string; nested: boolean; method: "stream" | "generate";
  origin: ErrorOrigin; upstream?: string; code: ProviderErrorCode; retryable: boolean;
  statusCode?: number; retryAfter?: number;
};

function normalizeCode(value: unknown): ProviderErrorCode {
  switch (value) {
    case "rate_limit": case "invalid_request": case "auth_error": case "server_error": case "timeout": return value;
    default: return "unknown";
  }
}

// A consumed error chunk carries a diagnostic code, not authority to
// automatically retry an inference that has already started streaming.
export class ProviderStreamFailure extends Error {
  constructor(message: string, readonly code?: string) { super(message); }
}

export function failureFields(error: unknown, safe: (value: string) => boolean) {
  // The packed provider may depend on a different physical SDK copy.
  // Read only data properties, never a foreign retry getter or cause.
  if (!(error instanceof Error)) return;
  const field = (name: string): unknown => Object.getOwnPropertyDescriptor(error, name)?.value;
  if (!(error instanceof ProviderStreamFailure) && !(error instanceof ProviderError) &&
      !(field("name") === "ProviderError" && Object.hasOwn(error, "code"))) return;
  const code = normalizeCode(field("code"));
  const status = field("statusCode"), delay = field("retryAfter");
  const origin = field("origin"), upstream = field("upstream");
  return {
    code,
    retryable: code === "rate_limit" || code === "server_error" || code === "timeout",
    ...(typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599 ? {statusCode:status} : {}),
    ...(typeof delay === "number" && Number.isFinite(delay) && delay >= 0 ? {retryAfter:delay} : {}),
    ...(typeof origin === "string" && /^(?:platform-router|runtime|(?:provider|hook|tool):[\w@./-]{1,128})$/.test(origin)
        && safe(origin) ? {origin:origin as ErrorOrigin} : {}),
    ...(typeof upstream === "string" && /^[\w@./:-]{1,128}$/.test(upstream) && safe(upstream) ? {upstream} : {}),
  };
}

export function providerFailure(error: unknown, boundary: string, threadId: string, nested: boolean,
  method: ProviderFailure["method"], secrets: readonly string[], known: Record<string,string>): ProviderFailure | undefined {
  const values = [...secrets,...Object.values(known)].filter(Boolean);
  const safe = (value:string) => !values.some(secret => value.includes(secret));
  const fields = failureFields(error,safe);
  if (!fields) return;
  const name = typeof boundary === "string" && /^[\w@./-]{1,128}$/.test(boundary) && safe(boundary)
    ? boundary : "unknown";
  return {type:"provider_failure",threadId,nested,method,origin:`provider:${name}` as ErrorOrigin,...fields};
}
