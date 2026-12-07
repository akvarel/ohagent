import { AgentRouter, Registry, WorkerAdapter, JevServiceSelector, createAgentService } from '../src/index.ts';
import { snapshot, principal, task } from './fixtures.ts';
import type { ServiceBinding, Invocation } from '../src/index.ts';

// Test-only entrypoint: a fixed authenticated principal, not a deployable public API.
export default {
  async fetch(_request: Request, env: { JEV: ServiceBinding; ANALYST: ServiceBinding }) {
    const registry = snapshot();
    for (const deployment of registry.deployments) deployment.expires_at = Date.now() + 60_000;
    const router = new AgentRouter(new Registry(registry), new JevServiceSelector(env.JEV), {
      cloudflare: new WorkerAdapter({ ANALYST: env.ANALYST }),
    });
    return Response.json(await router.run(principal(), { ...task(), required_model_id: 'text-large' }));
  },
};

export const agent = {
  async fetch(request: Request) {
    return createAgentService(async (invocation: Invocation) => ({
      ...invocation.identity, output: { source: 'workerd-fixture', input: invocation.input },
    })).fetch(request);
  },
};
