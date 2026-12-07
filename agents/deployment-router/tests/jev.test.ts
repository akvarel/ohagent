import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AgentRouter, Registry, JevServiceSelector, jevInput, jevSelection } from '../src/index.ts';
import { createJevSelector, createJevService } from '../src/jev-node.ts';
import { snapshot, principal, task, now, fixtureProvider } from './fixtures.ts';

test('real pinned SDK selects a model/deployment tuple with a clearly labelled fixture provider', async () => {
  let observed = '';
  const selector = createJevSelector(fixtureProvider(request => { observed = JSON.stringify(request); }));
  const receipt = await new AgentRouter(new Registry(snapshot()), selector, {}, { clock: () => now }).route(principal(), task());
  assert.equal(receipt.selected!.deployment_id, 'edge');
  assert.equal(receipt.selected!.model_id, 'text-large');
  assert.ok(receipt.selector.includes('fixture-not-live-jev'));
  assert.ok(!observed.includes('Source material'));
  assert.ok(!observed.includes('tenant_id'));
  assert.ok(!observed.includes('trusted-analyst'));
});

test('portable service selector interoperates with the pinned SDK private handler', async () => {
  const selector = new JevServiceSelector(createJevService(fixtureProvider()));
  const receipt = await new AgentRouter(new Registry(snapshot()), selector, {}, { clock: () => now }).route(principal(), task());
  assert.equal(receipt.selected!.model_id, 'text-large');
});

test('provider errors and invented choices fail closed through SDK and service paths', async () => {
  for (const provider of [
    { name: 'failed-fixture', async decide() { throw Error('private-provider-error'); } },
    { name: 'invented-fixture', async decide() { return { answers: { tool: {
      type: 'choice', choice: 'not-registered', probabilities: { 'not-registered': 1 }, confidence: 1,
    } } }; } },
  ]) {
    for (const selector of [createJevSelector(provider), new JevServiceSelector(createJevService(provider))]) {
      const receipt = await new AgentRouter(new Registry(snapshot()), selector, {}, { clock: () => now }).route(principal(), task());
      assert.equal(receipt.status, 'no_decision');
      assert.ok(!JSON.stringify(receipt).includes('private-provider-error'));
    }
  }
});

test('private Jev service rejects malformed/injected requests before calling a provider', async () => {
  let calls = 0;
  const service = createJevService(fixtureProvider(() => { calls++; }));
  assert.equal((await service.fetch(new Request('https://private/route'))).status, 404);
  for (const payload of [{ request: 'x', candidates: [] }, { ...jevInput(task(), []), tenant_id: 'beta' }]) {
    const response = await service.fetch(new Request('https://private/route', { method: 'POST', body: JSON.stringify(payload) }));
    assert.equal(response.status, 503);
  }
  assert.equal(calls, 0);
});

test('raw JevRouter fallback and confirmation receipts cannot authorize execution', () => {
  const base = { mode: 'decision_only', status: 'selected', decision_id: 'x',
    execution: { enabled: false, status: 'not_started' }, fallback: { type: null, reason: null },
    decision: { selected: 'c0', jev_choice: 'c0', candidates: [{ id: 'c0', jev_confidence: 1, router: { filtered: false } }] } };
  assert.throws(() => jevSelection({ ...base, status: 'needs_confirmation' }, []), /invalid_selection/);
  assert.throws(() => jevSelection({ ...base, fallback: { type: 'manual_review', reason: 'unsafe fallback' } }, []), /invalid_selection/);
  assert.throws(() => jevSelection(base, []), /invalid_selection/);
});
