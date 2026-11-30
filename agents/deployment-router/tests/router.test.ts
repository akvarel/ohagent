import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AgentRouter, Registry, JcodeAdapter, WorkerAdapter, RoutingError } from '../src/index.ts';
import { snapshot, principal, task, firstSelector, now } from './fixtures.ts';
import type { Invocation, RouterEvent, Selector } from '../src/index.ts';

const options = () => ({ clock: () => now, timeout_ms: 1000 });
const result = (invocation: Invocation) => ({ ...invocation.identity, output: { summary: 'Checked source' } });

test('registry is immutable, tenant-scoped and rejects duplicates and dangling model references', () => {
  const data = snapshot();
  const registry = new Registry(data);
  data.agents[0]!.description = 'mutated';
  assert.notEqual(registry.view('alpha').agents[0]!.description, 'mutated');
  assert.deepEqual(registry.view('beta').deployments, []);
  assert.throws(() => { registry.view('alpha').agents[0]!.description = 'mutated'; });
  const duplicate = snapshot();
  duplicate.agents.push(duplicate.agents[0]!);
  assert.throws(() => new Registry(duplicate), /invalid_registry/);
  const dangling = snapshot();
  dangling.deployments[0]!.model_ids = ['not-registered'];
  assert.throws(() => new Registry(dangling), /invalid_registry/);
  assert.throws(() => registry.replace(snapshot()), /registry_revision/);
});

test('selects an eligible agent/deployment/model tuple and keeps routing separate from execution', async () => {
  const router = new AgentRouter(new Registry(snapshot()), firstSelector(), {}, options());
  const receipt = await router.route(principal(), task());
  assert.equal(receipt.status, 'selected');
  assert.equal(receipt.selected!.agent_id, 'analyst');
  assert.equal(receipt.selected!.model_id, 'text-small');
  assert.equal(receipt.execution, 'not_started');
  assert.equal(receipt.registry_revision, 1);
});

test('foreign tenants never reach the selector or rejection trace', async () => {
  const data = snapshot();
  const foreign = snapshot();
  for (const agent of foreign.agents) agent.tenant_id = 'beta';
  for (const model of foreign.models) model.tenant_id = 'beta';
  for (const deployment of foreign.deployments) deployment.tenant_id = 'beta';
  data.agents.push(...foreign.agents);
  data.models.push(...foreign.models);
  data.deployments.push(...foreign.deployments);
  let observed = '';
  const selector: Selector = { name: 'fixture-only', async select(request, candidates) {
    observed = JSON.stringify({ request, candidates });
    return { candidate_id: candidates[0]!.id, confidence: 1, decision_id: 'fixture' };
  } };
  const receipt = await new AgentRouter(new Registry(data), selector, {}, options()).route(principal(), task());
  assert.equal(receipt.candidates.length, 2);
  assert.ok(!JSON.stringify(receipt).includes('beta'));
  assert.ok(!observed.includes('beta'));
  assert.ok(!observed.includes('trusted-analyst'));
  assert.ok(!observed.includes('Source material'));
});

test('hard constraints filter before provider inference and never silently substitute a requested model', async () => {
  let calls = 0;
  const selector: Selector = { name: 'fixture-only', async select() { calls++; throw Error('must not run'); } };
  const router = new AgentRouter(new Registry(snapshot()), selector, {}, options());
  for (const request of [
    { ...task(), required_model_id: 'forbidden' },
    { ...task(), capabilities: ['images'] },
    { ...task(), min_context_tokens: 100_000 },
    { ...task(), skills: ['payments'] },
  ]) assert.equal((await router.route(principal(), request)).status, 'no_eligible_candidate');
  for (const identity of [
    { ...principal(), permissions: [] }, { ...principal(), allowed_regions: [] },
    { ...principal(), allowed_model_ids: [] }, { ...principal(), allowed_runtimes: [] },
  ]) assert.equal((await router.route(identity, task())).status, 'no_eligible_candidate');
  assert.equal(calls, 0);
});

for (const [field, value] of [['healthy', false], ['verified', false], ['expires_at', now], ['available_slots', 0]] as const) {
  test(`rejects deployment ${field}=${value} before selection`, async () => {
    const data = snapshot();
    data.deployments = data.deployments.slice(0, 1);
    Object.assign(data.deployments[0]!, { [field]: value });
    const receipt = await new AgentRouter(new Registry(data), firstSelector(), {}, options()).route(principal(), task());
    assert.equal(receipt.status, 'no_eligible_candidate');
    assert.equal(receipt.candidates[0]!.eligible, false);
  });
}

