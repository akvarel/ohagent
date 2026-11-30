import type { Principal, RegistrySnapshot, TaskRequest, Selector } from '../src/index.ts';
import type { JevProvider, JevRouteRequest } from 'jevrouter';

export const now = 1_796_070_000_000;
export function snapshot(): RegistrySnapshot {
  return {
    schema_version: 1, revision: 1,
    agents: [{ tenant_id: 'alpha', id: 'analyst', version: '1',
      description: 'Analyze supplied text and extract evidence', skills: ['analysis'],
      permissions: ['materials.read'], model_ids: ['text-small', 'text-large'] }],
    models: [
      { tenant_id: 'alpha', id: 'text-small', capabilities: ['text'], context_tokens: 8000,
        regions: ['eu'], available: true, description: 'Fast text specialist' },
      { tenant_id: 'alpha', id: 'text-large', capabilities: ['text', 'structured-output'],
        context_tokens: 64000, regions: ['eu'], available: true, description: 'Long-context text model' },
    ],
    deployments: [{ tenant_id: 'alpha', id: 'local', agent_id: 'analyst', agent_version: '1',
      runtime: 'jcode', target_ref: 'trusted-analyst', region: 'eu', model_ids: ['text-small'],
      verified: true, healthy: true, expires_at: now + 60_000, available_slots: 1 },
    { tenant_id: 'alpha', id: 'edge', agent_id: 'analyst', agent_version: '1',
      runtime: 'cloudflare', target_ref: 'ANALYST', region: 'eu', model_ids: ['text-large'],
      verified: true, healthy: true, expires_at: now + 60_000, available_slots: 1 }],
  };
}
export function principal(): Principal {
  return { tenant_id: 'alpha', subject: 'owner', permissions: ['materials.read'],
    allowed_model_ids: ['text-small', 'text-large'], allowed_regions: ['eu'],
    allowed_runtimes: ['jcode', 'cloudflare'] };
}
export function task(): TaskRequest {
  return { task_id: 'task-1', request: 'Analyze the supplied text', skills: ['analysis'],
    capabilities: ['text'], min_context_tokens: 1000, input: { text: 'Source material' } };
}
export function firstSelector(): Selector {
  return { name: 'fixture-only', async select(_task, candidates) {
    return { candidate_id: candidates[0]!.id, confidence: 1, decision_id: 'fixture-decision' };
  } };
}

export function fixtureProvider(record?: (request: JevRouteRequest) => void): JevProvider {
  return { name: 'fixture-not-live-jev', async decide(request) {
    record?.(request);
    const candidate = request.candidates.find(candidate => candidate.description.includes('Long-context')) ?? request.candidates[0]!;
    return { answers: { tool: { type: 'choice', choice: candidate.id,
      probabilities: Object.fromEntries(request.candidates.map(item => [item.id, item.id === candidate.id ? 1 : 0])),
      confidence: 1 } } };
  } };
}
