import { DurableObject } from "cloudflare:workers";
import { resolveAgent } from "./catalog";
import type { Env } from "./catalog";
import {
  HttpError, boundedOutput, fingerprint, handle, identitySchema, invocationSchema, json,
  parse, readJson,
} from "./contracts";
import type { Identity, Invocation, Json, ToolCall, ToolResult } from "./contracts";

const STORE_KEY = "run/v1";
const RETENTION_MS = 24 * 60 * 60 * 1000;
const RUN_MS = 45_000;
const WATCHDOG_MS = 10_000;
const MAX_MODEL_STEPS = 4;
const MAX_TOOL_STEPS = 2;

type Phase =
  | { kind: "model" }
  | { kind: "tool"; call: ToolCall }
  | { kind: "running"; token: string; leaseUntil: number }
  | { kind: "succeeded"; output: Json }
  | { kind: "failed"; code: string }
  | { kind: "cancelled" };

type Event = { at: number; type: string };
type Run = {
  identity: Identity;
  digest: string;
  payload?: Invocation;
  createdAt: number;
  expiresAt: number;
  modelSteps: number;
  results: ToolResult[];
  events: Event[];
  phase: Phase;
};

function terminal(phase: Phase): boolean {
  return ["succeeded", "failed", "cancelled"].includes(phase.kind);
}

function view(run: Run) {
  const phase = run.phase;
  return { schema_version: 1, identity: run.identity,
    status: phase.kind === "model" || phase.kind === "tool" ? "queued" : phase.kind,
    created_at: run.createdAt, expires_at: run.expiresAt, events: run.events,
    ...(phase.kind === "succeeded" && { output: phase.output }),
    ...(phase.kind === "failed" && { code: phase.code }),
  };
}

function equalIdentity(a: Identity, b: Identity): boolean {
  return (Object.keys(a) as (keyof Identity)[]).every(key => a[key] === b[key]);
}

export class AgentRun extends DurableObject<Env> {
  #active?: AbortController;

  async #load(): Promise<Run | undefined> { return this.ctx.storage.get<Run>(STORE_KEY); }

