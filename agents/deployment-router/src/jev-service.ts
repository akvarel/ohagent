import { z } from 'zod';
import { boundedJson, parse, readJson, RoutingError } from './contracts.ts';
import type { CandidateDescription, Selection, SelectionTask, Selector, ServiceBinding } from './contracts.ts';
import type { CapabilityManifest, RouteInput } from 'jevrouter';

/** Uses the upstream JevRouter /route wire contract without importing Node code into Workers. */
export function jevInput(task: SelectionTask, candidates: CandidateDescription[]): RouteInput {
  return {
    request: task.request,
    context: { skills: task.skills, capabilities: task.capabilities, min_context_tokens: task.min_context_tokens },
    actor_permissions: [],
    candidates: candidates.map((candidate): CapabilityManifest => ({
      id: candidate.id, name: candidate.id, type: 'subagent',
      description: `${candidate.description}\n${JSON.stringify({ skills: candidate.skills, model: candidate.model,
        runtime: candidate.runtime, region: candidate.region })}`,
      verification: { status: 'verified', source: 'orangehat-trusted-registry' },
      availability: { available: true }, permissions: [],
      risk: { level: 'low', categories: ['decision_only'] },
      execution: { mode: 'subagent', dry_run: true },
      policy: { requires_confirmation: false },
    })),
  };
}

const receiptSchema = z.object({
  decision_id: z.string().min(1).max(200), mode: z.literal('decision_only'), status: z.literal('selected'),
  execution: z.object({ enabled: z.literal(false), status: z.literal('not_started') }),
  fallback: z.object({ type: z.null(), reason: z.null() }),
  decision: z.object({
    selected: z.string(), jev_choice: z.string(),
    candidates: z.array(z.object({ id: z.string(), jev_confidence: z.number().finite().min(0).max(1),
      router: z.object({ filtered: z.literal(false) }).or(z.object({ filtered: z.literal(true) })),
    })),
  }),
});

export function jevSelection(raw: unknown, candidates: CandidateDescription[]): Selection {
  const result = parse(receiptSchema, raw, 'invalid_selection');
  const selected = result.decision.selected;
  const candidate = result.decision.candidates.find(candidate => candidate.id === selected);
  if (selected !== result.decision.jev_choice || !candidates.some(candidate => candidate.id === selected) ||
      !candidate || candidate.router.filtered) throw new RoutingError('invalid_selection');
  return { candidate_id: selected, confidence: candidate.jev_confidence, decision_id: result.decision_id };
}

export class JevServiceSelector implements Selector {
  readonly name: string;
  #service: ServiceBinding;
  constructor(service: ServiceBinding, name = 'jevrouter-service') { this.#service = service; this.name = name; }
  async select(task: SelectionTask, candidates: CandidateDescription[], signal: AbortSignal): Promise<Selection> {
    signal.throwIfAborted();
    const response = await this.#service.fetch(new Request('https://jevrouter.internal/route', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: boundedJson(jevInput(task, candidates)), signal, redirect: 'manual',
    }));
    if (!response.ok) throw new RoutingError('selector_unavailable');
    return jevSelection(await readJson(response, 524_288), candidates);
  }
}