test('invalid input cannot inject tenant, permissions or endpoints', async () => {
  const router = new AgentRouter(new Registry(snapshot()), firstSelector(), {}, options());
  for (const extra of [{ tenant_id: 'beta' }, { permissions: ['admin'] }, { endpoint: 'http://metadata/' }]) {
    await assert.rejects(router.route(principal(), { ...task(), ...extra }), /invalid_task/);
  }
  await assert.rejects(router.route({ ...principal(), tenant_id: '' }, task()), /invalid_principal/);
});

test('unknown, low-confidence, invalid and failed selector decisions fail closed', async () => {
  for (const selection of [
    { candidate_id: 'invented', confidence: 1, decision_id: 'x' },
    { candidate_id: 'c0', confidence: 0.1, decision_id: 'x' },
    { candidate_id: 'c0', confidence: NaN, decision_id: 'x' },
  ]) {
    const selector: Selector = { name: 'fixture-only', async select() { return selection; } };
    const receipt = await new AgentRouter(new Registry(snapshot()), selector, {}, options()).route(principal(), task());
    assert.equal(receipt.status, 'no_decision');
    assert.equal(receipt.selected, null);
  }
  const selector: Selector = { name: 'fixture-only', async select() { throw Error('secret-provider-body'); } };
  const receipt = await new AgentRouter(new Registry(snapshot()), selector, {}, options()).route(principal(), task());
  assert.equal(receipt.status, 'no_decision');
  assert.ok(!JSON.stringify(receipt).includes('secret-provider-body'));
});

test('Jcode host runs trusted JS handler with exact model and emits safe lifecycle events', async () => {
  const events: RouterEvent[] = [];
  let invoked: Invocation | undefined;
  const adapter = new JcodeAdapter({ 'trusted-analyst': async (invocation) => {
    invoked = invocation; return result(invocation);
  } });
  const router = new AgentRouter(new Registry(snapshot()), firstSelector(), { jcode: adapter }, {
    ...options(), events: async event => { events.push(event); },
  });
  const executed = await router.run(principal(), { ...task(), required_model_id: 'text-small' });
  assert.equal(executed.status, 'executed');
  assert.equal(executed.verification, 'not_performed');
  assert.equal(invoked!.identity.model_id, 'text-small');
  assert.equal(invoked!.input && (invoked!.input as { text: string }).text, 'Source material');
  assert.deepEqual(events.map(event => event.type), ['routing.selected', 'execution.started', 'execution.completed']);
  assert.ok(events.every(event => event.tenant_id === 'alpha'));
  assert.ok(!JSON.stringify(events).includes('Source material'));
});

test('Worker service binding receives the same contract and rejects identity mismatch without retry', async () => {
  let calls = 0;
  const adapter = new WorkerAdapter({ ANALYST: { async fetch(request) {
    calls++;
    const invocation = await request.json() as Invocation;
    return Response.json({ ...result(invocation), tenant_id: 'beta' });
  } } });
  const router = new AgentRouter(new Registry(snapshot()), firstSelector(), { cloudflare: adapter }, options());
  await assert.rejects(router.run(principal(), { ...task(), required_model_id: 'text-large' }), /execution_identity/);
  assert.equal(calls, 1);
});

test('rechecks registry after inference and refuses revoked or replaced candidates', async () => {
  const registry = new Registry(snapshot());
  let executed = false;
  const selector: Selector = { name: 'fixture-only', async select(_request, candidates) {
    const replacement = snapshot(); replacement.revision = 2;
    replacement.deployments[0]!.healthy = false;
    registry.replace(replacement);
    return { candidate_id: candidates[0]!.id, confidence: 1, decision_id: 'fixture' };
  } };
  const router = new AgentRouter(registry, selector, { jcode: new JcodeAdapter({
    'trusted-analyst': async invocation => { executed = true; return result(invocation); },
  }) }, options());
  await assert.rejects(router.run(principal(), task()), /registry_changed/);
  assert.equal(executed, false);
});

