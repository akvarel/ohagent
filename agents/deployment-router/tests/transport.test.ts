import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AgentRouter, Registry, WorkerAdapter, JevServiceSelector, JcodeAdapter, createAgentService, boundedJson, readJson } from '../src/index.ts';
import { snapshot, principal, task, firstSelector, now } from './fixtures.ts';
import type { Invocation } from '../src/index.ts';

const invocation: Invocation = {
  schema_version: 1,
  identity: { tenant_id: 'alpha', task_id: 'task-1', agent_id: 'analyst', agent_version: '1', deployment_id: 'edge', model_id: 'text-large' },
  request: 'Summarize the source', input: { text: 'Source material' },
};

test('private transports request manual redirect handling and reject redirects without following them', async () => {
  let calls = 0;
  const binding = { async fetch(request: Request) {
    calls++;
    assert.equal(request.redirect, 'manual');
    return new Response(null, { status: 302, headers: { Location: 'https://untrusted.invalid/' } });
  } };
  await assert.rejects(new WorkerAdapter({ ANALYST: binding }).execute('ANALYST', invocation, new AbortController().signal), /execution_failed/);
  const router = new AgentRouter(new Registry(snapshot()), new JevServiceSelector(binding), {}, { clock: () => now });
  assert.equal((await router.route(principal(), task())).status, 'no_decision');
  assert.equal(calls, 2);
});

test('private agent service validates invocation and result without leaking handler errors', async () => {
  let calls = 0;
  const service = createAgentService(async input => { calls++; return { ...input.identity, output: 'checked' }; });
  const request = (body: unknown) => new Request('https://agent.internal/invoke', { method: 'POST', body: JSON.stringify(body) });
  assert.equal((await service.fetch(new Request('https://agent.internal/invoke'))).status, 404);
  assert.equal((await service.fetch(request({ ...invocation, tenant_id: 'beta' }))).status, 400);
  const accepted = await service.fetch(request(invocation));
  assert.equal(accepted.status, 200);
  assert.equal((await accepted.json() as { output: string }).output, 'checked');
  assert.equal(calls, 1);
  const failed = await createAgentService(async () => { throw Error('private-handler-details'); }).fetch(request(invocation));
  assert.equal(failed.status, 400);
  assert.equal(await failed.text(), '{"code":"execution_failed"}');
});

test('payload bounds reject cycles, oversized data, invalid UTF-8 and dishonest content lengths', async () => {
  const cyclic: { self?: unknown } = {};
  cyclic.self = cyclic;
  assert.throws(() => boundedJson(cyclic), /invalid_payload/);
  assert.throws(() => boundedJson({ text: 'x'.repeat(131_072) }), /invalid_payload/);
  await assert.rejects(readJson(new Response(null)), /invalid_payload/);
  await assert.rejects(readJson(new Response(new Uint8Array([0xff]))), /invalid_payload/);
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode('x'.repeat(100))); },
    cancel() { cancelled = true; },
  });
  await assert.rejects(readJson(new Response(body, { headers: { 'Content-Length': '1' } }), 10), /invalid_payload/);
  assert.equal(cancelled, true);
});

test('missing trusted targets and invalid router configuration fail closed', async () => {
  const signal = new AbortController().signal;
  await assert.rejects(new JcodeAdapter({}).execute('missing', invocation, signal), /target_unavailable/);
  await assert.rejects(new WorkerAdapter({}).execute('missing', invocation, signal), /target_unavailable/);
  for (const options of [{ timeout_ms: 0 }, { timeout_ms: 60_001 }, { min_confidence: NaN }, { min_confidence: 2 }]) {
    assert.throws(() => new AgentRouter(new Registry(snapshot()), firstSelector(), {}, options), /invalid_router_options/);
  }
});
