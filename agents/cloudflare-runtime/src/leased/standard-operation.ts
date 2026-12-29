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
import { standardChatRequest, standardChatResponse, standardToolRequest, standardToolResponse, standardLocalCall } from "./standard-provider";
import type { z } from "zod";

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

/** A trusted build-time package may opt into a bounded one- or two-call profile.
 * The DO must serialize deliveries and never expose its state/client routes.
 * This is not arbitrary-package sandboxing or a production Flatly endpoint. */
export function createLeasedStandardOperation(options: {
  storage: DurableObjectStorage;
  storageKey: Buffer;
  shardName: string | undefined;
  package: PackedModule;
  agent: string;
  model: string;
  localTool?: { name: string; validateArguments: (value: unknown, input: Json) => void };
  validateResult: (value: unknown, input: Json, toolResult?: unknown) => Json;
}): ReadOnlyOperation {
  const { storage, package: pack, agent: agentName, model: modelName, localTool } = options;
  const maxCalls = localTool ? 2 : 1;
  // Only an explicitly trusted read-only function may be exposed. Definitions
  // are reviewed build-time code (not uploads); schema checks do not prove
  // that arbitrary native JS has no effects.
  if (pack.__meta.entryAgents.length !== 1 || pack.__meta.entryAgents[0] !== agentName ||
      Object.keys(pack.agents ?? {}).length !== 1 || Object.keys(pack.prompts ?? {}).length !== 1 ||
      Object.keys(pack.models ?? {}).length !== 1 ||
      [pack.hooks, pack.handlers, pack.effects, pack.threadEndpoints].some(x => Object.keys(x ?? {}).length) ||
      (localTool ? Object.keys(pack.tools ?? {}).length !== 1 || !Object.hasOwn(pack.tools ?? {}, localTool.name)
        : Object.keys(pack.tools ?? {}).length !== 0))
    throw Error("unsupported_leased_package");
  if (options.storageKey.length !== 32) throw Error("invalid_storage_key");
  const store = new SqliteThreadStore(storage, options.storageKey);
  let busy = false;
  return { maxProviderCalls: maxCalls, async run(input, model, signal, context: Readonly<Context>) {
    if (busy) throw Error("leased_job_busy");
    busy = true;
    try {
      signal.throwIfAborted();
      if (options.shardName !== leasedJobShard(context.instanceId, context.recipientId, context.jobId))
        throw Error("leased_job_scope_mismatch");
      const identity = JSON.stringify([context.instanceId, context.recipientId, context.tenantId, context.jobId,
        context.operation, pack.__meta.packageId, pack.__meta.version, agentName, modelName,
        ...(localTool ? ["local-tool-v1", localTool.name] : [])]);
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
      const tool = localTool ? project.registry.tools.get(localTool.name) : undefined;
      const toolArgs = tool?.args as unknown as z.ZodType | undefined;
      if (localTool && (!tool || typeof toolArgs?.safeParse !== "function" || tool.executionMode === "provider" || tool.executionProvider ||
          tool.variables?.length || tool.tenvs || !Array.isArray(tool.uses) || tool.uses.length))
        throw Error("unsupported_leased_package");
      if (!agent || !side || !("prompt" in side) || !agent.sideB || !("human" in agent.sideB) || !agent.sideB.human ||
          side.stopOnResponse === false || side.subagents?.length || side.stopTool || side.sessionStop || side.sessionFail ||
          (side.maxSteps !== undefined && side.maxSteps !== maxCalls) ||
          agent.hooks?.length || agent.parentHooks?.length || Object.keys(agent.env ?? {}).length ||
          !prompt || (localTool ? prompt.tools?.length !== 1 || prompt.tools[0] !== localTool.name : !!prompt.tools?.length) ||
          prompt.hooks?.length || prompt.variables?.length ||
          Object.keys(prompt.env ?? {}).length || prompt.reasoning || prompt.parallelToolCalls !== undefined ||
          (prompt.toolChoice !== undefined && prompt.toolChoice !== (localTool ? "auto" : "none")) ||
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
      let firstProjection: z.infer<typeof standardToolRequest> | undefined;
      let proposed: z.infer<typeof standardLocalCall> | undefined;
      let evidence: unknown;
      let threadId: string | undefined;
      const factory: ProviderFactory = () => ({
        name: "leased-local", specificationVersion: "1",
        async generate(request) {
          signal.throwIfAborted();
          request.signal?.throwIfAborted();
          const round = ++calls;
          if (round > maxCalls || request.model !== modelName ||
              request.toolChoice !== (localTool ? "auto" : "none") || (!localTool && request.tools?.length) ||
              Object.keys(request.providerOptions ?? {}).length || request.reasoning || request.responseFormat ||
              request.parallelToolCalls !== undefined || request.maxOutputTokens !== undefined ||
              request.temperature !== undefined || request.topP !== undefined || request.topK !== undefined || request.stopSequences !== undefined)
            throw Error("leased_provider_profile");
          const requestSignal = request.signal ? AbortSignal.any([signal, request.signal]) : signal;
          if (localTool) {
            const projected = standardToolRequest.parse({ messages: request.messages, tools: request.tools });
            if (projected.tools[0].function.name !== localTool.name || projected.messages[1].content !== inputText)
              throw Error("leased_provider_profile");
            if (round === 1) {
              if (projected.messages.length !== 2) throw Error("leased_provider_profile");
              firstProjection = projected;
              const response = standardToolResponse.parse(JSON.parse(await model(JSON.stringify(projected), requestSignal)));
              signal.throwIfAborted();
              const call = response.toolCalls[0];
              if (call.name !== localTool.name || !toolArgs?.safeParse(call.arguments).success)
                throw Error("leased_provider_profile");
              localTool.validateArguments(call.arguments, input);
              proposed = call;
              return { ...response, content: null, finishReason: "tool_calls" };
            }
            if (!proposed || !firstProjection || !threadId || projected.messages.length !== 4 ||
                JSON.stringify(projected.messages.slice(0, 2)) !== JSON.stringify(firstProjection.messages) ||
                JSON.stringify(projected.tools) !== JSON.stringify(firstProjection.tools) ||
                JSON.stringify(projected.messages[2].toolCalls[0]) !== JSON.stringify(proposed))
              throw Error("leased_provider_profile");
            const result = projected.messages[3];
            const history = store.loadMessages(threadId);
            const saved = history.at(-1);
            if (history.length !== 3 || saved?.role !== "tool" || saved.name !== localTool.name ||
                saved.tool_status !== "success" || saved.tool_call_id !== proposed.id ||
                result.toolName !== proposed.name || result.toolCallId !== proposed.id || saved.content !== result.content)
              throw Error("leased_tool_failed");
            evidence = await readJson(new Response(result.content), 16_000, true);
            const response = standardChatResponse.parse(JSON.parse(await model(JSON.stringify(projected), requestSignal)));
            signal.throwIfAborted();
            options.validateResult(await readJson(new Response(response.content), 16_000, true), input, evidence);
            return { ...response, finishReason: "stop" };
          }
          const projected = standardChatRequest.parse({ messages: request.messages });
          const response = standardChatResponse.parse(JSON.parse(await model(JSON.stringify(projected), requestSignal)));
          signal.throwIfAborted();
          // Validate before the runtime can persist or return the response.
          options.validateResult(await readJson(new Response(response.content), 16_000, true), input);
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
        providerRetries: 0, maxSteps: maxCalls, maxTotalSteps: maxCalls, streamAssistant: false,
        hostProviders: name => {
          if (name !== prompt.model) throw Error("leased_model_not_allowed");
          return factory;
        } }, catalog, rootPackage, namespace, () => undefined,
        async () => { throw Error("leased_skill_scope_unavailable"); },
        async () => { throw Error("leased_user_scope_unavailable"); });
      const thread = await runtime.createThread({ agentId: rootPackage + "/" + agentName });
      threadId = thread.threadId;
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
      const result = persisted.at(-1);
      const roles = localTool ? ["user","assistant","tool","assistant"] : ["user","assistant"];
      if (calls !== maxCalls || store.load(thread.threadId)?.status.state !== "idle" || store.loadQueue(thread.threadId).length ||
          JSON.stringify(persisted.map(m => m.role)) !== JSON.stringify(roles) ||
          result?.depth !== 0 || !result.content || result.status !== "completed" || result.tool_calls ||
          (localTool && (!proposed || evidence === undefined || persisted[2]?.tool_status !== "success" ||
            persisted[2].tool_call_id !== proposed.id)))
        throw Error("leased_standard_failed");
      const output = boundedOutput(options.validateResult(await readJson(new Response(result.content), 16_000, true), input, evidence), 32_000);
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
