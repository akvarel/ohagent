import {
  boundedJson, choiceSchema, executionSchema, freeze, parse, principalSchema, RoutingError, taskSchema,
} from './contracts.ts';
import type {
  CandidateDescription, CandidateTrace, Deployment, Executor, Identity, Invocation, Principal,
  RouteReceipt, RouterEvent, RunResult, Runtime, Selector, TaskRequest,
} from './contracts.ts';
import { Registry } from './registry.ts';

export interface RouterOptions {
  clock?: () => number;
  timeout_ms?: number;
  min_confidence?: number;
  events?: (event: RouterEvent) => Promise<void>;
}
interface Candidate { trace: CandidateTrace; description: CandidateDescription; deployment: Deployment }
interface Plan { receipt: RouteReceipt; candidate: Candidate | null }
const slotKey = (tenant: string, deployment: string) => JSON.stringify([tenant, deployment]);

/** Fail-closed policy is owned here, not delegated to an inference model. */
export class AgentRouter {
  #registry: Registry;
  #selector: Selector;
  #adapters: Partial<Record<Runtime, Executor>>;
  #clock: () => number;
  #timeout: number;
  #confidence: number;
  #events?: RouterOptions['events'];
  #slots = new Map<string, number>();
  #tasks = new Set<string>();

  constructor(registry: Registry, selector: Selector, adapters: Partial<Record<Runtime, Executor>>, options: RouterOptions = {}) {
    this.#registry = registry; this.#selector = selector; this.#adapters = { ...adapters };
    this.#clock = options.clock ?? Date.now;
    this.#timeout = options.timeout_ms ?? 60_000;
    this.#confidence = options.min_confidence ?? 0.55;
    this.#events = options.events;
    if (!Number.isInteger(this.#timeout) || this.#timeout < 1 || this.#timeout > 60_000 ||
        !Number.isFinite(this.#confidence) || this.#confidence < 0 || this.#confidence > 1) {
      throw new RoutingError('invalid_router_options');
    }
  }

  async route(principal: Principal, request: TaskRequest, signal?: AbortSignal): Promise<RouteReceipt> {
    const [actor, task] = this.#inputs(principal, request);
    return this.#bounded(signal, async bounded => {
      const { receipt } = await this.#plan(actor, task, bounded);
      await this.#emit(actor, receipt, receipt.selected ? 'routing.selected' : 'routing.rejected', bounded);
      return receipt;
    });
  }

  /** One invocation, no implicit retries, provider/model fallbacks or arbitrary code loading. */
  async run(principal: Principal, request: TaskRequest, signal?: AbortSignal): Promise<RunResult> {
    const [actor, task] = this.#inputs(principal, request);
    const taskKey = slotKey(actor.tenant_id, task.task_id);
    if (this.#tasks.has(taskKey)) throw new RoutingError('task_in_flight');
    this.#tasks.add(taskKey);
    let actionStarted = false;
    try {
      return await this.#bounded(signal, async bounded => {
        actionStarted = true;
        try {
          const { receipt, candidate } = await this.#plan(actor, task, bounded);
          await this.#emit(actor, receipt, candidate ? 'routing.selected' : 'routing.rejected', bounded);
          if (!candidate || !receipt.selected) throw new RoutingError(receipt.status);
          const adapter = this.#adapters[candidate.deployment.runtime];
          if (!adapter) throw new RoutingError('adapter_unavailable');
          this.#checkPlan(actor, task, receipt, candidate, bounded);
          const key = slotKey(actor.tenant_id, candidate.deployment.id);
          this.#slots.set(key, (this.#slots.get(key) ?? 0) + 1);
          try {
            await this.#emit(actor, receipt, 'execution.started', bounded);
            // Persistence may have waited while the deployment was revoked or expired.
            this.#checkPlan(actor, task, receipt, candidate, bounded, true);
            const identity: Identity = { tenant_id: actor.tenant_id, task_id: task.task_id, ...receipt.selected };
            const invocation: Invocation = freeze({ schema_version: 1, identity, request: task.request, input: task.input });
            let result: RunResult['result'];
            try {
              const output = await adapter.execute(candidate.deployment.target_ref, invocation, bounded);
              this.#throwAborted(bounded);
              result = parse(executionSchema, JSON.parse(boundedJson(output)), 'invalid_execution_result');
              if (Object.entries(identity).some(([key, value]) => result[key as keyof Identity] !== value)) {
                throw new RoutingError('execution_identity');
              }
            } catch (error) {
              this.#throwAborted(bounded);
              const code = error instanceof RoutingError ? error.code : 'execution_failed';
              await this.#emit(actor, receipt, 'execution.failed', bounded, code);
              throw new RoutingError(code);
            }
            await this.#emit(actor, receipt, 'execution.completed', bounded);
            return { status: 'executed', verification: 'not_performed', route: receipt, result };
          } finally {
            const remaining = (this.#slots.get(key) ?? 1) - 1;
            if (remaining === 0) this.#slots.delete(key); else this.#slots.set(key, remaining);
          }
        } finally { this.#tasks.delete(taskKey); }
      });
    } finally {
      // The response can time out before an executor observes cancellation.
      // Do not allow the same task to run again while that work is still alive.
      if (!actionStarted) this.#tasks.delete(taskKey);
    }
  }

  #inputs(principal: Principal, request: TaskRequest): [Principal, TaskRequest] {
    const actor = freeze(parse(principalSchema, principal, 'invalid_principal'));
    // JSON round-trip detaches caller-owned values and rejects cycles/oversized input.
    const task = freeze(parse(taskSchema, JSON.parse(boundedJson(request)), 'invalid_task'));
    return [actor, task];
  }

