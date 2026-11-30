import { AgentRouter, JcodeAdapter, Registry } from '../src/index.ts';
import { createJevSelector } from '../src/jev-node.ts';
import { snapshot, principal, task, fixtureProvider } from '../tests/fixtures.ts';

// Reproducible offline host example. Jcode can run this trusted Node entrypoint.
// A production host supplies authenticated context and existing JcodeBridge
// model invocation inside the handler, never a new direct inference client.
const data = snapshot();
for (const deployment of data.deployments) deployment.expires_at = Date.now() + 60_000;
const events: string[] = [];
const router = new AgentRouter(new Registry(data), createJevSelector(fixtureProvider()), {
  jcode: new JcodeAdapter({ 'trusted-analyst': async invocation => ({
    ...invocation.identity,
    output: { evidence: 'fixture-no-model-inference', received: invocation.input },
  }) }),
}, { events: async event => { events.push(event.type); } });
const executed = await router.run(principal(), { ...task(), required_model_id: 'text-small' });
process.stdout.write(`${JSON.stringify({ ...executed, events })}\n`);