test('cancellation and timeout stop dispatch, and local capacity is released after failures', async () => {
  let calls = 0;
  const router = new AgentRouter(new Registry(snapshot()), firstSelector(), { jcode: new JcodeAdapter({
    'trusted-analyst': async () => { calls++; throw new Error('private-error'); },
  }) }, options());
  await assert.rejects(router.run(principal(), task(), AbortSignal.abort()), /cancelled/);
  assert.equal(calls, 0);
  await assert.rejects(router.run(principal(), task()), /execution_failed/);
  await assert.rejects(router.run(principal(), task()), /execution_failed/);
  assert.equal(calls, 2);
  const hanging: Selector = { name: 'fixture-only', select: async () => new Promise(() => {}) };
  const slow = new AgentRouter(new Registry(snapshot()), hanging, {}, { ...options(), timeout_ms: 15 });
  await assert.rejects(slow.route(principal(), task()), /timeout/);
});

test('unavailable adapter and failed event persistence cannot execute an agent', async () => {
  const router = new AgentRouter(new Registry(snapshot()), firstSelector(), {}, options());
  await assert.rejects(router.run(principal(), task()), /adapter_unavailable/);
  let calls = 0;
  const gated = new AgentRouter(new Registry(snapshot()), firstSelector(), { jcode: new JcodeAdapter({
    'trusted-analyst': async invocation => { calls++; return result(invocation); },
  }) }, { ...options(), events: async () => { throw Error('journal failure'); } });
  await assert.rejects(gated.run(principal(), task()), /journal_unavailable/);
  assert.equal(calls, 0);
  assert.ok(new RoutingError('cancelled') instanceof Error);
});

test('cancellation does not free the task or capacity while an uncooperative handler is still running', async () => {
  let release!: () => void;
  let started!: () => void;
  const began = new Promise<void>(resolve => { started = resolve; });
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const router = new AgentRouter(new Registry(snapshot()), firstSelector(), { jcode: new JcodeAdapter({
    'trusted-analyst': async invocation => { started(); await waiting; return result(invocation); },
  }) }, options());
  const controller = new AbortController();
  const running = router.run(principal(), { ...task(), required_model_id: 'text-small' }, controller.signal);
  await began;
  controller.abort();
  await assert.rejects(running, /cancelled/);
  await assert.rejects(router.run(principal(), { ...task(), required_model_id: 'text-small' }), /task_in_flight/);
  const receipt = await router.route(principal(), { ...task(), task_id: 'other', required_model_id: 'text-small' });
  assert.equal(receipt.status, 'no_eligible_candidate');
  release();
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal((await router.route(principal(), { ...task(), required_model_id: 'text-small' })).status, 'selected');
});

test('expired candidates and registry mutations while the start event persists are fenced before invocation', async () => {
  for (const change of ['expiry', 'revision']) {
    const registry = new Registry(snapshot());
    let clock = now;
    let invoked = false;
    const router = new AgentRouter(registry, firstSelector(), { jcode: new JcodeAdapter({
      'trusted-analyst': async invocation => { invoked = true; return result(invocation); },
    }) }, { ...options(), clock: () => clock, events: async event => {
      if (event.type !== 'execution.started') return;
      if (change === 'expiry') clock += 60_000;
      else { const next = snapshot(); next.revision = 2; registry.replace(next); }
    } });
    await assert.rejects(router.run(principal(), task()), /candidate_unavailable|registry_changed/);
    assert.equal(invoked, false);
  }
});

test('model availability, model residency and deployment version assertions are enforced', async () => {
  for (const change of ['model', 'region']) {
    const data = snapshot();
    for (const model of data.models) {
      if (change === 'model') model.available = false;
      else model.regions = ['us'];
    }
    const router = new AgentRouter(new Registry(data), firstSelector(), {}, options());
    assert.equal((await router.route(principal(), task())).status, 'no_eligible_candidate');
  }
  const data = snapshot(); data.deployments[0]!.agent_version = 'different-version';
  assert.throws(() => new Registry(data), /invalid_registry/);
});

test('malformed execution results record a failed event and release the local lease', async () => {
  const events: RouterEvent[] = [];
  const router = new AgentRouter(new Registry(snapshot()), firstSelector(), {
    jcode: { async execute() { return {} as never; } },
  }, { ...options(), events: async event => { events.push(event); } });
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(router.run(principal(), task()), /invalid_execution_result/);
    assert.equal(events.at(-1)!.type, 'execution.failed');
    assert.equal(events.at(-1)!.code, 'invalid_execution_result');
  }
});
