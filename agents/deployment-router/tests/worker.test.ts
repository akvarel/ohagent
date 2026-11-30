import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { Miniflare, Response as MiniflareResponse } from 'miniflare';
import type { Request as MiniflareRequest } from 'miniflare';
import { createJevService } from '../src/jev-node.ts';
import type { RunResult } from '../src/index.ts';
import { fixtureProvider } from './fixtures.ts';

test('actual workerd isolate routes through the pinned SDK service and invokes another Worker', { timeout: 60_000 }, async () => {
  const bundle = await build({
    entryPoints: ['tests/worker-fixture.ts'], bundle: true, write: false,
    format: 'esm', platform: 'browser', target: 'es2023', metafile: true,
  });
  assert.ok(!Object.keys(bundle.metafile!.inputs).some(path => path.includes('node_modules/jevrouter/')));
  const agentBundle = await build({
    entryPoints: ['tests/agent-worker-fixture.ts'], bundle: true, write: false,
    format: 'esm', platform: 'browser', target: 'es2023',
  });
  const service = createJevService(fixtureProvider());
  const script = bundle.outputFiles[0]!.text;
  const transport: unknown[] = [];
  const mf = new Miniflare({
    workers: [
      { name: 'router', modules: true, compatibilityDate: '2026-07-30', script,
        serviceBindings: { ANALYST: 'analyst', JEV: async (request: MiniflareRequest) => {
          try {
            const response = await service.fetch(new Request(request.url, {
              method: request.method, body: await request.text(), headers: [...request.headers],
            }));
            const body = await response.text();
            transport.push({ status: response.status });
            return new MiniflareResponse(body, { status: response.status, headers: [...response.headers] });
          } catch (error) { transport.push(String(error)); throw error; }
        } } },
      { name: 'analyst', modules: true, compatibilityDate: '2026-07-30',
        script: agentBundle.outputFiles[0]!.text },
    ],
  });
  try {
    const response = await mf.dispatchFetch('https://router.test/');
    assert.equal(response.status, 200, response.ok ? undefined : `${await response.text()}\n${JSON.stringify(transport)}`);
    const body = await response.json() as RunResult;
    assert.equal(body.status, 'executed');
    assert.equal(body.result.tenant_id, 'alpha');
    assert.equal(body.result.model_id, 'text-large');
    assert.equal((body.result.output as { source: string }).source, 'workerd-fixture');
    assert.equal(body.verification, 'not_performed');
  } finally { await mf.dispose(); }
});
