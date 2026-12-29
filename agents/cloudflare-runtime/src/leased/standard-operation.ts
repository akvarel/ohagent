import { AsyncLocalStorage } from "node:async_hooks";
import { Buffer } from "node:buffer";
import type { ProviderFactory } from "@standardagents/spec";
import { boundedOutput, readJson } from "../contracts";
import type { Json } from "../contracts";
import { CloudRuntime } from "../standard/host";
import { registerCatalog } from "../standard/registry";
import type { PackedModule } from "../standard/registry";
import { SqliteThreadStore } from "../standard/store";
import type { ThreadStore } from "../standard/.engine/store.js";
import type { Context } from "./envelope";
import type { ReadOnlyOperation } from "./runner";
import { standardChatRequest, standardChatResponse } from "./standard-provider";

type Attempt = {
  identity: string;
  generation: number;
  digest: string;
  result?: Json;
};
const kind = "leased_standard_attempt_v1";

/** Job-scoped DO name. Queue messages and private RPC contain only jobId;
 * the authenticated claim determines tenant, operation and generation. */
export function leasedJobShard(instanceId: string, recipientId: string, jobId: string) {
  return JSON.stringify(["leased-standard-v1", instanceId, recipientId, jobId]);
}

/** A trusted build-time package may opt into this bounded one-turn profile.
 * The DO must serialize deliveries and never expose its state/client routes.
 * This is not arbitrary-package sandboxing or a production Flatly endpoint. */