  // Persist the alarm first. It cannot enter this object until the short storage
  // gate exits, and every non-terminal checkpoint has a scheduled wake.
  async #save(run: Run, wakeAt: number) {
    await this.ctx.storage.setAlarm(wakeAt);
    await this.ctx.storage.put(STORE_KEY, run);
  }

  async #finish(run: Run, phase: Phase, event: string) {
    run.phase = phase;
    delete run.payload;
    run.results = [];
    run.events.push({ at: Date.now(), type: event });
    await this.#save(run, run.expiresAt);
  }

  override async fetch(req: Request): Promise<Response> {
    return handle(async () => {
      if (req.method !== "POST") throw new HttpError(405, "method_not_allowed");
      const path = new URL(req.url).pathname;
      if (path === "/runs") {
        const input = parse(invocationSchema, await readJson(req));
        const digest = await fingerprint(input);
        return this.ctx.blockConcurrencyWhile(() => handle(async () => {
          const existing = await this.#load();
          if (existing && existing.expiresAt > Date.now()) {
            if (existing.digest !== digest) throw new HttpError(409, "task_id_conflict");
            return json(view(existing), terminal(existing.phase) ? 200 : 202);
          }
          resolveAgent(input).validate(input, this.env);
          const now = Date.now();
          const run: Run = { identity: input.identity, digest, payload: input, createdAt: now,
            expiresAt: now + RETENTION_MS, modelSteps: 0, results: [],
            events: [{ at: now, type: "run.accepted" }], phase: { kind: "model" } };
          await this.#save(run, now + 1);
          return json(view(run), 202);
        }));
      }
      if (path !== "/runs/status" && path !== "/runs/cancel") throw new HttpError(404, "not_found");
      const identity = parse(identitySchema, await readJson(req));
      return this.ctx.blockConcurrencyWhile(() => handle(async () => {
        const run = await this.#load();
        if (!run || run.expiresAt <= Date.now() || !equalIdentity(run.identity, identity))
          throw new HttpError(404, "not_found");
        if (path.endsWith("/cancel") && !terminal(run.phase)) {
          await this.#finish(run, { kind: "cancelled" }, "run.cancelled");
          this.#active?.abort();
        }
        return json(view(run));
      }));
    });
  }

  override async alarm(): Promise<void> {
    const claim = await this.ctx.blockConcurrencyWhile(async () => {
      const run = await this.#load();
      if (!run) return;
      const now = Date.now();
      if (run.expiresAt <= now) {
        await this.ctx.storage.delete(STORE_KEY);
        return;
      }
      const next = run.phase;
      if (terminal(next)) {
        await this.ctx.storage.setAlarm(run.expiresAt);
        return;
      }
      if (next.kind === "running") {
        if (next.leaseUntil > now) {
          await this.ctx.storage.setAlarm(next.leaseUntil);
        } else {
          await this.#finish(run, { kind: "failed", code: "step_interrupted" }, "run.failed");
          this.#active?.abort();
        }
        return;
      }
      if ((next.kind !== "model" && next.kind !== "tool") || !run.payload)
        throw new Error("invalid_run_state");
      if (now >= run.createdAt + RUN_MS ||
          (next.kind === "model" && run.modelSteps >= MAX_MODEL_STEPS)) {
        await this.#finish(run, { kind: "failed", code: "run_limit" }, "run.failed");
        return;
      }
      const token = crypto.randomUUID();
      const leaseUntil = Math.min(now + WATCHDOG_MS, run.createdAt + RUN_MS);
      run.phase = { kind: "running", token, leaseUntil };
      if (next.kind === "model") run.modelSteps++;
      run.events.push({ at: now, type: "step." + next.kind });
      await this.#save(run, leaseUntil);
      const controller = new AbortController();
      this.#active = controller;
      return { next, inv: run.payload, results: run.results, token, leaseUntil, controller };
    });
    if (!claim) return;

    const { next, inv, results, token, leaseUntil, controller } = claim;
    let phase: Phase;
    let result: ToolResult | undefined;
    let timedOut = false;
    const timeout = setTimeout(() => { timedOut = true; controller.abort(); },
      Math.max(0, leaseUntil - Date.now() - 50));
    try {
      const agent = resolveAgent(inv);
      if (next.kind === "tool") {
        const tool = agent.tools.get(next.call.name);
        if (!tool) throw new Error("unregistered_tool");
        result = { call: next.call, output: boundedOutput(tool(inv), 32_000) };
        phase = { kind: "model" };
      } else {
        const decision = await agent.decide(inv, results, this.env, controller.signal);
        if (decision.kind === "tool") {
          if (!agent.tools.has(decision.name)) throw new Error("unregistered_tool");
          phase = results.length >= MAX_TOOL_STEPS || results.some(r => r.call.id === decision.id)
            ? { kind: "failed", code: "tool_limit" }
            : { kind: "tool", call: decision };
        } else {
          phase = { kind: "succeeded", output: boundedOutput(agent.finalize(decision.output, results), 48_000) };
        }
      }
    } catch (error) {
      phase = { kind: "failed", code: timedOut ? "step_timeout" :
        error instanceof HttpError && error.code === "unverified_meter" ? error.code : "step_failed" };
    } finally { clearTimeout(timeout); }
    await this.ctx.blockConcurrencyWhile(async () => {
      if (this.#active === controller) this.#active = undefined;
      const run = await this.#load();
      if (!run || run.phase.kind !== "running" || run.phase.token !== token) return;
      if (Date.now() >= leaseUntil || timedOut) {
        await this.#finish(run, { kind: "failed", code: "step_timeout" }, "run.failed");
      } else if (terminal(phase)) {
        await this.#finish(run, phase, "run." + phase.kind);
      } else {
        if (result) run.results.push(result);
        run.phase = phase;
        await this.#save(run, Date.now() + 1);
      }
    });
  }
}
