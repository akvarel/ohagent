import { kvIsolationFixture, inspectKvRelationships, kvIsolationEffect, scheduleKvIsolationEffect } from "./fixture-kv-isolation";
import { retainEndpointProbe, directTerminationProbe, terminationEffect, scheduleTerminationEffect, releaseTerminationEffect, inspectTerminationEffect, peerTerminationEffect, triggerSelfTerminationEffect, terminateFromState } from "./fixture-effect-termination";
import { skillProjectionAgent, skillProjectionRoot, skillProjectionNested, skillProjectionHook, skillProjectionRead, skillProjectionModel, skillProjectionInspect, skillProjectionInvoke } from "./fixture-skill-projection";
import { scopedGraphParent, scopedGraphChild, scopedGraphPeer, scopedGraphRoot, scopedGraphNested, scopedGraphBridge, scopedGraphLeaf, scopedGraphUnrelated, scopedGraphModel, scopedGraphInspect, scopedGraphSet } from "./fixture-scoped-graph";
import { accountFlagsAgent, accountFlagsChild, accountFlagsPrompt, accountFlagsNested, accountFlagsModel, accountFlagsFlip, accountFlagsHook, accountFlagsCreationHook, accountFlagsInspect, accountFlagsChildCreated, accountFlagsSet } from "./fixture-account-flags";
import { userEnvProbe, nestedUserEnvProbe, userEnvInspect, nestedInstanceToolPrompt, instanceEnvEcho, instanceEnvCaller, nestedSecretEcho, missingPromptEnv, scopedPromptEnv, promptScopeCheck, toolEnvAgent, toolEnvPrompt, nestedToolEnvPrompt, toolEnvModel, requiredEnvTool, configuredEnvTool, unconfiguredEnvTool, throwingEnvTool, ordinaryEnvTool, toolEnvInspect, toolEnvSet } from "./fixture-tool-env";
import { echoKnownEnv, requiredEnvAgent, requiredEnvPrompt, requiredEnvHook, requiredEnvModel, requiredEnvInspect, requiredEnvSet } from "./fixture-required-env";
import { lifecycleQueueAgent, lifecycleQueuePrompt, lifecycleQueueModel, lifecycleQueueTool, lifecycleQueueHandlerAgent, lifecycleQueueHandler } from "./fixture-lifecycle-queue";
import { scopedEnvMarkText, scopedEnvInspection, scopedAttachmentFixture, scopedChild, scopedChildPrompt, scopedModel, scopedParent, scopedParentPrompt } from "./fixture-scoped-bootstrap";
import { choiceFallback, choiceInspect, choiceModel, choiceNone, choiceNoneAgent, choiceParentAgent, choiceRecord, choiceRequired, choiceRequiredAgent, choiceRouter } from "./fixture-tool-choice";
import { handoffFixtureBase, handoffFixtureModel, handoffFixturePrompt, handoffNested, handoffNestedLeaf,
  handoffNestedRelay, handoffNestedRoot, handoffNestedTrace, handoffOnly, handoffReverse, handoffReversePrompt, handoffWrongSurface } from "./fixture-handoff";
import { subpromptAgent, subpromptParent, subpromptRelay, subpromptVision, subpromptText, subpromptRouterModel,
  subpromptVisionModel, subpromptTextModel, subpromptObserved, subpromptSeed, subpromptStripped,
  subpromptWithTools, subpromptWithoutTools, nestedHistorySystem, nestedHistoryFilter, nestedHistoryPrefilter, nestedTraceCreate, nestedTraceCreated, nestedTraceIds } from "./fixture-subprompt";
import { orderBefore, orderDone, orderFailure, orderFilter, orderFollow, orderNested, orderNestedDone, orderNestedError,
  orderNestedFollow, orderNestedOk, orderNestedStart, orderStarted, orderSuccess, orderThrow, toolOrderAgent, rootExtensionAgent, rootExtensionPrompt, rootExtensionFilter,
  toolOrderInspect, toolOrderModel, toolOrderFallback, toolOrderPrompt, nestedReasoningKeep, nestedReasoningOmit, reasoningEcho, reasoningInspect } from "./fixture-tool-order";
import { immediateChild, immediateChildPrompt, immediateInspection, immediateModel, immediateParent,
  immediateParentPrompt, immediateUpdate } from "./fixture-immediate";
import { defineAgent, defineModel, definePrompt, defineTool, defineHandler, defineEffect, defineHook, defineThreadEndpoint, defineController } from "@standardagents/spec";
import { codeFixture } from "./fixture-code";
import { fixtureProviderStream } from "./fixture-provider-stream";
import { snapshotAgent, snapshotFilter, snapshotModel, snapshotPrefilter, snapshotPrompt, snapshotSystem } from "./fixture-snapshot";
import { focusedAgent, perspectiveA, perspectiveATool, perspectiveB, perspectiveBTool, perspectiveFocused,
  perspectivesAgent, perspectivesHistory,
  perspectivesModel } from "./fixture-perspectives";
import { removeTransferSource, transferChild, transferComplete, transferFail, transferFile, transferGate, transferModel, transferParent,
  transferPrompt, transferSender } from "./fixture-attachments";
import type { ProviderRequest, ProviderResponse, ProviderStreamChunk, DecisionProviderFactory } from "@standardagents/spec";
import { z } from "zod";
import type { PackedModule } from "./registry";

const mixedWakeA = defineAgent({ name: "mixed_wake_a", description: "Mixed wake, prompt A", hooks: ["fixture_pending_input_hook"],
  sideA: { prompt: "mixed_wake_prompt", stopOnResponse: true }, sideB: { human: true } });
const mixedWakeB = defineAgent({ name: "mixed_wake_b", description: "Mixed wake, prompt B",
  sideA: { human: true }, sideB: { prompt: "mixed_wake_prompt", stopOnResponse: true } });
const mixedWakePrompt = definePrompt({ name: "mixed_wake_prompt", toolDescription: "Inspect mixed-side wakes", prompt: "Mixed wake fixture",
  model: "mixed_wake_model", includeChat: true });
