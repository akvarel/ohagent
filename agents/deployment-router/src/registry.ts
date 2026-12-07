import { freeze, parse, registrySchema, RoutingError } from './contracts.ts';
import type { RegistrySnapshot } from './contracts.ts';

const key = (tenant: string, id: string) => JSON.stringify([tenant, id]);

function checked(input: unknown): RegistrySnapshot {
  const snapshot = parse(registrySchema, input, 'invalid_registry');
  const agents = new Map(snapshot.agents.map(agent => [key(agent.tenant_id, agent.id), agent]));
  const models = new Map(snapshot.models.map(model => [key(model.tenant_id, model.id), model]));
  const deployments = new Set(snapshot.deployments.map(deployment => key(deployment.tenant_id, deployment.id)));
  if (agents.size !== snapshot.agents.length || models.size !== snapshot.models.length || deployments.size !== snapshot.deployments.length) {
    throw new RoutingError('invalid_registry');
  }
  for (const agent of snapshot.agents) {
    if (agent.model_ids.some(id => !models.has(key(agent.tenant_id, id)))) throw new RoutingError('invalid_registry');
  }
  for (const deployment of snapshot.deployments) {
    const agent = agents.get(key(deployment.tenant_id, deployment.agent_id));
    if (!agent || agent.version !== deployment.agent_version || deployment.model_ids.some(id => !agent.model_ids.includes(id))) {
      throw new RoutingError('invalid_registry');
    }
  }
  return freeze(snapshot);
}

/** Host-controlled snapshot. No self-registration or caller-authored trust metadata. */
export class Registry {
  #snapshot: RegistrySnapshot;
  constructor(snapshot: unknown) { this.#snapshot = checked(snapshot); }

  get revision(): number { return this.#snapshot.revision; }

  replace(snapshot: unknown): void {
    const next = checked(snapshot);
    if (next.revision <= this.#snapshot.revision) throw new RoutingError('registry_revision');
    this.#snapshot = next;
  }

  /** tenant_id must come from an authenticated host, never from a task body. */
  view(tenant_id: string): RegistrySnapshot {
    return freeze({
      schema_version: 1, revision: this.#snapshot.revision,
      agents: this.#snapshot.agents.filter(agent => agent.tenant_id === tenant_id),
      models: this.#snapshot.models.filter(model => model.tenant_id === tenant_id),
      deployments: this.#snapshot.deployments.filter(deployment => deployment.tenant_id === tenant_id),
    });
  }
}
