import { readJson } from "../contracts";
import type { JobAuthority } from "./runner";

/**
 * Generic authority transport. Paths, HTTPS origin and service secret must
 * come from operator configuration. The authenticated server owns all lease,
 * instance, tenant and user permission checks. No request-derived URLs.
 */
export function createHttpsAuthority(config: {
  origin: string; claimPath: string; completePath: string; token: string;
}): JobAuthority {
  const base = new URL(config.origin);
  if (base.protocol !== "https:" || base.username || base.password ||
      config.origin !== base.origin || !/^[\x21-\x7e]{1,2048}$/.test(config.token))
    throw new Error("invalid_authority_config");
  function endpoint(path: string): string {
    if (!/^\/[A-Za-z0-9_/-]+$/.test(path) || path.startsWith("//")) throw new Error("invalid_authority_path");
    const result = new URL(path, base.origin);
    if (result.origin !== base.origin) throw new Error("invalid_authority_path");
    return result.href;
  }
  const claimUrl = endpoint(config.claimPath);
  const completeUrl = endpoint(config.completePath);
  const token = config.token;
  async function send(url: string, value: unknown, signal: AbortSignal, idempotencyKey?: string) {
    const response = await fetch(url, {
      method: "POST",
      body: JSON.stringify(value),
      redirect: "manual",
      signal,
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
        ...(idempotencyKey && { "Idempotency-Key": idempotencyKey }),
      },
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw new Error("authority_rejected");
    }
    return readJson(response, 48_000, true);
  }
  return {
    claim(jobId, signal) { return send(claimUrl, { jobId }, signal); },
    async complete(fence, key, result, signal) {
      const response = await send(completeUrl, { fence, result }, signal, key);
      if (typeof response !== "object" || response === null || !("state" in response)) return "retry";
      if (response.state === "accepted" || response.state === "terminal") return response.state;
      return "retry";
    },
  };
}