  #candidates(actor: Principal, task: TaskRequest, ownSlot?: string): Candidate[] {
    const view = this.#registry.view(actor.tenant_id);
    const agents = new Map(view.agents.map(agent => [agent.id, agent]));
    const models = new Map(view.models.map(model => [model.id, model]));
    const candidates: Candidate[] = [];
    for (const deployment of view.deployments) {
      const agent = agents.get(deployment.agent_id)!;
      for (const model_id of deployment.model_ids) {
        const model = models.get(model_id)!;
        const reasons: string[] = [];
        if (!deployment.verified) reasons.push('unverified');
        if (!deployment.healthy) reasons.push('unhealthy');
        if (deployment.expires_at <= this.#clock()) reasons.push('expired');
        const key = slotKey(actor.tenant_id, deployment.id);
        const reserved = (this.#slots.get(key) ?? 0) - (ownSlot === key ? 1 : 0);
        if (deployment.available_slots <= reserved) reasons.push('capacity');
        if (!actor.allowed_runtimes.includes(deployment.runtime)) reasons.push('runtime');
        if (!actor.allowed_regions.includes(deployment.region) || !model.regions.includes(deployment.region)) reasons.push('region');
        if (!actor.allowed_model_ids.includes(model.id) || (task.required_model_id !== undefined && task.required_model_id !== model.id)) reasons.push('model');
        if (!model.available) reasons.push('model_unavailable');
        if (agent.permissions.some(permission => !actor.permissions.includes(permission))) reasons.push('permissions');
        if (task.skills.some(skill => !agent.skills.includes(skill))) reasons.push('skills');
        if (task.capabilities.some(capability => !model.capabilities.includes(capability))) reasons.push('capabilities');
        if (model.context_tokens < task.min_context_tokens) reasons.push('context');
        const { tenant_id: _tenant, regions: _regions, available: _available, ...modelDescription } = model;
        const id = `c${candidates.length}`;
        candidates.push({ deployment,
          trace: { id, agent_id: agent.id, agent_version: agent.version, deployment_id: deployment.id,
            model_id: model.id, runtime: deployment.runtime, region: deployment.region,
            eligible: reasons.length === 0, reasons },
          description: { id, description: agent.description, skills: agent.skills, model: modelDescription,
            runtime: deployment.runtime, region: deployment.region },
        });
      }
    }
    return candidates;
  }

  async #plan(actor: Principal, task: TaskRequest, signal: AbortSignal): Promise<Plan> {
    this.#throwAborted(signal);
    const revision = this.#registry.revision;
    const candidates = this.#candidates(actor, task);
    const eligible = candidates.filter(candidate => candidate.trace.eligible);
    const receipt: RouteReceipt = {
      schema_version: 1, route_id: crypto.randomUUID(), task_id: task.task_id, registry_revision: revision,
      status: 'no_eligible_candidate', selected: null, selector: this.#selector.name,
      confidence: null, decision_id: null, reason: 'no_eligible_candidate', execution: 'not_started',
      candidates: candidates.map(candidate => candidate.trace),
    };
    if (!eligible.length) return { receipt: freeze(receipt), candidate: null };
    const { request, skills, capabilities, min_context_tokens } = task;
    try {
      const choice = parse(choiceSchema, await this.#selector.select(
        freeze({ request, skills, capabilities, min_context_tokens }),
        freeze(eligible.map(candidate => candidate.description)), signal,
      ), 'invalid_selection');
      this.#throwAborted(signal);
      const candidate = eligible.find(candidate => candidate.trace.id === choice.candidate_id);
      receipt.confidence = choice.confidence; receipt.decision_id = choice.decision_id;
      if (!candidate || choice.confidence < this.#confidence) throw new RoutingError('invalid_selection');
      const { agent_id, agent_version, deployment_id, model_id } = candidate.trace;
      receipt.status = 'selected'; receipt.reason = null;
      receipt.selected = { agent_id, agent_version, deployment_id, model_id };
      return { receipt: freeze(receipt), candidate };
    } catch {
      this.#throwAborted(signal);
      receipt.status = 'no_decision'; receipt.reason = 'selector_unavailable_or_rejected';
      return { receipt: freeze(receipt), candidate: null };
    }
  }

