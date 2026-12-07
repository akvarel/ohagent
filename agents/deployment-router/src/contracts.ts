import { z } from 'zod';

const id = z.string().trim().min(1).max(200);
const tags = z.array(id).max(100);
export const runtimeSchema = z.enum(['jcode', 'cloudflare']);
const agentSchema = z.object({
  tenant_id: id, id, version: id, description: z.string().min(1).max(4000),
  skills: tags, permissions: tags, model_ids: tags.min(1),
}).strict();
const modelSchema = z.object({
  tenant_id: id, id, description: z.string().min(1).max(4000), capabilities: tags,
  context_tokens: z.number().int().positive().max(100_000_000), regions: tags.min(1),
  available: z.boolean(),
  cost_per_million_tokens: z.number().finite().nonnegative().optional(),
  observed_latency_ms: z.number().finite().nonnegative().optional(),
}).strict();
const deploymentSchema = z.object({
  tenant_id: id, id, agent_id: id, agent_version: id, runtime: runtimeSchema,
  // This is a trusted host binding/handler key, never a URL, script or command.
  target_ref: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,199}$/),
  region: id, model_ids: tags.min(1), verified: z.boolean(), healthy: z.boolean(),
  expires_at: z.number().int().nonnegative().safe(),
  available_slots: z.number().int().nonnegative().max(10_000),
}).strict();
export const registrySchema = z.object({
  schema_version: z.literal(1), revision: z.number().int().positive().safe(),
  agents: z.array(agentSchema).max(10_000), models: z.array(modelSchema).max(10_000),
  deployments: z.array(deploymentSchema).max(10_000),
}).strict();
export const principalSchema = z.object({
  tenant_id: id, subject: id, permissions: tags, allowed_model_ids: tags,
  allowed_regions: tags, allowed_runtimes: z.array(runtimeSchema).max(2),
}).strict();
export const taskSchema = z.object({
  task_id: id, request: z.string().trim().min(1).max(8000), skills: tags,
  capabilities: tags, min_context_tokens: z.number().int().positive().max(100_000_000),
  required_model_id: id.optional(), input: z.unknown(),
}).strict();
export const identitySchema = z.object({
  tenant_id: id, task_id: id, agent_id: id, agent_version: id, deployment_id: id, model_id: id,
}).strict();
export const invocationSchema = z.object({
  schema_version: z.literal(1), identity: identitySchema, request: z.string().min(1).max(8000),
  input: z.unknown(),
}).strict();
export const executionSchema = identitySchema.extend({ output: z.unknown() }).strict();
export const choiceSchema = z.object({
  candidate_id: id, confidence: z.number().finite().min(0).max(1), decision_id: id,
}).strict();

export type RegistrySnapshot = z.infer<typeof registrySchema>;
export type AgentDefinition = RegistrySnapshot['agents'][number];
export type ModelProfile = RegistrySnapshot['models'][number];
export type Deployment = RegistrySnapshot['deployments'][number];
export type Runtime = z.infer<typeof runtimeSchema>;
export type Principal = z.infer<typeof principalSchema>;
export type TaskRequest = z.infer<typeof taskSchema>;
export type Identity = z.infer<typeof identitySchema>;
export type Invocation = z.infer<typeof invocationSchema>;
export type ExecutionResult = z.infer<typeof executionSchema>;
export type Selection = z.infer<typeof choiceSchema>;

// Only eligible, endpoint-free candidates are sent to a decision provider.
export interface CandidateDescription {
  id: string;
  description: string;
  skills: string[];
  model: Omit<ModelProfile, 'tenant_id' | 'regions' | 'available'>;
  runtime: Runtime;
  region: string;
}
export type SelectionTask = Pick<TaskRequest, 'request' | 'skills' | 'capabilities' | 'min_context_tokens'>;
export interface Selector {
  readonly name: string;
  select(task: SelectionTask, candidates: CandidateDescription[], signal: AbortSignal): Promise<Selection>;
}
export interface Executor {
  execute(target_ref: string, invocation: Invocation, signal: AbortSignal): Promise<ExecutionResult>;
}
export interface ServiceBinding { fetch(request: Request): Promise<Response> }
export interface CandidateTrace {
  id: string;
  agent_id: string;
  agent_version: string;
  deployment_id: string;
  model_id: string;
  runtime: Runtime;
  region: string;
  eligible: boolean;
  reasons: string[];
}
export interface RouteReceipt {
  schema_version: 1;
  route_id: string;
  task_id: string;
  registry_revision: number;
  status: 'selected' | 'no_eligible_candidate' | 'no_decision';
  selected: Omit<Identity, 'tenant_id' | 'task_id'> | null;
  selector: string;
  confidence: number | null;
  decision_id: string | null;
  reason: string | null;
  execution: 'not_started';
  candidates: CandidateTrace[];
}
export interface RouterEvent {
  schema_version: 1;
  event_id: string;
  route_id: string;
  task_id: string;
  tenant_id: string;
  occurred_at: number;
  type: 'routing.selected' | 'routing.rejected' | 'execution.started' | 'execution.completed' | 'execution.failed';
  registry_revision: number;
  selected: RouteReceipt['selected'];
  code?: string;
}
export interface RunResult {
  status: 'executed';
  verification: 'not_performed';
  route: RouteReceipt;
  result: ExecutionResult;
}

export class RoutingError extends Error {
  readonly code: string;
  constructor(code: string) { super(code); this.name = 'RoutingError'; this.code = code; }
}

export function freeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

export function parse<T>(schema: z.ZodType<T>, input: unknown, code: string): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new RoutingError(code);
  return parsed.data;
}

export function boundedJson(value: unknown, maxBytes = 131_072): string {
  try {
    const text = JSON.stringify(value);
    if (text === undefined || new TextEncoder().encode(text).length > maxBytes) throw Error();
    return text;
  } catch { throw new RoutingError('invalid_payload'); }
}

// Reads at most the configured number of bytes, including when Content-Length lies.
export async function readJson(response: Response, maxBytes = 131_072): Promise<unknown> {
  if (!response.body) throw new RoutingError('invalid_payload');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) { await reader.cancel(); throw new RoutingError('invalid_payload'); }
      chunks.push(value);
    }
    const body = new Uint8Array(bytes);
    let offset = 0;
    for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch { throw new RoutingError('invalid_payload'); }
  finally { reader.releaseLock(); }
}
