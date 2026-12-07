import { boundedJson, executionSchema, invocationSchema, parse, readJson, RoutingError } from './contracts.ts';
import type { ExecutionResult, Executor, Invocation, ServiceBinding } from './contracts.ts';

export type TrustedHandler = (invocation: Invocation, signal: AbortSignal) => Promise<ExecutionResult>;

/** Runs only handlers supplied by the trusted Jcode host, not uploaded JS. */
export class JcodeAdapter implements Executor {
  #handlers: ReadonlyMap<string, TrustedHandler>;
  constructor(handlers: Record<string, TrustedHandler>) { this.#handlers = new Map(Object.entries(handlers)); }
  async execute(target_ref: string, invocation: Invocation, signal: AbortSignal): Promise<ExecutionResult> {
    const handler = this.#handlers.get(target_ref);
    if (!handler) throw new RoutingError('target_unavailable');
    signal.throwIfAborted();
    return handler(invocation, signal);
  }
}

/** Binding keys are operator-owned. No task/candidate can inject a network endpoint. */
export class WorkerAdapter implements Executor {
  #bindings: ReadonlyMap<string, ServiceBinding>;
  constructor(bindings: Record<string, ServiceBinding>) { this.#bindings = new Map(Object.entries(bindings)); }
  async execute(target_ref: string, invocation: Invocation, signal: AbortSignal): Promise<ExecutionResult> {
    const binding = this.#bindings.get(target_ref);
    if (!binding) throw new RoutingError('target_unavailable');
    signal.throwIfAborted();
    const response = await binding.fetch(new Request('https://agent.internal/invoke', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: boundedJson(invocation), signal, redirect: 'manual',
    }));
    if (!response.ok) throw new RoutingError('execution_failed');
    return parse(executionSchema, await readJson(response), 'invalid_execution_result');
  }
}

/** For a private service binding only. This is not a public authentication layer. */
export function createAgentService(handler: TrustedHandler): ServiceBinding {
  return { async fetch(request) {
    if (request.method !== 'POST' || new URL(request.url).pathname !== '/invoke') return new Response(null, { status: 404 });
    try {
      const invocation = parse(invocationSchema, await readJson(new Response(request.body)), 'invalid_invocation');
      const result = await handler(invocation, request.signal);
      return Response.json(parse(executionSchema, result, 'invalid_execution_result'));
    } catch { return Response.json({ code: 'execution_failed' }, { status: 400 }); }
  } };
}
