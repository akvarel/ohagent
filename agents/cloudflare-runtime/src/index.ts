import { HttpError, handle, identitySchema, invocationSchema, json, parse, readJson } from "./contracts";
import type { Identity } from "./contracts";
import type { Env } from "./catalog";
export { AgentRun } from "./run";

const WAIT_MS = 20_000;

function stub(identity: Identity, env: Env): DurableObjectStub {
  // JSON tuple encoding prevents delimiter collisions between tenants and tasks.
  return env.RUNS.get(env.RUNS.idFromName(JSON.stringify([identity.tenant_id, identity.task_id])));
}

function send(target: DurableObjectStub, path: string, value: unknown): Promise<Response> {
  return target.fetch("https://run.internal" + path, {
    method: "POST",
    body: JSON.stringify(value),
    headers: { "Content-Type": "application/json" },
  });
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    function onAbort() { clearTimeout(timer); reject(signal.reason); }
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return handle(async () => {
      if (request.method !== "POST") throw new HttpError(405, "method_not_allowed");
      const path = new URL(request.url).pathname;
      if (path === "/runs/status" || path === "/runs/cancel") {
        const identity = parse(identitySchema, await readJson(request));
        return send(stub(identity, env), path, identity);
      }
      if (path !== "/runs" && path !== "/invoke") throw new HttpError(404, "not_found");
      const invocation = parse(invocationSchema, await readJson(request));
      const target = stub(invocation.identity, env);
      let response = await send(target, "/runs", invocation);
      if (path === "/runs" || !response.ok) return response;
      // Wire-compatible with the deployment-router WorkerAdapter. A caller
      // disconnect abandons only the wait; cancel via /runs/cancel if desired.
      const deadline = Date.now() + WAIT_MS;
      do {
        const state = await response.json<{ status: string; output?: unknown; code?: string }>();
        if (state.status === "succeeded") return json({ ...invocation.identity, output: state.output });
        if (state.status === "cancelled") throw new HttpError(409, "run_cancelled");
        if (state.status === "failed") throw new HttpError(502, state.code ?? "run_failed");
        if (Date.now() >= deadline) break;
        await delay(200, request.signal);
        response = await send(target, "/runs/status", invocation.identity);
        if (!response.ok) return response;
      } while (true);
      return json({ code: "run_pending", identity: invocation.identity }, 504);
    });
  },
} satisfies ExportedHandler<Env>;