export function createLeasedStandardOperation(options: {
  storage: DurableObjectStorage;
  storageKey: Buffer;
  shardName: string | undefined;
  package: PackedModule;
  agent: string;
  model: string;
  validateResult: (value: unknown) => Json;
}): ReadOnlyOperation {
  const { storage, package: pack, agent: agentName, model: modelName } = options;
  // No body of a native tool, handler, effect or hook can run in this
  // profile. Packages themselves are trusted build-time code, not uploads.
  if (pack.__meta.entryAgents.length !== 1 || pack.__meta.entryAgents[0] !== agentName ||
      Object.keys(pack.agents ?? {}).length !== 1 || Object.keys(pack.prompts ?? {}).length !== 1 ||
      Object.keys(pack.models ?? {}).length !== 1 ||
      [pack.tools, pack.hooks, pack.handlers, pack.effects, pack.threadEndpoints].some(x => Object.keys(x ?? {}).length))
    throw Error("unsupported_leased_package");
  if (options.storageKey.length !== 32) throw Error("invalid_storage_key");
  const store = new SqliteThreadStore(storage, options.storageKey);
  let busy = false;
  return { async run(input, model, signal, context: Readonly<Context>) {
    if (busy) throw Error("leased_job_busy");
    busy = true;
    try {
      signal.throwIfAborted();
      if (options.shardName !== leasedJobShard(context.instanceId, context.recipientId, context.jobId))
        throw Error("leased_job_scope_mismatch");
      const identity = JSON.stringify([context.instanceId, context.recipientId, context.tenantId, context.jobId,
        context.operation, pack.__meta.packageId, pack.__meta.version, agentName, modelName]);
      const digest = store.providerIdentity([context, input, identity]);
      const old = store.get<Attempt | null>("", kind, null);
      if (old) {
        if (old.identity !== identity || old.generation > context.generation) throw Error("leased_job_scope_mismatch");
        if (old.generation === context.generation) {
          if (old.digest !== digest || old.result === undefined) throw Error("leased_attempt_interrupted");
          return boundedOutput(old.result, 32_000);
        }
      }
      const rootPackage = pack.__meta.packageId;
      const catalog = await registerCatalog(new Map([[rootPackage, pack]]));
      const project = catalog.installed.get(rootPackage)!;
      const agent = project.registry.agents.get(agentName);
      const side = agent?.sideA;
      const prompt = side && "prompt" in side && side.prompt ? project.registry.prompts.get(side.prompt) : undefined;
      const definition = prompt ? project.registry.models.get(prompt.model) : undefined;
      if (!agent || !side || !("prompt" in side) || !agent.sideB || !("human" in agent.sideB) || !agent.sideB.human ||
          side.stopOnResponse === false || side.subagents?.length || side.stopTool || side.sessionStop || side.sessionFail ||
          agent.hooks?.length || agent.parentHooks?.length || Object.keys(agent.env ?? {}).length ||
          !prompt || prompt.tools?.length || prompt.hooks?.length || prompt.variables?.length ||
          Object.keys(prompt.env ?? {}).length || prompt.reasoning || prompt.parallelToolCalls !== undefined ||
          (prompt.toolChoice !== undefined && prompt.toolChoice !== "none") ||
          !definition || definition.model !== modelName || definition.fallbacks?.length || definition.includedProviders?.length ||
          Object.keys(definition.providerOptions ?? {}).length || Object.keys(prompt.providerOptions ?? {}).length)
        throw Error("unsupported_leased_package");
      const inputText = JSON.stringify(input);
      if (new TextEncoder().encode(inputText).length > 16_000) throw Error("leased_input_too_large");
      // Durable pre-dispatch checkpoint. A repeat with the same generation
      // can reuse only a committed result, not a possibly executed model call.
      const attempt: Attempt = { identity, generation: context.generation, digest };
      storage.transactionSync(() => {
        if (JSON.stringify(store.get<Attempt | null>("", kind, null)) !== JSON.stringify(old))
          throw Error("leased_attempt_changed");
        for (const record of store.list()) store.destroy(record.id);
        store.put("", kind, attempt);
      });
      await storage.sync();
      signal.throwIfAborted();
      const namespace = new AsyncLocalStorage<string>();
      let calls = 0;
      const factory: ProviderFactory = () => ({
        name: "leased-local", specificationVersion: "1",
        async generate(request) {
          signal.throwIfAborted();
          request.signal?.throwIfAborted();
          if (calls++ || request.model !== modelName || request.tools?.length || request.toolChoice !== "none" ||
              Object.keys(request.providerOptions ?? {}).length || request.reasoning || request.responseFormat ||
              request.parallelToolCalls !== undefined || request.maxOutputTokens !== undefined ||
              request.temperature !== undefined || request.topP !== undefined || request.topK !== undefined || request.stopSequences !== undefined)
            throw Error("leased_provider_profile");
          const projected = standardChatRequest.parse({ messages: request.messages });
          const response = standardChatResponse.parse(JSON.parse(await model(JSON.stringify(projected),
            request.signal ? AbortSignal.any([signal, request.signal]) : signal)));
          signal.throwIfAborted();
          // Validate before the runtime can persist or return the response.
          options.validateResult(await readJson(new Response(response.content), 16_000, true));
          return { ...response, finishReason: "stop" };
        },
        async stream() { throw Error("leased_stream_not_supported"); },
      });
      // A non-secret connection sentinel satisfies the pinned engine's
      // factory configuration contract; the lease is not an environment
      // variable, provider option, package value or stored thread property.
      factory.configSlots = { apiKey: { type: "secret", default: "host-bound-not-a-key" } };
      const runtime = new CloudRuntime({ registry: catalog.scope(rootPackage),
        store: store as unknown as ThreadStore, instanceEnv: () => undefined,
        providerRetries: 0, maxSteps: 1, maxTotalSteps: 1, streamAssistant: false,
        hostProviders: name => {
          if (name !== prompt.model) throw Error("leased_model_not_allowed");
          return factory;
        } }, catalog, rootPackage, namespace, () => undefined,
        async () => { throw Error("leased_skill_scope_unavailable"); },
        async () => { throw Error("leased_user_scope_unavailable"); });
      const thread = await runtime.createThread({ agentId: rootPackage + "/" + agentName });
      await thread.queueMessage({ role: "user", content: inputText }, { trigger: false });
      const abort = () => runtime.abortByUser(thread.threadId);
      signal.addEventListener("abort", abort, { once: true });
      try {
        signal.throwIfAborted();
        await runtime.start(thread);
        await runtime.settle();
        signal.throwIfAborted();
      } finally { signal.removeEventListener("abort", abort); }
      const persisted = store.loadMessages(thread.threadId);
      const result = persisted.find(message => message.role === "assistant" && message.depth === 0);
      if (calls !== 1 || store.load(thread.threadId)?.status.state !== "idle" || store.loadQueue(thread.threadId).length ||
          persisted.length !== 2 || !result?.content || result.status !== "completed" || result.tool_calls)
        throw Error("leased_standard_failed");
      const output = boundedOutput(options.validateResult(await readJson(new Response(result.content), 16_000, true)), 32_000);
      storage.transactionSync(() => {
        const current = store.get<Attempt | null>("", kind, null);
        if (!current || current.identity !== identity || current.generation !== attempt.generation ||
            current.digest !== digest || current.result !== undefined) throw Error("leased_attempt_changed");
        store.put("", kind, { ...attempt, result: output });
      });
      await storage.sync();
      signal.throwIfAborted();
      return output;
    } finally { busy = false; }
  } };
}
