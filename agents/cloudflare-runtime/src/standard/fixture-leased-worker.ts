// Test-only composition, never deployed. The queue sends only an opaque ID
// to the named DO. All lease cryptography, model calls and Standard runtime
// execution happen within that DO's invocation.
import { DurableObject } from "cloudflare:workers";
import { Buffer } from "node:buffer";
import { z } from "zod";
import { defineAgent, defineModel, definePrompt, defineTool } from "@standardagents/spec";
import { readJson } from "../contracts";
import { importRecipientKey, jobIdSchema } from "../leased/envelope";
import { createHttpsAuthority } from "../leased/https";
import { createJobRunner } from "../leased/runner";
import { createLeasedStandardOperation, leasedJobShard } from "../leased/standard-operation";
import { createOpenRouterStandardProvider } from "../leased/standard-provider";
import type { PackedModule } from "./registry";

const instanceId = "instance-A", recipientId = "runner-A";
const physicalModel = "mock/standard-model";
const op = "demo.standard.read";
const agent = defineAgent({ name: "invoice_proposal", description: "Synthetic read-only proposal",
  sideA: { prompt: "invoice_prompt", stopOnResponse: true, maxSteps: 1 }, sideB: { human: true } });
const prompt = definePrompt({ name: "invoice_prompt", toolDescription: "Synthetic invoice classifier",
  prompt: "Classify the synthetic input and return an object with kind and totalMinor.", model: "fixture_model",
  toolChoice: "none" });
const definition = defineModel({ name: "fixture_model", model: physicalModel,
  provider: () => { throw Error("The package provider must never execute"); } });
const pack: PackedModule = { __meta: { packageId: "leased-standard-fixture", version: "1.0.0",
  entryAgents: ["invoice_proposal"], packedAt: 0 },
  agents: { invoice_proposal: async () => agent }, prompts: { invoice_prompt: async () => prompt },
  models: { fixture_model: async () => definition } };
const resultSchema = z.strictObject({ kind: z.literal("invoice"), totalMinor: z.number().int().nonnegative() });
const toolOp = "demo.standard.calculate";
const calcAgent = defineAgent({ name: "invoice_calculation", description: "Synthetic calculation",
  sideA: { prompt: "calculation_prompt", stopOnResponse: true, maxSteps: 2 }, sideB: { human: true } });
const calcPrompt = definePrompt({ name: "calculation_prompt", toolDescription: "Calculate synthetic invoice", prompt: "Calculate the synthetic invoice using the declared tool. Return a JSON object with kind and totalMinor after using the tool.",
  model: "fixture_model", tools: ["calculate_minor"], toolChoice: "auto" });
const calcArgs = z.strictObject({ cents: z.number().int().min(0).max(100_000), quantity: z.number().int().min(1).max(1000) });
const calc = defineTool({ description: "Multiply integer minor units by quantity", args: calcArgs, uses: [],
  async execute(state, args) {
    const output = await state.runCode("export default (cents, quantity) => cents * quantity",
      { language: "javascript", execute: { args: [args.cents, args.quantity] } });
    if (output.status !== "success") return { status: "error", error: "calculation_failed" };
    return { status: "success", result: JSON.stringify({ totalMinor: output.result }) };
  } });
const calcPack: PackedModule = { __meta: { packageId: "leased-calculation-fixture", version: "1.0.0",
  entryAgents: [calcAgent.name], packedAt: 0 }, agents: { invoice_calculation: async () => calcAgent },
  prompts: { calculation_prompt: async () => calcPrompt }, models: { fixture_model: async () => definition },
  tools: { calculate_minor: async () => calc } };
interface Env {
  LEASED_JOBS: DurableObjectNamespace<LeasedJob>;
  KEY: string;
  AAD_DOMAIN: string;
  STANDARD_STORAGE_KEY: string;
}
export class LeasedJob extends DurableObject<Env> {
  #running = false;
  async deliver(jobId: string): Promise<"ack" | "retry"> {
    if (!jobIdSchema.safeParse(jobId).success || this.ctx.id.name !== leasedJobShard(instanceId, recipientId, jobId) || this.#running)
      return "retry";
    this.#running = true;
    try {
      const key = await importRecipientKey(Uint8Array.from(atob(this.env.KEY), x => x.charCodeAt(0)).buffer);
      const operation = createLeasedStandardOperation({ storage: this.ctx.storage,
        storageKey: Buffer.from(this.env.STANDARD_STORAGE_KEY, "hex"), shardName: this.ctx.id.name,
        package: pack, agent: agent.name, model: physicalModel, validateResult: value => resultSchema.parse(value) });
      const calculation = createLeasedStandardOperation({ storage: this.ctx.storage,
        storageKey: Buffer.from(this.env.STANDARD_STORAGE_KEY, "hex"), shardName: this.ctx.id.name,
        package: calcPack, agent: calcAgent.name, model: physicalModel,
        localTool: { name: "calculate_minor", validateArguments: (value, input) => {
          const args = calcArgs.parse(value);
          const source = z.object({ cents: z.number(), quantity: z.number() }).parse(input);
          if (args.cents !== source.cents || args.quantity !== source.quantity) throw Error("arithmetic_input_mismatch");
        } },
        validateResult: (value, _input, toolResult) => {
          const parsed = resultSchema.parse(value);
          const evidence = z.strictObject({ totalMinor: z.number().int().nonnegative() }).parse(toolResult);
          if (parsed.totalMinor !== evidence.totalMinor) throw Error("arithmetic_result_mismatch");
          return parsed;
        } });
      return await createJobRunner({ instanceId, recipientId, aadDomain: this.env.AAD_DOMAIN,
        keys: new Map([["active", key]]), operations: new Map([[op, operation], [toolOp, calculation]]),
        authority: createHttpsAuthority({ origin: "https://authority.example",
          claimPath: "/claim", completePath: "/complete", token: "mock-worker-service-key" }),
        provider: createOpenRouterStandardProvider(physicalModel, "calculate_minor") })(jobId);
    } catch { return "retry"; }
    finally { this.#running = false; }
  }
}
async function dispatch(value: unknown, env: Env) {
  const id = jobIdSchema.safeParse(value);
  if (!id.success) return "ack";
  return env.LEASED_JOBS.getByName(leasedJobShard(instanceId, recipientId, id.data)).deliver(id.data);
}
export default {
  async fetch(req: Request, env: Env) {
    // Fixture-only deterministic equivalent of the queue's ack decision.
    if (new URL(req.url).pathname !== "/test/deliver" || req.method !== "POST") return new Response(null, { status: 404 });
    return Response.json({ outcome: await dispatch(await readJson(req, 500, true), env) });
  },
  async queue(batch: MessageBatch<unknown>, env: Env) {
    for (const message of batch.messages) {
      try {
        if (await dispatch(message.body, env) === "ack") message.ack();
        else message.retry({ delaySeconds: 30 });
      } catch { message.retry({ delaySeconds: 30 }); }
    }
  },
} satisfies ExportedHandler<Env>;
