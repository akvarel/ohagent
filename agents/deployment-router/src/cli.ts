import { readFile, stat } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { createProvider } from 'jevrouter';
import { AgentRouter, boundedJson, parse, principalSchema, Registry, RoutingError, taskSchema } from './index.ts';
import { createJevSelector } from './jev-node.ts';

async function trustedFile(path: string | undefined, maxBytes: number): Promise<unknown> {
  if (!path || (await stat(path)).size > maxBytes) throw new RoutingError('invalid_host_configuration');
  return JSON.parse(await readFile(path, 'utf8'));
}

try {
  const { values } = parseArgs({ options: {
    registry: { type: 'string' }, principal: { type: 'string' }, provider: { type: 'string' }, list: { type: 'boolean' },
  } });
  const registry = new Registry(await trustedFile(values.registry, 8_388_608));
  const principal = parse(principalSchema, await trustedFile(values.principal, 16_384), 'invalid_principal');
  if (values.list) {
    process.stdout.write(`${boundedJson(registry.view(principal.tenant_id), 8_388_608)}\n`);
  } else {
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of process.stdin) {
      bytes += chunk.length;
      if (bytes > 131_072) throw new RoutingError('invalid_payload');
      chunks.push(chunk);
    }
    const task = parse(taskSchema, JSON.parse(Buffer.concat(chunks).toString('utf8')), 'invalid_task');
    if (!values.provider || !['typesafe', 'openrouter', 'demo'].includes(values.provider)) throw new RoutingError('invalid_provider');
    const selector = createJevSelector(createProvider(values.provider));
    const router = new AgentRouter(registry, selector, {});
    const controller = new AbortController();
    const abort = () => controller.abort();
    process.once('SIGTERM', abort);
    process.once('SIGINT', abort);
    try {
      const receipt = await router.route(principal, task, controller.signal);
      process.stdout.write(`${boundedJson(receipt, 524_288)}\n`);
      if (receipt.status !== 'selected') process.exitCode = 2;
    } finally {
      process.removeListener('SIGTERM', abort);
      process.removeListener('SIGINT', abort);
    }
  }
} catch (error) {
  // Host/file/provider errors may contain secrets or private material.
  const code = error instanceof RoutingError ? error.code : 'routing_unavailable';
  process.stderr.write(`${JSON.stringify({ code })}\n`);
  process.exitCode = 1;
}
