import { providerMetadataPatch } from "./provider-metadata-patch.mjs";
import { providerTransportPatch } from "./provider-transport-patch.mjs";
import { providerSecretErrorPatch, providerSecretErrorDeclarations } from "./provider-secret-error-patch.mjs";
import { providerExtensionPatch } from "./provider-extension-patch.mjs";
import { threadKvIsolationPatch } from "./thread-kv-isolation-patch.mjs";
import { threadTerminationPatch } from "./thread-termination-patch.mjs";
import { effectTerminationPatch } from "./effect-termination-patch.mjs";
import { effectClaimPatch } from "./effect-claim-patch.mjs";
import { rootReasoningProvenancePatch } from "./root-reasoning-provenance-patch.mjs";
import { nestedReasoningProvenancePatch } from "./nested-reasoning-provenance-patch.mjs";
import { activeDeletionPatch } from "./active-deletion-patch.mjs";
import { pendingModelDeletionPatch } from "./pending-model-deletion-patch.mjs";
import { pendingInputDeletionPatch } from "./pending-input-deletion-patch.mjs";
import { queuedPromptRecordPatch } from "./queued-prompt-record-patch.mjs";
import { subpromptRecordPatch } from "./subprompt-record-patch.mjs";
import { scopedBootstrapDeclarations, scopedBootstrapPatch } from "./scoped-bootstrap-patch.mjs";
import { childResultPatch } from "./child-result-patch.mjs";
import { childMessagePatch } from "./child-message-patch.mjs";
import { nestedToolHooksPatch } from "./nested-tool-hooks-patch.mjs";
import { handoffInputPatch } from "./handoff-input-patch.mjs";
import { handoffCompositionPatch } from "./handoff-composition-patch.mjs";
import { subpromptAttachmentPatch } from "./subprompt-attachment-patch.mjs";
import { subpromptContextPatch } from "./subprompt-context-patch.mjs";
import { providerHistoryPatch } from "./provider-history-patch.mjs";
import { immediateBootstrapPatch } from "./immediate-bootstrap-patch.mjs";
import { sandboxDiagnosticPatch, sandboxSourceUnitsPatch } from "./sandbox-diagnostic-patch.mjs";
import { sandboxBindingsPatch } from "./sandbox-bindings-patch.mjs";
import { sandboxTransferPatch } from "./sandbox-transfer-patch.mjs";
import { sandboxBinaryPatch } from "./sandbox-binary-patch.mjs";
import { sandboxRecordPatch } from "./sandbox-record-patch.mjs";
import { sandboxArrayPatch } from "./sandbox-array-patch.mjs";
import { sandboxPromiseValuesPatch } from "./sandbox-promise-values-patch.mjs";
import { sandboxGraphPatch } from "./sandbox-graph-patch.mjs";
import { sandboxArgumentGraphPatch } from "./sandbox-argument-graph-patch.mjs";
import { sandboxBinaryGraphPatch } from "./sandbox-binary-graph-patch.mjs";
import { sandboxLocalClonePatch } from "./sandbox-local-clone-patch.mjs";
import { queuedClaimPatch } from "./queued-claim-patch.mjs";
import { queuedLifecyclePatch } from "./queued-lifecycle-patch.mjs";
import { requiredEnvPatch } from "./required-env-patch.mjs";
import { scopedDefinitionGraphPatch } from "./scoped-definition-graph-patch.mjs";
import { scopedAccountValuesPatch } from "./scoped-account-values-patch.mjs";
import { accountRelationshipFlagsPatch } from "./account-relationship-flags-patch.mjs";
import { userEnvironmentPatch } from "./user-environment-patch.mjs";
import { rootSecretOutputPatch } from "./root-secret-output-patch.mjs";
import { nestedPromptEnvPatch } from "./nested-prompt-env-patch.mjs";
import { functionEnvPatch } from "./function-env-patch.mjs";
import { stopPatch, stopDeclarations } from "./stop-patch.mjs";
import { streamPatch, streamDeclarations } from "./stream-patch.mjs";
import { namespacePatch } from "./namespace-patch.mjs";
import { mkdir, readFile, writeFile, copyFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
const require = createRequire(import.meta.url);
const dist = dirname(require.resolve("@t-works/standardagents-runtime"));
const out = new URL("../src/standard/.engine/", import.meta.url);
await mkdir(out, { recursive: true });

function replace(source, needle, value) {
  if (source.split(needle).length !== 2) throw Error("Pinned runtime patch no longer matches: " + needle);
  return source.replace(needle, value);
}

for (const part of ["runtime", "thread", "hooks", "sandbox", "loader", "store", "files", "util", "contract", "provider"]) {
  const name = part + ".js";
  const target = new URL(name, out);
  if (part === "store") {
    await writeFile(target, 'export { SqliteThreadStore as ThreadStore } from "../store.ts";\n');
  } else if (part === "files") {
    await writeFile(target, 'export {};\n');
  } else {
    let source = await readFile(join(dist, name), "utf8");
    if (part === "thread") {
      source = replace(source, `    async user() {
        // shortcut: no user directory behind the runner, so only the id is known; upgrade when an agent needs identity fields.
        return this.data.user_id ? { id: this.data.user_id } : null;
    }`, `    async user() {
        return this.runtime.userProfile(this.threadId, this.userId);
    }`);
      source = replace(source, "throw new Error('state.skills is not implemented by this runtime');",
        "return this.runtime.skillsFor(this.threadId);");
      source = 'import { publicAgentId } from "../registry.ts";\nimport { messageDeletionIds } from "../message-lineage.ts";\n' + source;
      source = replace(source, "return this.data.agent_id;", "return publicAgentId(this.data.agent_id);");
      source = replace(source, 'import { ThreadFiles } from "./files.js";\n', "");
      source = replace(source, "new ThreadFiles(runtime.store.filesRoot(data.id))",
        "runtime.store.files(data.id)");
      source = replace(source, "async persist(input) {", "async persist(input, acceptedId) {");
      source = replace(source, "let message = {\n            id: newId(),", "let message = {\n            id: acceptedId ?? newId(),");
      // Do not publish a phantom message to the live cache if SQLite rejects
      // its write. A subsequent drain must retry persistence and its hooks.
      source = replace(source, `        this.messages.push(message);
        this.store.saveMessages(this.data.id, this.messages);`, `        if (acceptedId) message.id = acceptedId;
        this.store.saveMessages(this.data.id, [...this.messages, message]);
        this.messages.push(message);`);
      source = replace(source, `        const toolCallIds = new Set(parseJson(target.tool_calls, []).map((call) => call.id));
        this.messages = this.messages.filter((message) => message.id !== messageId && !(message.role === 'tool' && message.tool_call_id && toolCallIds.has(message.tool_call_id)));
        this.store.saveMessages(this.data.id, this.messages);`, `        const removed = messageDeletionIds(this.messages, messageId);
        const remaining = this.messages.filter(message => !removed.has(message.id));
        this.store.saveMessageDeletion(this.data.id, remaining, removed);
        this.messages = remaining;`);
      source = replace(source, "async drainQueue() {", "async drainQueue(activeSide) {");
      // A retry after persisting a queued message has the same message ID.
      // Never clear messages before their durable writes have completed.
      source = replace(source, `        this.store.saveQueue(this.data.id, []);
        for (const entry of queue) {
            if (entry.kind === 'message') {
                const attachments = await this.materializeAttachments(entry.attachments ?? []);
                await this.persist({
                    role: entry.role,
                    content: entry.content,
                    silent: entry.silent,
                    metadata: { ...entry.metadata, queued: undefined },
                    attachments: attachments.length ? attachments : null,
                });
            }
        }
        return queue.filter((entry) => entry.kind === 'tool');`, `        for (const entry of queue) {
            if (entry.kind === 'message' && !this.messages.some(message => message.id === entry.id)) {
                const attachments = await this.materializeAttachments(entry.attachments ?? []);
                await this.persist({
                    role: entry.role,
                    content: entry.content,
                    silent: entry.silent,
                    metadata: { ...entry.metadata, queued: undefined },
                    attachments: attachments.length ? attachments : null,
                }, entry.id);
            }
        }
        // A handler consumes its wake at the durable claim. A prompt or
        // human side may consume only its own wake, not a pending turn for
        // the opposite side. All messages are materialized first in order.
        const persisted = new Map(this.messages.map(message => [message.id, message]));
        const drained = new Set(queue.filter(entry => {
            if (entry.kind !== 'message') return true;
            const message = persisted.get(entry.id);
            if (!message || message.role === 'tool' || message.role === 'system' || message.metadata?.handler_delivered)
                return true;
            const recorded = message.metadata?.side;
            const origin = recorded === 'a' || recorded === 'b' ? recorded : message.role === 'assistant' ? 'a' : 'b';
            const target = origin === 'a' ? 'b' : 'a';
            const config = target === 'a' ? this.agent.sideA : this.agent.sideB;
            return entry.side !== target || (entry.side === activeSide && !config?.handler);
        }).map(entry => entry.id));
        if (drained.size)
            this.store.saveQueue(this.data.id, this.store.loadQueue(this.data.id).filter(entry => !drained.has(entry.id)));
        return queue.filter((entry) => entry.kind === 'tool');`);

    }
    if (part === "loader") {
      const validation = source.indexOf("export function validateRegistry(");
      if (validation < 0) throw Error("Missing registry validation");
      source = `import { parseQualifiedName, validateAgentDefinition } from "@standardagents/spec";
export const unqualify = name => parseQualifiedName(name)[1];
const USER_SCOPE_HOOKS = new Set(["user_client_attached", "user_client_detached", "user_value_changed"]);
` + source.slice(validation);
    }
    if (part === "runtime") {
      source = replace(source,
        "this.thread.store.saveMessages(this.thread.threadId, this.thread.messages);",
        `this.thread.store.saveMessages(this.thread.threadId, this.thread.messages);
            this.runtime.notify({ type: 'message_updated', threadId: this.thread.threadId, message });`);
      // Upstream cache binds provider context to the first thread of each model.
      // Scope it by thread so child runs do not inherit another thread's provider state.
      source = replace(source, "this.providers.get(model.name)",
        "this.providers.get(JSON.stringify([thread.threadId, this.registry.qualify(model.name)]))");
      source = replace(source, "this.providers.set(model.name, provider)",
        "this.providers.set(JSON.stringify([thread.threadId, this.registry.qualify(model.name)]), provider)");
      source = 'import { AsyncLocalStorage } from "node:async_hooks";\n' + source;
      source = replace(source, "toolCallStack = [];", "toolCaller = new AsyncLocalStorage();");
      source = replace(source, "this.toolCallStack[this.toolCallStack.length - 1]", "this.toolCaller.getStore()");
      source = replace(source, `this.toolCallStack.push({ uses: tool.uses });
            try {
                return normalizeToolResult(await tool.execute(thread, validated.value));
            }
            finally {
                this.toolCallStack.pop();
            }`, `return this.toolCaller.run({ uses: tool.uses },
                async () => normalizeToolResult(await tool.execute(thread, validated.value)));`);

    }
    if (part === "sandbox") {
      source = replace(source, "import { stripTypeScriptTypes } from 'node:module';",
        'import { stripTypeScriptTypes, getQuickJS } from "../quickjs.ts";');
      source = replace(source, "import { getQuickJS } from 'quickjs-emscripten';", "");
      source = replace(source, "const engine = getQuickJS();", "const engine = { then(ok, fail) { return getQuickJS().then(ok, fail); } };");
      // Preserve the graph-relative classification after resolving against
      // an entry filename such as "src/main.ts" (without a leading "./").
      source = replace(source, 'return canonicalSpecifier(dir ? `${dir}/${requested}` : requested);',
        'return canonicalSpecifier(dir ? `./${dir}/${requested}` : requested);');
      source = replace(source, "            if (!Object.hasOwn(imports, name))", `            if (name.startsWith('/') || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(name) ||
                !Object.hasOwn(imports, name))`);
      // Guest export names are not local declarations. Generate safe
      // bindings and use ECMAScript's string-literal export names.
      source = replace(source, `    for (const key of keys) {
        // A key that is not an identifier cannot be a named export; callers import those through \`default\`.
        if (key !== 'default' && /^[A-Za-z_$][\\w$]*$/.test(key))
            lines.push(\`export const \${key} = ns[\${JSON.stringify(key)}];\`);
    }`, `    for (const [index, key] of keys.entries()) {
        if (key === 'default')
            continue;
        const exportName = JSON.stringify(key);
        lines.push(\`const binding\${index} = ns[\${exportName}]; export { binding\${index} as \${exportName} };\`);
    }`);
      // Resolve object exports via Promise assimilation, not a preliminary
      // property read. ECMAScript reads a then getter once and turns a throw
      // from that getter into rejection.
      source = replace(source, `    if (isThenable(context, value)) {
        const awaited = await settle(context, runtime, value, termination);
        value.dispose();`, `    const candidateType = context.typeof(value);
    if ((candidateType === 'object' && !context.eq(value, context.null)) || candidateType === 'function') {
        let awaited;
        try {
            awaited = await settle(context, runtime, value, termination);
        }
        finally {
            value.dispose();
        }`);
      // Resolve/reject borrow their argument. Dispose the temporary guest
      // value ourselves and do not touch the VM after its deferred is dropped.
      source = replace(source, "const ABANDONED = new Promise(() => { });\n", "");
      source = replace(source, "/** A bridge that settles after its context died has nothing to hand back, and no handle to mint. */\n", "");
      source = replace(source, `    const deferred = context.newPromise(result.then((value) => (context.alive ? marshalIn(context, codec, value) : ABANDONED), (error) => {
        // Settling after teardown must not reach into the dead context, so the bridge is left pending.
        if (!context.alive)
            return ABANDONED;
        throw error;
    }));`, `    const deferred = context.newPromise();`);
      // A native heap failure crossing a synchronous return must not
      // become a catchable empty host error or a successful guest result.
      source = replace(source, `    const result = fn(...argHandles.map((arg) => marshalOut(context, codec, arg)));
    if (!(result instanceof Promise))
        return marshalIn(context, codec, result);`, `    if (bridgeHeapFailures.has(context))
        return context.undefined;
    let args;
    try {
        args = argHandles.map(arg => marshalOut(context, codec, arg));
    }
    catch (error) {
        if (!(error instanceof GuestHeapLimitError))
            throw error;
        // Arguments are borrowed from the native callback. Only the codec
        // result is ours to release. Never invoke the host with partial args.
        bridgeHeapFailures.add(context);
        return context.undefined;
    }
    const result = fn(...args);
    if (!(result instanceof Promise)) {
        try {
            return marshalIn(context, codec, result);
        }
        catch (error) {
            if (!(error instanceof GuestHeapLimitError))
                throw error;
            bridgeHeapFailures.add(context);
            // Do not allocate an additional exception on the exhausted heap.
            // The outer evaluator owns settlement; further host calls are fenced.
            return context.undefined;
        }
    }`);
      source = replace(source, "    pending.add(deferred);", `    pending.add(deferred);
    const active = () => context.alive && pending.has(deferred) && deferred.alive;
    const open = () => active() && !bridgeHeapFailures.has(context);
    const reject = (error) => {
        if (!active())
            return;
        // A failed native transfer is terminal for this execution. Do not
        // allocate a new guest error or let a catch block hide the heap limit.
        if (bridgeHeapFailures.has(context) || error instanceof GuestHeapLimitError) {
            bridgeHeapFailures.add(context);
            guestWaiters.get(context)?.();
            return;
        }
        try {
            checkedInputHandle(context, context.newError(error instanceof Error ? error.message : String(error))).consume(deferred.reject);
        }
        catch (failure) {
            if (!(failure instanceof GuestHeapLimitError))
                throw failure;
            bridgeHeapFailures.add(context);
            guestWaiters.get(context)?.();
        }
    };
    void result.then((value) => {
        if (!open())
            return;
        try {
            marshalIn(context, codec, value).consume(deferred.resolve);
            // Promise resolution can invoke a guest then getter. Wake the
            // parked pump even when that getter latched a bridge failure.
            if (bridgeHeapFailures.has(context))
                guestWaiters.get(context)?.();
        }
        catch (error) {
            reject(error);
        }
    }, reject);`);
      // When no guest jobs are queued, only host bridge completion or an
      // explicit cancellation can resume the VM. Do not poll or time it out.
      source = replace(source, "const bridgedPromises = new WeakMap();",
        "const bridgedPromises = new WeakMap();\nconst guestWaiters = new WeakMap();\nconst bridgeHeapFailures = new WeakSet();");
      source = replace(source, "    void deferred.settled.then(() => {\n", `    void deferred.settled.then(() => {
        guestWaiters.get(context)?.();
`);
      const settled = source.indexOf("const settle = async (context, runtime, handle, termination) => {");
      const next = source.indexOf("const isThenable =", settled);
      if (settled < 0 || next < 0) throw Error("Unexpected sandbox settlement boundary");
      source = source.slice(0, settled) + `const settle = async (context, runtime, handle, termination) => {
    const stopped = () => ({ terminated: termination.reason ?? TERMINATED_BY_CALLER });
    const heapFailed = () => bridgeHeapFailures.has(context);
    const heapFailure = () => ({ error: { name: 'InternalError', message: OUT_OF_MEMORY } });
    if (termination.requested)
        return stopped();
    if (heapFailed())
        return heapFailure();
    const settled = context.resolvePromise(handle);
    let done = false;
    const wake = () => guestWaiters.get(context)?.();
    const markDone = () => { done = true; wake(); };
    void settled.then(markDone, markDone);
    termination.notify = wake;
    try {
        while (!done && !termination.requested && !heapFailed()) {
            const jobs = runtime.executePendingJobs(JOBS_PER_BATCH);
            if (heapFailed()) {
                jobs.error?.dispose();
                return termination.requested ? stopped() : heapFailure();
            }
            if (jobs.error) {
                const error = context.dump(jobs.error);
                jobs.error.dispose();
                return { error };
            }
            // Let already queued bridge completions and the result observer
            // run before deciding whether to drive more guest jobs or park.
            await Promise.resolve();
            if (done || termination.requested || heapFailed())
                break;
            if (runtime.hasPendingJob()) {
                // A real host turn gives timers and cancellation a chance to
                // run even if each guest batch schedules another batch.
                await new Promise(resolve => setTimeout(resolve, 0));
            }
            else {
                await new Promise(resolve => guestWaiters.set(context, resolve));
                guestWaiters.delete(context);
            }
        }
        if (!done)
            return termination.requested ? stopped() : heapFailure();
        const result = await settled;
        if (termination.requested || heapFailed()) {
            (result.error ?? result.value).dispose();
            return termination.requested ? stopped() : heapFailure();
        }
        if (result.error) {
            const error = context.dump(result.error);
            result.error.dispose();
            return { error };
        }
        return { value: result.value };
    }
    finally {
        delete termination.notify;
        guestWaiters.delete(context);
    }
};
` + source.slice(next);
      source = replace(source, "        this.termination.reason = reason;",
        "        this.termination.reason = reason;\n        this.termination.notify?.();");

      // Limit guest CPU via QuickJS interrupt checkpoints. Time spent waiting
      // for an explicitly bridged operation is not guest CPU consumption.
      source = replace(source, "const MEMORY_CEILING_BYTES = 32768 * 64 * 1024;",
        "const MEMORY_CEILING_BYTES = 64 * 1024 * 1024;");
      source = replace(source, "/** The WASM module declares 32768 pages of 64 KiB; a larger request is clamped to it. */",
        "/** Workers profile guest ceiling; a larger request is clamped to it. */");
      source = replace(source, "    const QuickJS = await engine;", `    const QuickJS = await engine;
    if (handle.termination.requested) {
        return finish('terminated', { error: { name: 'Error', message: handle.termination.reason ?? TERMINATED_BY_CALLER } });
    }`);
      source = replace(source,
        "    const runtime = QuickJS.newRuntime();\n    // §14.4: a request above the module ceiling is clamped, and the message names the effective limit.\n    const memoryLimitBytes = Math.min(options.memoryLimitBytes ?? DEFAULT_MEMORY_LIMIT_BYTES, MEMORY_CEILING_BYTES);\n    runtime.setMemoryLimit(memoryLimitBytes);",
        `    const requestedMemory = options.memoryLimitBytes ?? DEFAULT_MEMORY_LIMIT_BYTES;
    // The pinned QuickJS binding treats -1 as unlimited. Never pass it through.
    if (!Number.isSafeInteger(requestedMemory) || requestedMemory < 0)
        return finish('error', { error: { name: 'RangeError', message: 'memoryLimitBytes must be a non-negative safe integer' } });
    const memoryLimitBytes = Math.min(requestedMemory, MEMORY_CEILING_BYTES);
    const exhausted = () => finish('memory', {
        error: { name: 'InternalError', message: \`\${OUT_OF_MEMORY}: memory limit \${memoryLimitBytes} bytes\` },
    });
    const runtime = QuickJS.newRuntime({ memoryLimitBytes: MEMORY_CEILING_BYTES });
    let context, codec;
    let checkpoints = 0;
    runtime.setInterruptHandler(() => {
        if (handle.termination.requested) return true;
        // A guest may keep running inside a getter after its nested bridge
        // failed. Interrupt it at the next checkpoint without replacing the
        // already-terminal heap failure with a CPU-limit termination.
        if (context && bridgeHeapFailures.has(context)) return true;
        if (++checkpoints < 1000) return false;
        handle.terminate("Worker sandbox resource limit");
        return true;
    });`);
      source = replace(source, `    const context = runtime.newContext();
    let codec;
    try {
        codec = guestCodec(context);
        harden(context);`, `    try {
        // Build only the fixed VM/codec before lowering the cap. A budget
        // smaller than bootstrap must settle without running guest code or
        // passing a partially created native context to cleanup.
        context = runtime.newContext();
        codec = guestCodec(context);
        harden(context);
        if (memoryLimitBytes < MEMORY_CEILING_BYTES) {
            // Reuse the existing context for the pinned allocator's current
            // usage estimate. This is not a peak-heap measurement.
            runtime.context = context;
            const usage = runtime.computeMemoryUsage().consume(stats =>
                context.getProp(stats, 'memory_used_size').consume(size => context.getNumber(size)));
            if (!Number.isSafeInteger(usage) || usage <= 0)
                throw new Error('QuickJS bootstrap memory accounting unavailable');
            if (usage > memoryLimitBytes)
                return exhausted();
            runtime.setMemoryLimit(memoryLimitBytes);
        }`);
      source = replace(source, `        dropBridgedPromises(context);`, `        if (context)
            dropBridgedPromises(context);`);
      source = replace(source, `        context.dispose();\n        runtime.dispose();`, `        context?.dispose();\n        runtime.dispose();`);
      source = replace(source, "const finishFailure = (dumped) => {", `const finishFailure = (dumped) => {
        if (termination.requested)
            return finish('terminated', { error: { name: 'Error', message: termination.reason ?? TERMINATED_BY_CALLER } });`);
      source = replace(source, "            return memoryFailure(dumped) ?? finish('error', { error: sandboxError(dumped, filename, lineOffset) });",
        `            return termination.requested ? terminatedResult(termination.reason ?? TERMINATED_BY_CALLER)
                : memoryFailure(dumped) ?? finish('error', { error: sandboxError(dumped, filename, lineOffset) });`);

      // The reporting capability is opt-in and follows the same scoped
      // clone/proxy path as other module-scope globals.
      source = replace(source, "            termination: handle.termination,", "            termination: handle.termination,\n            reports: handle.reports,");
      source = replace(source, "memoryLimitBytes, termination, finish } = args;", "memoryLimitBytes, termination, reports, finish } = args;");
      source = replace(source, "    const globals = options.globals ?? {};", `    const report = options.report;
    const globals = typeof report === 'function' ? { ...options.globals, report(value) {
        reports.push(value);
        report(value);
    } } : options.globals ?? {};`);
      source = sandboxDiagnosticPatch(source, replace);
      source = sandboxBindingsPatch(source, replace);
      source = sandboxSourceUnitsPatch(source, replace);
      source = sandboxTransferPatch(source, replace);
      source = sandboxBinaryPatch(source, replace);
      source = sandboxRecordPatch(source, replace);
      source = sandboxArrayPatch(source, replace);
      source = sandboxPromiseValuesPatch(source, replace);
      source = sandboxGraphPatch(source, replace);
      source = sandboxArgumentGraphPatch(source, replace);
      source = sandboxBinaryGraphPatch(source, replace);
      source = sandboxLocalClonePatch(source, replace);
      source = replace(source, `                        logs.push({ level, args: argHandles.map((arg) => marshalOut(context, codec, arg)), timestamp: Date.now() });
                        return context.undefined;`, `                        if (!bridgeHeapFailures.has(context)) {
                            try {
                                logs.push({ level, args: marshalOutArgs(context, codec, argHandles), timestamp: Date.now() });
                            }
                            catch (error) {
                                if (!(error instanceof GuestHeapLimitError))
                                    throw error;
                                bridgeHeapFailures.add(context);
                            }
                        }
                        return context.undefined;`);

      // Check both synchronous entry and selected export boundaries before
      // reading the returned handle or interpreting a guest error.
      source = replace(source, "    const outcome = context.evalCode(prefix + code, entryModule, { type: 'module' });",
        `    const outcome = context.evalCode(prefix + code, entryModule, { type: 'module' });
    if (bridgeHeapFailures.has(context)) {
        (outcome.error ?? outcome.value).dispose();
        throw new GuestHeapLimitError();
    }`);
      source = replace(source, "        if (called.error) {",
        `        if (bridgeHeapFailures.has(context)) {
            (called.error ?? called.value).dispose();
            throw new GuestHeapLimitError();
        }
        if (called.error) {`);

      source = 'import { readCodeOptions } from "../code-options.ts";\n' + source;
      source = replace(source, "    const filename = options.filename ?? DEFAULT_FILENAME;\n", "");
      source = replace(source, "    // §14.6: types are erased before evaluation, never checked.", `    try {
        options = readCodeOptions(options);
    }
    catch (error) {
        return finish('error', { error: { name: 'TypeError', message: error instanceof TypeError ? error.message : 'Invalid runCode options' } });
    }
    const filename = options.filename ?? DEFAULT_FILENAME;
    // §14.6: types are erased before evaluation, never checked.`);
    }
    if (part === "util") {
      for (const prefix of ["import { mkdirSync", "import { dirname"]) {
        const line = source.split("\n").find(x => x.startsWith(prefix));
        if (!line) throw Error("Unexpected utility imports");
        source = replace(source, line + "\n", "");
      }
      const from = source.indexOf("export function readJson(");
      const to = source.indexOf("export function parseJson(");
      if (from < 0 || to < from) throw Error("Unexpected utility boundary");
      source = source.slice(0, from) + source.slice(to);
    }
    source = stopPatch(part, streamPatch(part, namespacePatch(part, source, replace), replace), replace);
    if (part === "runtime") {
      source = replace(source, "const tools = await this.thread.drainQueue();",
        "const tools = await this.thread.drainQueue(this.currentSide);");
      // For a focused prompt, establish the previous-turn cutoff once. If
      // recomputed after every provider call, a fresh tool-call message moves
      // the cutoff and its matching result is then discarded as an orphan.
      // Keep stable IDs rather than offsets: a client can delete older rows
      // while a tool is waiting.
      source = replace(source, "let steps = 0;\n        let outcome = { kind: 'turn', reason: 'max_side_steps' };",
        `const omittedHistory = new Set();
        if (!prompt.includeChat) {
            const rows = this.thread.messages;
            const lastOwn = rows.findLastIndex(message => (message.depth ?? 0) === 0 &&
                message.role !== 'tool' && sideOfMessage(message) === side);
            for (let index = 0; index <= lastOwn; index++)
                omittedHistory.add(rows[index].id);
        }
        let steps = 0;
        let outcome = { kind: 'turn', reason: 'max_side_steps' };`);
      source = replace(source, "await this.buildRequest(prompt, side);", "await this.buildRequest(prompt, side, omittedHistory);");
      source = replace(source, "async buildRequest(prompt, side) {", "async buildRequest(prompt, side, omittedHistory) {");
      // The pinned projection copies rows but shares nested metadata, tool
      // calls and attachment references with the live history. Filters may
      // modify their request view without implicitly changing stored messages.
      source = replace(source, "let snapshot = this.eligibleHistory(prompt, side);",
        "let snapshot = structuredClone(this.eligibleHistory(prompt, omittedHistory));");
      source = replace(source, `    eligibleHistory(prompt, side) {
        let rows = this.thread.messages.filter((message) => (message.depth ?? 0) === 0);
        if (!prompt.includeChat) {
            let lastOwn = -1;
            rows.forEach((message, index) => {
                if (sideOfMessage(message) === side && message.role !== 'tool')
                    lastOwn = index;
            });
            if (lastOwn >= 0)
                rows = rows.slice(lastOwn + 1);
        }`, `    eligibleHistory(prompt, omittedHistory) {
        let rows = this.thread.messages.filter(message => (message.depth ?? 0) === 0 && !omittedHistory.has(message.id));`);
      // Tool hooks are trusted and may rewrite a result. Redact the final
      // text before it becomes persisted history and reaches clients/models.
      source = replace(source,
        "content: result.status === 'success' ? (result.result ?? '') : (result.error ?? 'Tool failed'),",
        "content: this.thread.redact(result.status === 'success' ? (result.result ?? '') : (result.error ?? 'Tool failed')),");
      source = replace(source,
        "this.runtime.onEvent?.({ type: 'tool_done', threadId: this.thread.threadId, name: call.name, status: result.status, error: result.error });",
        `this.runtime.notify({ type: 'tool_done', threadId: this.thread.threadId, name: call.name,
            status: result.status, error: result.error === undefined ? undefined : this.thread.redact(result.error) });
        this.runtime.notify({ type: 'event', threadId: this.thread.threadId, event: 'tool_call_done',
            data: { id: call.id, name: call.name, status: result.status } });`);
      // Named requests do not use model-facing aliases. Store the caller's
      // package separately from the target so qualified names do not grant
      // access to otherwise private tools.
      source = replace(source, `    async invokeToolUnredacted(thread, name, args) {
        const caller = this.toolCaller.getStore();
        if (caller?.uses && !caller.uses.some((target) => this.registry.qualify(target) === this.registry.qualify(name))) {
            return { status: 'error', error: \`Tool '\${name}' is not declared in this tool's 'uses' list\` };
        }`, `    toolDependencyError(name) {
        const caller = this.toolCaller.getStore();
        if (caller?.uses && !caller.uses.some((target) => this.registry.qualify(target) === this.registry.qualify(name))) {
            return \`Tool '\${name}' is not declared in this tool's 'uses' list\`;
        }
    }
    async invokeToolUnredacted(thread, name, args) {
        const denied = this.toolDependencyError(name);
        if (denied) return { status: 'error', error: denied };`);
      source = replace(source,
        "const entry = { kind: 'tool', id: newId(), side: thread.activeSide ?? 'a', name, args };",
        `const denied = this.toolDependencyError(name);
        if (denied) throw new Error(denied);
        const entry = { kind: 'tool', id: newId(), side: thread.activeSide ?? 'a', name, args,
            namespace: this.currentToolNamespace() };`);
      // Endpoint views deliberately expose execution=null. Looking up the
      // thread ID alone would lend an unrelated live turn to invokeTool.
      source = replace(source,
        `        const execution = this.executions.get(thread.threadId);
        if (LIFECYCLE_TOOLS.has(name)) {`,
        `        const active = this.executions.get(thread.threadId);
        const execution = active && thread.execution === active.state ? active : undefined;
        if (LIFECYCLE_TOOLS.has(name)) {`);
      // Named requests run in their caller's scope, not the live prompt's
      // provider-facing aliases (an endpoint may run during another package's turn).
      source = replace(source,
        `const spec = execution?.toolSpecs.find((entry) => entry.name === name && entry.kind !== 'lifecycle') ??
            this.globalToolSpec(name);`,
        "const spec = this.globalToolSpec(name);");
      source = replace(source, "    async executeQueuedTool(entry) {", `    async executeQueuedTool(entry) {
        return this.runtime.withQueuedToolNamespace(entry.namespace, () =>
            this.runtime.toolCaller.run(undefined, () => this.executeScopedQueuedTool(entry)));
    }
    async executeScopedQueuedTool(entry) {`);
      source = replace(source,
        "await this.executeToolCall({ id: entry.id, name: entry.name, arguments: entry.args }, entry.side, null, this.thread.activePrompt);",
        `await this.executeToolCall({ id: entry.id, name: entry.name, arguments: entry.args },
            entry.side, null, this.thread.activePrompt, this.runtime.globalToolSpec(entry.name));`);
      source = replace(source, "async executeToolCall(call, side, config, promptName) {\n        const spec = this.toolSpecs.find((entry) => entry.name === call.name);",
        `async executeToolCall(call, side, config, promptName, namedSpec) {
        const spec = namedSpec === undefined ? this.toolSpecs.find((entry) => entry.name === call.name) : namedSpec;`);
      // Retain a durable claim before running side effects. An interruption
      // is observable without re-executing an invocation of unknown outcome.
      source = replace(source, `            metadata.handler_delivered = true;
            this.thread.store.saveMessages(this.thread.threadId, this.thread.messages);`,
        `            const pause = this.thread.store.pauseFixtureHandlerClaim?.(message);
            if (pause) {
                this.runtime.emit(this.thread, 'fixture_before_handler_claim', { messageId: message.id });
                await pause;
                if (this.userAborted) break;
            }
            this.thread.store.beginHandler(this.thread.threadId, this.thread.messages, message);`);
      source = replace(source, `            try {
                await handler.execute(this.thread, message);
            }
            catch (error) {
                if (this.userAborted) break;
                this.runtime.onEvent?.({ type: 'error', threadId: this.thread.threadId, message: \`Handler '\${config.handler}' failed: \${errorMessage(error)}\` });
                this.log('error', \`Handler '\${config.handler}' failed: \${errorMessage(error)}\`);
            }`, `            let failed = false;
            try {
                await handler.execute(this.thread, message);
            }
            catch {
                if (!this.userAborted) {
                    failed = true;
                    this.runtime.notify({ type: 'handler_failed', threadId: this.thread.threadId,
                        messageId: message.id, handler: config.handler });
                }
            }
            const result = this.thread.store.finishHandler(this.thread.threadId, this.thread.messages,
                this.userAborted ? 'aborted' : failed ? 'failed' : null);
            if (result?.message)
                this.runtime.notify({ type: 'message_updated', threadId: this.thread.threadId, message: result.message });`);
    }
    source = providerHistoryPatch(part, source, replace);
    source = subpromptAttachmentPatch(part, source, replace);
    source = subpromptContextPatch(part, source, replace);
    source = handoffCompositionPatch(part, source, replace);
    source = handoffInputPatch(part, source, replace);
    source = nestedToolHooksPatch(part, source, replace);
    source = childMessagePatch(part, source, replace);
    source = childResultPatch(part, source, replace);
    source = immediateBootstrapPatch(part, source, replace);
    source = scopedBootstrapPatch(part, source, replace);
    source = queuedClaimPatch(part, source, replace);
    source = subpromptRecordPatch(part, source, replace);
    source = queuedPromptRecordPatch(part, source, replace);
    source = queuedLifecyclePatch(part, source, replace);
    source = activeDeletionPatch(part, source, replace);
    source = nestedReasoningProvenancePatch(part, source, replace);
    if (part === "thread") {
      source = replace(source, `        } else {
            this.store.saveMessages(this.data.id, next);
        }
        this.messages.push(message);`, `        } else if (presentation && acceptedId) {
            this.store.saveModelSettlement(this.data.id, next, message);
        } else {
            this.store.saveMessages(this.data.id, next);
        }
        this.messages.push(message);`);
    }
    source = rootReasoningProvenancePatch(part, source, replace);
    source = requiredEnvPatch(part, source, replace);
    source = functionEnvPatch(part, source, replace);
    source = nestedPromptEnvPatch(part, source, replace);
    source = rootSecretOutputPatch(part, source, replace);
    source = userEnvironmentPatch(part, source, replace);
    source = accountRelationshipFlagsPatch(part, source, replace);
    source = scopedAccountValuesPatch(part, source, replace);
    source = scopedDefinitionGraphPatch(part, source, replace);
    source = effectClaimPatch(part, source, replace);
    source = pendingModelDeletionPatch(part, source, replace);
    source = pendingInputDeletionPatch(part, source, replace);
    source = effectTerminationPatch(part, source, replace);
    source = threadTerminationPatch(part, source, replace);
    source = threadKvIsolationPatch(part, source, replace);
    source = providerExtensionPatch(part, source, replace);
    source = providerSecretErrorPatch(part, source, replace);
    source = providerTransportPatch(part, source, replace);
    source = providerMetadataPatch(part, source, replace);
    if (part === "runtime") {
      source = 'import { providerFailure } from "../provider-failure.ts";\n' + source;
      source = replace(source, "                            if (required && !effective.signal?.aborted && (consuming || nativeMayRun))",
        `                            if (!effective.signal?.aborted && !draft?.persistenceFailed) {
                                try {
                                    const failure = providerFailure(error, provider.name, thread.threadId, nested,
                                        draft ? "stream" : "generate", attemptSecrets, thread.knownSecretEnv());
                                    if (failure) this.notify(failure);
                                } catch { /* Optional observers cannot affect provider settlement. */ }
                            }
                            if (required && !effective.signal?.aborted && (consuming || nativeMayRun))`);
    }
    if (part === "runtime") {
      // Both root and nested requests use the same context assembly. Keep
      // progressive skill disclosure before the system hook and out of history.
      source = replace(source, "let system = await this.runtime.renderPrompt(thread, prompt, new Set());",
        "let system = await this.runtime.renderPrompt(thread, prompt, new Set());\n        system += await this.runtime.ambientSkillMetadata(thread);");
    }
    await writeFile(target, "// Adapted for ohAgent from @t-works/standardagents-runtime (MIT).\n" + source);
  }
  let declaration = await readFile(join(dist, part + ".d.ts"), "utf8");
  if (part === "thread") declaration = replace(declaration, "drainQueue(): Promise<QueueEntry[]>;",
    "drainQueue(activeSide: 'a' | 'b'): Promise<QueueEntry[]>;");
  if (part === "contract") declaration = replace(declaration, "export type RuntimeEvent = ",
    "export type RuntimeEvent = { type: 'handler_failed'; threadId: string; messageId: string; handler: string } | import(\"../provider-failure\").ProviderFailure | ");
  if (part === "store") {
    declaration = replace(declaration, "    env: Record<string, string>;", "    env: Record<string, string>;\n    runtimeOnlyEnv?: string[];");
    declaration = replace(declaration, "    env?: Record<string, string>;", "    env?: Record<string, string>;\n    runtimeOnlyEnv?: string[];");
    declaration = replace(declaration, "role: 'user' | 'assistant';", "role: 'user' | 'assistant' | 'system';");
    declaration = replace(declaration, "    args: Record<string, unknown>;", "    args: Record<string, unknown>;\n    namespace?: string;");
  }
  declaration = scopedBootstrapDeclarations(part, declaration, replace);
  declaration = providerSecretErrorDeclarations(part, declaration, replace);
  await writeFile(new URL(part + ".d.ts", out), stopDeclarations(part, streamDeclarations(part, declaration, replace), replace));
}
await copyFile(join(dist, "..", "LICENSE"), new URL("UPSTREAM-LICENSE", out));

await copyFile(require.resolve("@jitl/quickjs-wasmfile-release-sync/wasm"), new URL("quickjs.wasm", out));

// Load the pinned compiler as a browser script, never its Node system.
// Keep the Apache notice and defer initialization until a namespace is seen.
const compiler = await readFile(require.resolve("typescript"), "utf8");
await writeFile(new URL("guest-ts.js", out), `let compiler;
export function getCompiler() {
  if (compiler) return compiler;
  const process = undefined, require = undefined, module = undefined;
  ${compiler}
  return compiler = ts;
}
`);
await writeFile(new URL("guest-ts.d.ts", out),
  'export function getCompiler(): typeof import("typescript");\n');
