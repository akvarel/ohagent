import { ProviderError } from "@standardagents/spec";

/** Only the resolved connection configuration for this provider attempt. No
 * enumeration of instance bindings or other threads' environment values. */
export function providerSecretValues(factory: unknown, config: Record<string, unknown>): string[] {
  const definition = factory as { configSlots?: Record<string, { type?: string }>;
    providerDefinition?: { config?: Record<string, unknown> } };
  const values = new Set<string>();
  const collect = (value: unknown, seen = new Set<object>()) => {
    if (typeof value === "string" && value) values.add(value);
    else if (value && typeof value === "object" && !seen.has(value)) {
      seen.add(value);
      for (const child of Object.values(value)) collect(child, seen);
    }
  };
  function walk(value: unknown, source: unknown, secret: boolean) {
    if (secret) { collect(value); return; }
    if (!source || typeof source !== "object" || Array.isArray(source)) return;
    const node = source as Record<string, unknown>;
    if (node.type === "env") {
      if (node.valueType === "secret" || node.valueType === undefined) collect(value);
      return;
    }
    if (node.type === "const" || !value || typeof value !== "object" || Array.isArray(value)) return;
    for (const [name, child] of Object.entries(node)) {
      if (Object.hasOwn(value, name)) walk((value as Record<string, unknown>)[name], child, false);
    }
  }
  for (const [name, value] of Object.entries(config)) {
    walk(value, definition.providerDefinition?.config?.[name],
      name === "apiKey" || definition.configSlots?.[name]?.type === "secret");
  }
  // Treat conventional credential headers as secret even if their source
  // was a constant. Other headers can declare secret env sources above.
  const headers = config.defaultHeaders;
  if (headers && typeof headers === "object") {
    for (const [name, value] of Object.entries(headers)) {
      if (/^(authorization|proxy-authorization|x-api-key|cookie|set-cookie)$/i.test(name)) collect(value);
    }
  }
  return [...values].sort((a,b) => b.length-a.length);
}

/** Never retain the foreign exception's cause, stack or custom response
 * fields when crossing the provider boundary. Keep useful, safe diagnostics. */
export function sanitizeProviderError(error: unknown, secrets: readonly string[], known: Record<string, string> = {}): unknown {
  if (!secrets.length) return error;
  // Respect an existing thread-secret label when it is also a connection
  // credential. Match both sets together, longest-first, so masking a
  // substring cannot prevent the later masking of a longer thread secret.
  const labels = new Map<string, string>();
  for (const [name, value] of Object.entries(known)) if (value && !labels.has(value)) labels.set(value, `[redacted:${name}]`);
  for (const value of secrets) if (!labels.has(value)) labels.set(value, "[redacted:provider]");
  const ordered = [...labels.keys()].sort((a,b) => b.length-a.length);
  const pattern = new RegExp(ordered.map(value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g");
  const mask = (text: string) => text.replace(pattern, match => labels.get(match)!);
  const message = mask(error instanceof Error ? error.message : String(error));
  if (error instanceof ProviderError) {
    // Preserve the typed local retry contract, without its raw cause or
    // upstream response. The call site also classifies retry before masking.
    return new ProviderError(message, ["rate_limit", "invalid_request", "auth_error", "server_error", "timeout", "unknown"].includes(error.code) ? error.code : "unknown",
      Number.isFinite(error.statusCode) ? error.statusCode : undefined,
      Number.isFinite(error.retryAfter) ? error.retryAfter : undefined,
      { origin: error.origin && mask(error.origin) === error.origin ? error.origin : undefined,
        upstream: error.upstream ? mask(error.upstream) : undefined });
  }
  return new Error(message);
}
