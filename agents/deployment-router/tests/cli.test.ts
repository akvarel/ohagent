import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { snapshot, principal, task } from './fixtures.ts';

test('real CLI process loads a persisted tenant-scoped registry and returns a decision-only receipt', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ohagent-router-'));
  try {
    const registry = snapshot();
    for (const deployment of registry.deployments) deployment.expires_at = Date.now() + 60_000;
    const registryFile = join(dir, 'registry.json');
    const principalFile = join(dir, 'principal.json');
    await writeFile(registryFile, JSON.stringify(registry));
    await writeFile(principalFile, JSON.stringify(principal()));
    const args = ['src/cli.ts', '--registry', registryFile, '--principal', principalFile];
    const run = spawnSync(process.execPath, [...args, '--provider', 'demo'], {
      input: JSON.stringify({ ...task(), required_model_id: 'text-small' }), encoding: 'utf8', timeout: 30_000,
    });
    assert.equal(run.status, 0, run.stderr);
    const receipt = JSON.parse(run.stdout);
    assert.equal(receipt.selected.model_id, 'text-small');
    assert.equal(receipt.execution, 'not_started');
    assert.ok(receipt.selector.includes('demo'));
    const rejected = spawnSync(process.execPath, [...args, '--provider', 'demo'], {
      input: JSON.stringify({ ...task(), tenant_id: 'beta' }), encoding: 'utf8', timeout: 30_000,
    });
    assert.equal(rejected.status, 1);
    assert.equal(JSON.parse(rejected.stderr).code, 'invalid_task');
    const list = spawnSync(process.execPath, [...args, '--list'], { encoding: 'utf8', timeout: 30_000 });
    assert.equal(list.status, 0, list.stderr);
    assert.equal(JSON.parse(list.stdout).deployments.length, 2);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('Jcode host example actually runs trusted JS and labels fixture inference honestly', () => {
  const run = spawnSync(process.execPath, ['examples/jcode-host.ts'], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(run.status, 0, run.stderr);
  const body = JSON.parse(run.stdout);
  assert.equal(body.result.output.evidence, 'fixture-no-model-inference');
  assert.equal(body.status, 'executed');
  assert.deepEqual(body.events, ['routing.selected', 'execution.started', 'execution.completed']);
});