  #checkPlan(actor: Principal, task: TaskRequest, receipt: RouteReceipt, selected: Candidate, signal: AbortSignal, reserved = false): void {
    this.#throwAborted(signal);
    if (this.#registry.revision !== receipt.registry_revision) throw new RoutingError('registry_changed');
    const ownSlot = reserved ? slotKey(actor.tenant_id, selected.deployment.id) : undefined;
    const candidate = this.#candidates(actor, task, ownSlot).find(candidate => candidate.trace.id === selected.trace.id);
    if (!candidate?.trace.eligible) throw new RoutingError('candidate_unavailable');
  }

  async #emit(actor: Principal, receipt: RouteReceipt, type: RouterEvent['type'], signal: AbortSignal, code?: string): Promise<void> {
    this.#throwAborted(signal);
    if (!this.#events) return;
    try {
      await this.#events(freeze({ schema_version: 1, event_id: crypto.randomUUID(), route_id: receipt.route_id,
        task_id: receipt.task_id, tenant_id: actor.tenant_id, occurred_at: this.#clock(),
        registry_revision: receipt.registry_revision, selected: receipt.selected, type, ...(code ? { code } : {}),
      }));
    } catch { throw new RoutingError('journal_unavailable'); }
    this.#throwAborted(signal);
  }

  #throwAborted(signal: AbortSignal): void {
    if (signal.aborted) throw signal.reason instanceof RoutingError ? signal.reason : new RoutingError('cancelled');
  }

  async #bounded<T>(parent: AbortSignal | undefined, action: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    const cancel = () => controller.abort(new RoutingError('cancelled'));
    if (parent?.aborted) cancel();
    parent?.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(() => controller.abort(new RoutingError('timeout')), this.#timeout);
    let rejectAbort: (() => void) | undefined;
    try {
      this.#throwAborted(controller.signal);
      const aborted = new Promise<never>((_resolve, reject) => {
        rejectAbort = () => reject(controller.signal.reason);
        controller.signal.addEventListener('abort', rejectAbort, { once: true });
      });
      return await Promise.race([action(controller.signal), aborted]);
    } finally {
      clearTimeout(timer);
      parent?.removeEventListener('abort', cancel);
      if (rejectAbort) controller.signal.removeEventListener('abort', rejectAbort);
    }
  }
}