const mixedWakeModel = defineModel({ name: "mixed_wake_model", model: "mixed-wake", provider: (_config, context) => {
  async function generate(req: ProviderRequest): Promise<ProviderResponse> {
    const state = context?.state;
    if (!state) throw Error("Missing fixture state");
    const calls = Number(await state.getValue("mixed-wake-calls") ?? 0) + 1;
    await state.setValue("mixed-wake-calls", calls);
    return { finishReason: "stop", content: JSON.stringify({ fixture: "mixed-wake", calls,
      history: req.messages.filter(message => message.role !== "system").map(message => ({ role: message.role, content: message.content })) }),
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } };
  }
  return { name: "Fixture", specificationVersion: "1", generate,
    async stream(req) { return fixtureProviderStream(await generate(req)); } };
} });
const agent = defineAgent({ name: "probe", description: "Synthetic proof of transport",
  sideA: { prompt: "probe_prompt", maxSteps: 4, stopOnResponse: true,
    subagents: [
      { agent: "child_probe", as: "worker", maxInstances: 2, initUserMessageProperty: "task" },
      { agent: "@fixtures/secondary/probe", as: "foreign_worker", maxInstances: 1, initUserMessageProperty: "task" },
    ] }, sideB: { human: true } });
const handlerAgent = defineAgent({ name: "handler_probe", description: "Synthetic handler", hooks: ["fixture_message_commit", "fixture_queued_result", "fixture_depth"],
  sideA: { handler: "mirror", subagents: [
    { agent: "child_probe", as: "immediate_child", immediate: true, optional: "IMMEDIATE_FIXTURE" },
  ] }, sideB: { human: true } });
const childAgent = defineAgent({ name: "child_probe", description: "Synthetic internal child",
  sideA: { handler: "mirror", subagents: [
    { agent: "grandchild_probe", as: "immediate_grandchild", immediate: true, optional: "IMMEDIATE_FIXTURE" },
  ] }, sideB: { human: true } });
const grandchildAgent = defineAgent({ name: "grandchild_probe", description: "Synthetic internal grandchild",
  sideA: { prompt: "probe_prompt", stopOnResponse: true }, sideB: { human: true } });
const prompt = definePrompt({ name: "probe_prompt", toolDescription: "Synthetic probe",
  prompt: "Deterministic standard agent fixture", model: "scripted", includeChat: true,
  tools: ["arithmetic", "record", "recall", "schedule", "scope_probe", "probe", "@fixtures/secondary/probe", "queue_handoff"], hooks: ["fixture_system", "fixture_handoff_rollback", "fixture_model_delete_hook"] });
