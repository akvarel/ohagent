import { JevRouter } from 'jevrouter';
import type { JevProvider } from 'jevrouter';
import { z } from 'zod';
import { boundedJson, parse, readJson, RoutingError } from './contracts.ts';
import type { CandidateDescription, SelectionTask, Selector, ServiceBinding } from './contracts.ts';
import { jevInput, jevSelection } from './jev-service.ts';

// JevRouter's public entry imports filesystem/process modules. Keep it in this
// separate Node entrypoint, not in the portable index or a Worker bundle.
function upstream(provider: JevProvider): JevRouter {
  return new JevRouter(provider, {
    min_confidence: 0.55, require_verified_candidates: true,
    allowed_risk_levels: ['low'], confirmation_risk_levels: [],
    required_permissions: [], allow_unavailable_fallback: false,
    single_stage_max_candidates: 32, top_k: 8,
  });
}

export function createJevSelector(provider: JevProvider): Selector {
  const router = upstream(provider);
  return { name: `jevrouter:${provider.name}`, async select(task: SelectionTask, candidates: CandidateDescription[], signal: AbortSignal) {
    signal.throwIfAborted();
    const input = jevInput(task, candidates);
    const result = await router.route(input, input.candidates as Parameters<JevRouter['route']>[1]);
    signal.throwIfAborted();
    return jevSelection(result, candidates);
  } };
}

// The service is decision-only and reachable through a trusted host transport.
// Do not mount this handler on a public listener without host authentication.
const inputSchema = z.object({
  request: z.string().min(1).max(8000),
  context: z.object({ skills: z.array(z.string()).max(100), capabilities: z.array(z.string()).max(100),
    min_context_tokens: z.number().int().positive() }).strict(),
  actor_permissions: z.array(z.string()).length(0),
  candidates: z.array(z.object({
    id: z.string().regex(/^c\d+$/), name: z.string(), type: z.literal('subagent'),
    description: z.string().min(1).max(16000),
    verification: z.object({ status: z.literal('verified'), source: z.literal('orangehat-trusted-registry') }).strict(),
    availability: z.object({ available: z.literal(true) }).strict(),
    permissions: z.array(z.string()).length(0),
    risk: z.object({ level: z.literal('low'), categories: z.array(z.literal('decision_only')).length(1) }).strict(),
    execution: z.object({ mode: z.literal('subagent'), dry_run: z.literal(true) }).strict(),
    policy: z.object({ requires_confirmation: z.literal(false) }).strict(),
  }).strict()).min(1).max(1000),
}).strict();

export function createJevService(provider: JevProvider): ServiceBinding {
  const router = upstream(provider);
  return { async fetch(request) {
    if (request.method !== 'POST' || new URL(request.url).pathname !== '/route') return new Response(null, { status: 404 });
    try {
      request.signal.throwIfAborted();
      const input = parse(inputSchema,
        await readJson(new Response(request.body), 524_288), 'invalid_selection');
      if (new Set(input.candidates.map(candidate => candidate.id)).size !== input.candidates.length) throw new RoutingError('invalid_selection');
      const result = await router.route(input, input.candidates);
      request.signal.throwIfAborted();
      // Do not leak raw provider envelopes, prompts or usage into the host response.
      const safe = { decision_id: result.decision_id, mode: result.mode, status: result.status,
        execution: result.execution, fallback: { type: result.fallback.type, reason: result.fallback.type ? 'selection_rejected' : null },
        decision: result.decision };
      return new Response(boundedJson(safe, 524_288), { headers: { 'Content-Type': 'application/json' } });
    } catch { return Response.json({ code: 'selector_unavailable' }, { status: 503 }); }
  } };
}