const model = defineModel({ name: "scripted", model: "scripted", provider: (_config, context) => {
  async function generate(req: ProviderRequest): Promise<ProviderResponse> {
    const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    const last = req.messages.at(-1);
    const system = req.messages.find(m => m.role === "system");
    if (!JSON.stringify(system?.content).includes("/ fixture-hook")) throw new Error("Hook did not execute");
    const input = last?.role === "user" ? JSON.stringify(last.content) : "";
    if (!JSON.stringify(system?.content).includes("/ foreign-hook-verified")) throw Error("Required parent hook missing");
    const namedTools = (req.tools ?? []).map(t => (t as unknown as { function: { name: string } }).function.name);
    const foreignAlias = namedTools.find(t => t.startsWith("packed_probe_"));
    if (!foreignAlias || !namedTools.includes("probe")) throw Error("Tool alias collision");
    const foreign = input.includes("spawn-foreign");
    const name = input.includes("queue-handoff-foreign") ? "queue_handoff"
      : input.includes("handoff-foreign") ? foreignAlias
      : input.includes("loop-probe") || input.includes("arithmetic") ? "arithmetic"
      : (foreign || input.includes("spawn-child")) ? "subagent_create"
      : input.includes("check-scope") ? "scope_probe"
      : input.includes("recall") ? "recall" : input.includes("schedule") ? "schedule" : input.includes("record") ? "record" : "";
    if (name) return { finishReason: "tool_calls", usage, content: null,
      toolCalls: [{ id: crypto.randomUUID(), name, arguments: name === "subagent_create"
        ? { agent: foreign ? "foreign_worker" : "worker", name: foreign ? "foreign-child" : "fixture-child", arguments: { task: "child input" } }
        : name === "arithmetic" ? { loop: input.includes("loop-probe") }
        : name === "queue_handoff" ? { successor: input.includes("with-successor"), rollback: input.includes("rollback") } : {} }] };
    return { finishReason: "stop", usage, content: "fixture-ok" };
  }
  return { name: "Fixture", specificationVersion: "1", generate, async stream(request) {
    const last = request.messages.at(-1);
    const input = last?.role === "user" ? JSON.stringify(last.content) : "";
    if (!input.includes("stream-reply-fixture") && !input.includes("stream-error-fixture") && !input.includes("stream-stop-fixture") && !input.includes("stream-settle-failure-fixture") && !input.includes("stream-delete-fixture"))
      return fixtureProviderStream(await generate(request));
    if (input.includes("stream-stop-fixture") || input.includes("stream-settle-failure-fixture")) {
      const n = await context?.state?.getValue("stream-recovery-count") as number | null;
      await context?.state?.setValue("stream-recovery-count", (n ?? 0) + 1);
    }
    return (async function* (): AsyncGenerator<ProviderStreamChunk> {
      yield { type: "reasoning-delta", delta: "check " };
      yield { type: "content-delta", delta: "visible " };
      if (input.includes("stream-stop-fixture-noncooperative")) {
        // Hold the provider after publication and deliberately ignore AbortSignal
        // so the test can restart before the accepted Stop settles.
        await new Promise<void>(() => {});
      }
      if (input.includes("stream-stop-fixture")) {
        const signal = request.signal!;
        await new Promise((_, reject) => {
          if (signal.aborted) reject(signal.reason);
          else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }
      if (input.includes("stream-error-fixture")) { yield { type: "error", error: "fixture interruption" }; return; }
      const until = Date.now() + 3000;
      while (!await context?.state?.getValue("continue-model-stream")) {
        if (Date.now() >= until) throw Error("Stream fixture gate timed out");
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      yield { type: "content-delta", delta: input.includes("stream-settle-failure-fixture") ? "rollback answer" :
        input.includes("stream-delete-fixture-hook") ? "hook answer" : "answer" };
      yield { type: "reasoning-delta", delta: "done" };
      if (input.includes("stream-delete-fixture")) {
        yield { type: "tool-call-start", id: "deleted-draft-tool", name: "record" };
        yield { type: "tool-call-done", id: "deleted-draft-tool", arguments: {} };
      }
      yield { type: "finish", finishReason: input.includes("stream-delete-fixture") ? "tool_calls" : "stop", usage: { promptTokens: 7, completionTokens: 8, totalTokens: 15 },
        reasoningDetails: [{ type: "encrypted", id: "fixture-detail", data: "fixture-opaque" }] };
    })();
  } };
} });

const arithmetic = defineTool({ description: "Run synthetic arithmetic in QuickJS", args: z.object({ loop: z.boolean().optional() }),
  async execute(state, args) {
    const output = await state.runCode(args.loop ? "while (true) {}" : "const x: number = 6; export default x * 7;");
    return { status: "success", result: JSON.stringify(output) };
  } });
const record = defineTool({ description: "Store a value and attachment", args: z.object({}),
  async execute(state) {
    await state.setValue("fixture", 42);
    await state.writeFile("/fixture.txt", "durable attachment", "text/plain");
    return { status: "success", result: "recorded" };
  } });
const recall = defineTool({ description: "Read a persisted value and file", args: z.object({}),
  async execute(state) {
    const file = await state.readFile("/fixture.txt");
    return { status: "success",
      result: JSON.stringify({ value: await state.getValue("fixture"), file: file && new TextDecoder().decode(file) }) };
  } });
const probeTool = defineTool({ description: "Local tool whose name matches a foreign agent", args: z.object({}),
  async execute() { return { status: "success", result: "local-probe" }; } });
const queueHandoff = defineTool({ description: "Queue a named synthetic handoff", args: z.object({ successor: z.boolean(), rollback: z.boolean().optional() }),
  uses: ["@fixtures/secondary/probe", "queue_target"],
  async execute(state, args) {
    state.queueTool("@fixtures/secondary/probe", { task: args.rollback ? "queued handoff rollback" : "queued handoff" });
    if (args.successor) {
      state.queueTool("queue_target", { label: "after-handoff" });
      return { status: "success", result: JSON.stringify({ flow: state.execution!.flowId }) };
    }
    return { status: "success", result: "queued handoff accepted" };
  } });
const queueTarget = defineTool({ description: "Synthetic queued target", args: z.object({ label: z.string() }),
  async execute(state, args) {
    if (args.label === "park") {
      const signal = state.execution!.abortSignal;
      await state.injectMessage({ role: "assistant", content: "queue-tool:before-interruption" });
      await new Promise<void>(resolve => {
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", () => resolve(), { once: true });
      });
    }
    if (args.label === "after-handoff")
      return { status: "success", result: JSON.stringify({ flow: state.execution!.flowId, agent: state.agentId }) };
    return { status: "success", result: "queued:" + args.label };
  } });
const emptyQueueCaller = defineTool({ description: "Synthetic tool without dependencies", args: z.object({}), uses: [],
  async execute(state) {
    try {
      // @ts-expect-error Exercise runtime validation when callers bypass SDK types.
      state.queueTool("queue_target", { label: "empty-list" });
    }
    catch (error) { return { status: "error", error: String(error) }; }
    return { status: "success", result: "unexpectedly queued" };
  } });
const queueCaller = defineTool({ description: "Synthetic named queue caller", args: z.object({}),
  uses: ["queue_target", "empty_queue_caller"],
  async execute(state) {
    state.queueTool("ohagent-standard-fixture/queue_target", { label: "allowed" });
    state.queueTool("queue_target", {}); // Invalid args must be persisted as a tool error.
    let rejected = false;
    try { state.queueTool("@fixtures/secondary/queue_target", { label: "foreign" }); }
    catch (error) { rejected = String(error).includes("uses"); }
    const empty = await state.invokeTool("empty_queue_caller", {});
    return { status: "success", result: JSON.stringify({ rejected, empty: empty.error }) };
  } });
const scopeProbe = defineTool({ description: "Verify foreign internals are not visible", args: z.object({}),
  async execute(state) {
    let hidden = 0;
    for (const ref of ["@fixtures/secondary/private_probe", "other-unknown/probe"]) {
      try { await state.loadAgent(ref); } catch { hidden++; }
    }
    try { await state.loadPrompt("@fixtures/secondary/probe_prompt"); } catch { hidden++; }
    try { await state.scheduleEffect("@fixtures/secondary/private_effect", {}, 0); } catch { hidden++; }
    const visible = await state.loadAgent("@fixtures/secondary/probe");
    const foreignTool = await state.invokeTool("@fixtures/secondary/record", {});
    return { status: "success", result: JSON.stringify({
      hidden, visible: (visible as { name?: unknown }).name, foreignTool: foreignTool.status,
    }) };
  } });
const schedule = defineTool({ description: "Schedule a fixture effect", args: z.object({}),
  async execute(state) {
    await state.scheduleEffect("tick", {}, 80);
    return { status: "success", result: "scheduled" };
  } });
const decisionProvider = (() => ({
  name: "fixture", kind: "decision", specificationVersion: "1",
  async decide(req: { model: string }) {
    return { model: req.model, answers: { yes: { type: "boolean", probability: 1 } },
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } };
  },
})) as unknown as DecisionProviderFactory;
const fixtureSystem = defineHook({
  id: "fixture_system", hook: "after_system_message",
  async execute(_state, systemMessage) { return systemMessage + " / fixture-hook"; },
});
const fixtureModelDeleteHook = defineHook({ id: "fixture_model_delete_hook", hook: "before_create_message",
  async execute(state, message) {
    if (message.role === "assistant" && message.content === "visible hook answer") {
      state.emit("fixture_before_draft_settlement", null);
      const until = Date.now() + 3000;
      while (!await state.getValue("continue-delete-hook")) {
        if (Date.now() >= until) throw Error("Deletion fixture hook gate timed out");
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    }
    return message;
  } });
const fixturePendingInputHook = defineHook({ id: "fixture_pending_input_hook", hook: "before_create_message",
  async execute(state, message) {
    if (message.role === "user" && message.content === "delete-pending-input") {
      state.emit("fixture_before_pending_input_commit", { id: message.id });
      const until = Date.now() + 5000;
      while (!await state.getValue("continue-delete-hook")) {
        if (Date.now() >= until) throw Error("Input deletion fixture hook gate timed out");
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    }
    return message;
  } });
const fixtureMessageCommit = defineHook({
  id: "fixture_message_commit", hook: "after_create_message",
  async execute(state, message) {
    if (message.content === "effect-injected")
      await state.setValue("effect-after-hook", Number(await state.getValue("effect-after-hook") ?? 0) + 1);
    if (message.role === "user" && message.content === "queue-message-write-failure-fixture") {
      const commits = Number(await state.getValue("queue-fixture-commits") ?? 0);
      await state.setValue("queue-fixture-commits", commits + 1);
    }
  },
});
// Deliberately create known-depth records independently of nested prompt execution.
const fixtureDepth = defineHook({ id: "fixture_depth", hook: "before_create_message",
  async execute(state, message, context) {
    if (message.content === "effect-injected") {
      const count = Number(await state.getValue("effect-before-hook") ?? 0) + 1;
      await state.setValue("effect-before-hook", count);
      return { ...message, metadata: { ...message.metadata, effectHook: count } };
    }
    if ((message.depth ?? 0) > 0 && message.prompt === "fallback_prompt") {
      const model = await state.loadModel("scripted");
      return { ...message, metadata: { ...message.metadata, fallbackModel: (model as { model?: unknown }).model,
        fallbackOwner: context.source.kind === "agent" ? context.source.agentName : "wrong" } };
    }
    if (message.role === "assistant" && typeof message.content === "string") {
      const match = /^depth-fixture:([12]):(visible|silent)$/.exec(message.content);
      if (match) return { ...message, depth: Number(match[1]), silent: match[2] === "silent" };
    }
    return message;
  } });
const fixtureHandoffRollback = defineHook({ id: "fixture_handoff_rollback", hook: "before_store_tool_result",
  async execute(state, call, result) {
    if (result.status === "error" && result.error?.includes("Injected handoff transaction failure")) {
      state.emit("fixture_handoff_rollback", { toolCallId: call.id });
      await new Promise<void>(() => {});
    }
    return result;
  } });
const fixtureQueuedResult = defineHook({
  id: "fixture_queued_result", hook: "tool_call_done",
  async execute(state, _call, result) {
    if (result.result !== "queued:committed") return;
    const signal = state.execution!.abortSignal;
    await state.injectMessage({ role: "assistant", content: "queue-tool:after-result-commit" });
    await new Promise<void>(resolve => {
      if (signal.aborted) resolve();
      else signal.addEventListener("abort", () => resolve(), { once: true });
    });
  },
});
const tick = defineEffect("Persist a fixture marker", z.object({}), async state => {
  if (state.execution) throw new Error("Expected an idle thread");
  const decision = await state.decide({ model: "scripted", context: "fixture", provider: decisionProvider,
    questions: { yes: { type: "boolean", instructions: "Is this a fixture?" } } });
  if (decision.answers.yes.probability !== 1) throw new Error("Fixture decision failed");
  await state.setValue("effect", "executed");
  await state.injectMessage({ role: "assistant", content: "effect-fired: idle decide returned 1" });
});
const receiptEffect = defineEffect("Persist one synthetic scheduled effect observation",
  z.object({ label: z.string(), payload: z.number(), mode: z.enum(["park", "done", "throw"]) }),
  async (state, args) => {
    const key = "effect-observation:" + args.label;
    const previous = await state.getValue(key) as { count: number } | null;
    await state.setValue(key, { count: (previous?.count ?? 0) + 1, payload: args.payload });
    if (args.mode === "park") await new Promise<void>(() => {});
    if (args.mode === "throw") throw Error("synthetic effect failure");
  });
const serializedEffect = defineEffect("Fixture effect that accepts same-thread input",
  z.object({ park: z.boolean() }), async (state, args) => {
    const message = await state.injectMessage({ role: "user", content: "effect-injected", silent: true });
    await state.queueMessage({ role: "user", content: "effect-queued" });
    await state.setValue("effect-serialization", { id: message.id, execution: state.execution !== null });
    if (args.park) await new Promise<void>(() => {});
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline && !await state.getValue("effect-release"))
      await new Promise(resolve => setTimeout(resolve, 12));
    await state.setValue("effect-finished", true);
  });
const mixedWakeEffect = defineEffect("Fixture mixed-side wake", z.object({
  humanRole: z.enum(["user", "assistant"]), park: z.boolean()
}), async (state, args) => {
  const human = await state.injectMessage({ role: args.humanRole, content: "mixed-human" });
  const role = args.humanRole === "user" ? "assistant" : "user";
  await state.queueMessage({ role, content: "mixed-model-first" });
  await state.queueMessage({ role, content: "mixed-model-second", silent: true });
  await state.setValue("mixed-wake-accepted", human.id);
  if (args.park) await new Promise<void>(() => {});
});
const alarmQueue = defineEffect("Queue two fixture inputs from a scheduled wake", z.object({}), async state => {
  await state.injectMessage({ role: "assistant", content: "fixture:alarm-effect-fired" });
  await state.queueMessage({ role: "user", content: "handler-crash-fixture" });
  await state.queueMessage({ role: "user", content: "after alarm interruption" });
});
const mirror = defineHandler({ description: "Echo on handler-backed turns",
  async execute(state, input) {
    if (input.content === "fixture-kv-isolation") {
      await state.setValue("kv-handler", await inspectKvRelationships(state));
    }
    if (input.content === "fixture-owner-profile") {
      const profile = await state.user();
      await state.injectMessage({ role: "assistant", content: "fixture-owner-profile:" + JSON.stringify(profile) });
    }
    if (input.content === "fixture-skill-list") {
      const skills = await state.skills.list();
      await state.injectMessage({ role: "assistant", content: "fixture-skill-list:" + JSON.stringify(skills.map(skill => skill.name)) });
    }
    if (input.content === "queue-message-write-failure-fixture") {
      const commits = await state.getValue("queue-fixture-commits");
      await state.injectMessage({ role: "assistant", content: "queue-fixture-commits:" + (commits ?? 0) });
    }
    if (input.content === "queue-tool-crash-fixture") {
      state.queueTool("queue_target", { label: "park" });
      state.queueTool("queue_target", { label: "next" });
      state.queueTool("queue_target", { label: "last" });
    }
    if (input.content === "queue-tool-post-result-fixture") {
      state.queueTool("queue_target", { label: "committed" });
      state.queueTool("queue_target", { label: "next" });
    }
    if (input.content === "queue-tool-fixture") {
      const result = await state.invokeTool("queue_caller", {});
      await state.injectMessage({ role: "assistant", content: "queue-caller:" + result.result });
    }
    if (input.content === "depth-filter-fixture") {
      for (const depth of [1, 2]) for (const visibility of ["visible", "silent"]) {
        await state.injectMessage({ role: "assistant", content: `depth-fixture:${depth}:${visibility}` });
      }
      state.emit("depth-fixture", { completed: true });
    }
    if (input.content === "silent-reply") state.emit("mirror", { fixture: true });
    if (input.content === "read-immediate-fixture") {
      const first = state.children.find(child => child.relationship === "immediate_child");
      const child = first ? await state.getChildThread(first.reference) : null;
      const second = child?.children.find(next => next.relationship === "immediate_grandchild");
      await state.injectMessage({ role: "assistant", content: JSON.stringify({
        child: first?.reference, grandchild: second?.reference, childCount: state.children.length,
        grandchildCount: child?.children.length,
      }) });
    }
    if (input.content === "handler-throw-fixture") {
      await state.injectMessage({ role: "assistant", content: "handler:before-throw" });
      await state.setValue("handler-is-waiting", true);
      const deadline = Date.now() + 2500;
      while (Date.now() < deadline && !await state.getValue("continue-handler")) {
        await new Promise(resolve => setTimeout(resolve, 12));
      }
      throw Error("Injected handler failure");
    }
    if (input.content === "handler-guest-stop-fixture") {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let finished = false;
      try {
        const outcome = await state.runCode(`
          import { wait } from "fixture";
          await wait();
          export default "must not run";
        `, { imports: { fixture: { async wait() {
          await state.injectMessage({ role: "assistant", content: "guest:waiting" });
          if (!finished) await new Promise(resolve => { timer = setTimeout(resolve, 8000); });
        } } } });
        await state.injectMessage({ role: "assistant", content: "guest:" + outcome.status + ":" + outcome.error?.message });
      } finally {
        finished = true;
        clearTimeout(timer);
      }
      return;
    }
    if (input.content === "handler-stop-fixture" || input.content === "handler-crash-fixture") {
      if (input.content === "handler-crash-fixture") {
        await state.injectMessage({ role: "assistant", content: "handler:before-interruption" });
      }
      const signal = state.execution!.abortSignal;
      await state.setValue("handler-is-waiting", true);
      await new Promise<void>(resolve => {
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", () => resolve(), { once: true });
      });
      if (signal.aborted) return;
    }
    if (input.content === "active-endpoint-probe") {
      await state.setValue("activeStarted", true);
      await new Promise(resolve => setTimeout(resolve, 750));
    }
    await state.injectMessage({ role: "assistant", content: "handler:" + (input.content ?? ""),
      silent: input.content === "silent-reply" });
  } });

export const fixturePack: PackedModule = {
  __meta: { packageId: "ohagent-standard-fixture", version: "1.0.0", entryAgents: ["skill_projection_probe", "mixed_wake_a", "mixed_wake_b", "scoped_graph_parent", "account_flags_probe", "probe", "handler_probe", "lifecycle_queue_probe", "lifecycle_queue_handler", "required_env_probe", "tool_env_probe", "snapshot_probe", "transfer_parent", "perspectives_probe", "focused_history_probe", "immediate_object_probe", "scoped_bootstrap_parent", "tool_order_probe", "root_extension_probe", "subprompt_probe", "handoff_only", "handoff_wrong_surface", "handoff_reverse", "handoff_nested", "tool_choice_closed", "tool_choice_mandatory", "tool_choice_parent"], packedAt: 0 },
  agents: { skill_projection_probe: async () => skillProjectionAgent, mixed_wake_a: async () => mixedWakeA, mixed_wake_b: async () => mixedWakeB, scoped_graph_parent: async () => scopedGraphParent, scoped_graph_child: async () => scopedGraphChild, scoped_graph_peer: async () => scopedGraphPeer, account_flags_probe: async () => accountFlagsAgent, account_flags_child: async () => accountFlagsChild, tool_env_probe: async () => toolEnvAgent, required_env_probe: async () => requiredEnvAgent, lifecycle_queue_handler: async () => lifecycleQueueHandlerAgent, lifecycle_queue_probe: async () => lifecycleQueueAgent, tool_choice_closed: async () => choiceNoneAgent, tool_choice_mandatory: async () => choiceRequiredAgent, tool_choice_parent: async () => choiceParentAgent,
    handoff_nested: async () => handoffNested, handoff_only: async () => handoffOnly, handoff_wrong_surface: async () => handoffWrongSurface,
    handoff_reverse: async () => handoffReverse,
    subprompt_probe: async () => subpromptAgent, probe: async () => agent, handler_probe: async () => handlerAgent, child_probe: async () => childAgent,
    grandchild_probe: async () => grandchildAgent, transfer_parent: async () => transferParent, transfer_child: async () => transferChild,
    snapshot_probe: async () => snapshotAgent, perspectives_probe: async () => perspectivesAgent,
    focused_history_probe: async () => focusedAgent, tool_order_probe: async () => toolOrderAgent, root_extension_probe: async () => rootExtensionAgent,
    immediate_object_probe: async () => immediateParent, immediate_child_probe: async () => immediateChild,
    scoped_bootstrap_parent: async () => scopedParent, scoped_bootstrap_child: async () => scopedChild },
  prompts: { skill_projection_root: async () => skillProjectionRoot, skill_projection_nested: async () => skillProjectionNested, mixed_wake_prompt: async () => mixedWakePrompt, scoped_graph_root: async () => scopedGraphRoot, scoped_graph_nested: async () => scopedGraphNested, account_flags_prompt: async () => accountFlagsPrompt, account_flags_nested: async () => accountFlagsNested, nested_instance_tool_prompt: async () => nestedInstanceToolPrompt, nested_user_env_probe: async () => nestedUserEnvProbe, nested_secret_echo: async () => nestedSecretEcho, missing_prompt_env: async () => missingPromptEnv, scoped_prompt_env: async () => scopedPromptEnv, nested_env_prompt: async () => nestedToolEnvPrompt, tool_env_prompt: async () => toolEnvPrompt, required_env_prompt: async () => requiredEnvPrompt, lifecycle_queue_prompt: async () => lifecycleQueuePrompt, tool_choice_none: async () => choiceNone, tool_choice_required: async () => choiceRequired, tool_choice_router: async () => choiceRouter,
    handoff_nested_root: async () => handoffNestedRoot, handoff_nested_relay: async () => handoffNestedRelay,
    handoff_nested_leaf: async () => handoffNestedLeaf, handoff_fixture_prompt: async () => handoffFixturePrompt, handoff_reverse_prompt: async () => handoffReversePrompt, subprompt_parent: async () => subpromptParent, subprompt_relay: async () => subpromptRelay,
    subprompt_vision: async () => subpromptVision, subprompt_text: async () => subpromptText, subprompt_stripped: async () => subpromptStripped,
    subprompt_with_tools: async () => subpromptWithTools, subprompt_without_tools: async () => subpromptWithoutTools,
    probe_prompt: async () => prompt, transfer_prompt: async () => transferPrompt, snapshot_prompt: async () => snapshotPrompt,
    tool_order_prompt: async () => toolOrderPrompt, root_extension_prompt: async () => rootExtensionPrompt, tool_order_nested: async () => orderNested,
    nested_reasoning_keep: async () => nestedReasoningKeep, nested_reasoning_omit: async () => nestedReasoningOmit, perspective_a: async () => perspectiveA, perspective_b: async () => perspectiveB, perspective_focused: async () => perspectiveFocused,
    immediate_parent_prompt: async () => immediateParentPrompt, immediate_child_prompt: async () => immediateChildPrompt,
    scoped_bootstrap_parent_prompt: async () => scopedParentPrompt, scoped_bootstrap_child_prompt: async () => scopedChildPrompt },
  models: { skill_projection_model: async () => skillProjectionModel, mixed_wake_model: async () => mixedWakeModel, scoped_graph_model: async () => scopedGraphModel, account_flags_model: async () => accountFlagsModel, tool_env_model: async () => toolEnvModel, required_env_model: async () => requiredEnvModel, lifecycle_queue_model: async () => lifecycleQueueModel, tool_choice_model: async () => choiceModel, tool_choice_fallback: async () => choiceFallback, handoff_fixture_model: async () => handoffFixtureModel, subprompt_router_model: async () => subpromptRouterModel,
    subprompt_vision_model: async () => subpromptVisionModel, subprompt_text_model: async () => subpromptTextModel, scripted: async () => model, transfer_model: async () => transferModel, snapshot_model: async () => snapshotModel,
    tool_order_model: async () => toolOrderModel, tool_order_fallback: async () => toolOrderFallback, perspectives_model: async () => perspectivesModel, immediate_model: async () => immediateModel,
    scoped_bootstrap_model: async () => scopedModel },
  tools: { skill_projection_read: async () => skillProjectionRead, scoped_graph_bridge: async () => scopedGraphBridge, scoped_graph_leaf: async () => scopedGraphLeaf, scoped_graph_unrelated: async () => scopedGraphUnrelated, account_flags_flip: async () => accountFlagsFlip, user_env_probe: async () => userEnvProbe, instance_env_echo: async () => instanceEnvEcho, instance_env_caller: async () => instanceEnvCaller, echo_known_env: async () => echoKnownEnv, prompt_scope_check: async () => promptScopeCheck, required_env_tool: async () => requiredEnvTool, configured_env_tool: async () => configuredEnvTool, unconfigured_env_tool: async () => unconfiguredEnvTool, throwing_env_tool: async () => throwingEnvTool, ordinary_env_tool: async () => ordinaryEnvTool, queue_lifecycle: async () => lifecycleQueueTool, tool_choice_record: async () => choiceRecord, arithmetic: async () => arithmetic, record: async () => record, recall: async () => recall, schedule: async () => schedule, scope_probe: async () => scopeProbe, probe: async () => probeTool,
    queue_handoff: async () => queueHandoff, queue_caller: async () => queueCaller, queue_target: async () => queueTarget, empty_queue_caller: async () => emptyQueueCaller,
    reasoning_echo: async () => reasoningEcho, tool_order_throw: async () => orderThrow, tool_order_follow: async () => orderFollow, tool_order_nested_follow: async () => orderNestedFollow,
    perspective_a_tool: async () => perspectiveATool, perspective_b_tool: async () => perspectiveBTool,
    transfer_complete: async () => transferComplete, transfer_fail: async () => transferFail },
  hooks: { skill_projection_system: async () => skillProjectionHook, account_flags_hook: async () => accountFlagsHook, account_flags_creation_hook: async () => accountFlagsCreationHook, account_flags_child_created: async () => accountFlagsChildCreated, required_env_system: async () => requiredEnvHook, handoff_fixture_base: async () => handoffFixtureBase, fixture_system: async () => fixtureSystem, fixture_message_commit: async () => fixtureMessageCommit, fixture_model_delete_hook: async () => fixtureModelDeleteHook, fixture_pending_input_hook: async () => fixturePendingInputHook,
    fixture_handoff_rollback: async () => fixtureHandoffRollback, fixture_queued_result: async () => fixtureQueuedResult, fixture_depth: async () => fixtureDepth, snapshot_system: async () => snapshotSystem,
    order_started: async () => orderStarted, order_before: async () => orderBefore, order_failure: async () => orderFailure,
    order_success: async () => orderSuccess, order_done: async () => orderDone, order_filter: async () => orderFilter, root_extension_filter: async () => rootExtensionFilter,
    order_nested_start: async () => orderNestedStart, order_nested_error: async () => orderNestedError,
    order_nested_ok: async () => orderNestedOk, order_nested_done: async () => orderNestedDone,
    snapshot_filter: async () => snapshotFilter, snapshot_prefilter: async () => snapshotPrefilter,
    nested_history_system: async () => nestedHistorySystem, nested_history_filter: async () => nestedHistoryFilter,
    nested_history_prefilter: async () => nestedHistoryPrefilter, nested_trace_create: async () => nestedTraceCreate, nested_trace_created: async () => nestedTraceCreated },
  handlers: { lifecycle_queue_handler: async () => lifecycleQueueHandler, mirror: async () => mirror, transfer_sender: async () => transferSender },
  effects: { kv_isolation_effect: async () => kvIsolationEffect, termination_effect: async () => terminationEffect, tick: async () => tick, alarm_queue: async () => alarmQueue, receipt_effect: async () => receiptEffect, serialized_effect: async () => serializedEffect, mixed_wake_effect: async () => mixedWakeEffect },
  threadEndpoints: {
    "test/skill-projection.get": async () => skillProjectionInspect,
    "test/skill-projection.post": async () => skillProjectionInvoke,
    "test/scoped-graph.get": async () => scopedGraphInspect,
    "test/scoped-graph.post": async () => scopedGraphSet,
    "test/account-flags.get": async () => accountFlagsInspect,
    "test/account-flags.post": async () => accountFlagsSet,
    "test/user-env.get": async () => userEnvInspect,
    "test/tool-env.get": async () => toolEnvInspect,
    "test/tool-env.post": async () => toolEnvSet,
    "test/required-env.get": async () => requiredEnvInspect,
    "test/required-env.post": async () => requiredEnvSet,
    "test/nested-trace-ids.get": async () => nestedTraceIds,
    "test/scoped-env.get": async () => scopedEnvInspection,
    "test/scoped-env.post": async () => scopedEnvMarkText,
    "test/scoped-attachment-fixture.post": async () => scopedAttachmentFixture,
    "test/immediate-object.get": async () => immediateInspection,
    "test/immediate-object.patch": async () => immediateUpdate,
    "test/tool-choice.post": async () => defineThreadEndpoint(async (req, state) =>
      Response.json(await state.invokeTool("tool_choice_router", { command: await req.json() }))),
    "test/tool-choice.get": async () => choiceInspect,
    "test/tool-order.post": async () => defineThreadEndpoint(async (_req, state) =>
      Response.json(await state.invokeTool("tool_order_nested", {}))),
    "test/round-trip.post": async () => defineThreadEndpoint(async (_req, state) => {
      const child = await state.getChildThread(state.children[0]!.reference);
      const back = await child!.getParentThread();
      if (!back || back.threadId !== state.threadId) throw Error("Missing origin");
      return Response.json({ atRest: back.execution === null, list: await back.invokeTool("subagents", {}) });
    }),
    "test/direct-lifecycle.post": async () => defineThreadEndpoint(async (_req, state) =>
      Response.json({ atRest: state.execution === null, list: await state.invokeTool("subagents", {}) })),
    "test/tool-order.get": async () => toolOrderInspect,
    "test/nested-reasoning.get": async () => reasoningInspect,
    "test/nested-handoff.get": async () => handoffNestedTrace,
    "test/subprompt.get": async () => subpromptObserved,
    "test/subprompt.post": async () => subpromptSeed,
    "test/perspectives.get": async () => perspectivesHistory,
    "test/transfer.get": async () => transferFile,
    "test/transfer.delete": async () => removeTransferSource,
    "test/transfer-gate.get": async () => transferGate,
    "test/transfer-gate.post": async () => transferGate,
    "test/code/[scenario].get": async () => codeFixture,
    index: async () => defineThreadEndpoint((_req, state, _params, auth) =>
      Response.json({ id: state.threadId, auth, execution: state.execution }), { access: "public" }),
    "files/current.GET": async () => defineThreadEndpoint(async (_req, state, _params, auth) =>
      Response.json({ route: "static", auth, total: (await state.getMessages()).total })),
    "files/[id].get": async () => defineThreadEndpoint((_req, _state, params) =>
      Response.json({ route: "dynamic", value: params.id })),
    "files/[*].get": async () => defineThreadEndpoint((_req, _state, params) =>
      Response.json({ route: "catch-all", value: params["*"] })),
    "admin/sync.post": async () => defineThreadEndpoint(async (req, state) => {
      const body = await req.json();
      await state.setValue("endpoint-payload", body);
      return Response.json({ body, atRest: state.execution === null, started: await state.getValue("activeStarted"),
        code: await state.runCode("export default (20 as number) + 22"), query: new URL(req.url).search });
    }),
    "admin/payload.get": async () => defineThreadEndpoint(async (_req, state) =>
      Response.json({ payload: (await state.getValue("endpoint-payload")) ?? null })),
    "test/owner-profile.get": async () => defineThreadEndpoint(async (_req, state) => {
      try {
        const first = await state.user();
        if (first?.roles) first.roles.push("fixture-mutation");
        return Response.json({ profile: await state.user(), children: state.children.map(c => c.reference) });
      } catch (error) {
        return Response.json({ error: error instanceof Error ? error.message : "Profile lookup failed" }, { status: 422 });
      }
    }, { access: "public" }),
    "test/skills.post": async () => defineThreadEndpoint(async (req, state) => {
      const input = await req.json() as { op: string; name?: string; includeDisabled?: boolean; enabled?: boolean;
        path?: string; files?: { path: string; content: string }[] };
      try {
        switch (input.op) {
          case "list": return Response.json(await state.skills.list({ includeDisabled: input.includeDisabled }));
          case "get": return Response.json(await state.skills.get(input.name!));
          case "read": return Response.json(await state.skills.readFile(input.name!, input.path!));
          case "install": return Response.json(await state.skills.install(input.files!));
          case "enable": return Response.json(await state.skills.setEnabled(input.name!, input.enabled!));
          case "remove": return Response.json(await state.skills.remove(input.name!));
          default: return Response.json({ error: "bad fixture request" }, { status: 400 });
        }
      } catch (error) {
        return Response.json({ error: error instanceof Error ? error.message : "Skill operation failed" }, { status: 422 });
      }
    }),
    "test/mixed-wake.post": async () => defineThreadEndpoint(async (req, state) => {
      const args = z.object({ humanRole: z.enum(["user", "assistant"]), park: z.boolean() }).parse(await req.json());
      const effectId = await state.scheduleEffect("mixed_wake_effect", args, 300);
      return Response.json({ effectId });
    }),
    "test/kv-isolation-effect.post": async () => scheduleKvIsolationEffect,
    "test/kv-isolation.get": async () => kvIsolationFixture,
    "test/kv-isolation.post": async () => kvIsolationFixture,
    "test/retain-endpoint.post": async () => retainEndpointProbe,
    "test/direct-cancel.post": async () => directTerminationProbe,
    "test/termination-effect.post": async () => scheduleTerminationEffect,
    "test/termination-effect-release.post": async () => releaseTerminationEffect,
    "test/termination-effect.get": async () => inspectTerminationEffect,
    "test/termination-effect-peer.post": async () => peerTerminationEffect,
    "test/termination-effect-self.post": async () => triggerSelfTerminationEffect,
    "test/terminate-thread.post": async () => terminateFromState,
    "test/serialized-effect.post": async () => defineThreadEndpoint(async (req, state) => {
      const { park } = await req.json() as { park: boolean };
      const effectId = await state.scheduleEffect("serialized_effect", { park }, 300);
      return Response.json({ effectId });
    }),
    "test/serialized-effect-release.post": async () => defineThreadEndpoint(async (_req, state) => {
      await state.setValue("effect-release", true);
      return Response.json({ ok: true });
    }),
    "test/receipt-effects.post": async () => defineThreadEndpoint(async (_req, state) => {
      const first = await state.scheduleEffect("receipt_effect", { label: "first", payload: 37, mode: "park" }, 500);
      const next = await state.scheduleEffect("receipt_effect", { label: "next", payload: 81, mode: "done" }, 650);
      const failing = await state.scheduleEffect("receipt_effect", { label: "failing", payload: 94, mode: "throw" }, 700);
      const cancelled = await state.scheduleEffect("receipt_effect", { label: "cancelled", payload: 123, mode: "done" }, 700);
      const removed = await state.removeScheduledEffect(cancelled);
      return Response.json({ first, next, failing, cancelled, removed, pending: await state.getScheduledEffects("receipt_effect") });
    }),
    "test/receipt-effect-rollback.post": async () => defineThreadEndpoint(async (_req, state) => {
      const first = await state.scheduleEffect("receipt_effect", { label: "rollback", payload: 523, mode: "done" }, 600);
      const next = await state.scheduleEffect("receipt_effect", { label: "successor", payload: 781, mode: "done" }, 800);
      return Response.json({ first, next, pending: await state.getScheduledEffects("receipt_effect") });
    }),
    "test/receipt-effects.get": async () => defineThreadEndpoint(async (_req, state) =>
      Response.json({ pending: await state.getScheduledEffects(), observations: await Promise.all(
        ["first", "next", "failing", "cancelled"].map(label => state.getValue("effect-observation:" + label))) })),
    "test/arm-alarm-queue.post": async () => defineThreadEndpoint(async (_req, state) => {
      const effectId = await state.scheduleEffect("alarm_queue", {}, 1200);
      return Response.json({ effectId });
    }),
    "test/waiting.get": async () => defineThreadEndpoint(async (_req, state) =>
      Response.json({ waiting: Boolean(await state.getValue("handler-is-waiting")) })),
    "test/continue-handler.post": async () => defineThreadEndpoint(async (_req, state) => {
      await state.setValue("continue-handler", true);
      return Response.json({ ok: true });
    }),
    "test/stream-recovery.get": async () => defineThreadEndpoint(async (_req, state) =>
      Response.json(await state.getValue("stream-recovery-count"))),
    "test/continue-delete-hook.post": async () => defineThreadEndpoint(async (_req, state) => {
      await state.setValue("continue-delete-hook", true);
      return Response.json({ ok: true });
    }),
    "test/continue-stream.post": async () => defineThreadEndpoint(async (_req, state) => {
      await state.setValue("continue-model-stream", true);
      return Response.json({ ok: true });
    }),
    "controller.patch": async () => defineController(({ caller, env }) => ({ caller, env })),
  },
};
