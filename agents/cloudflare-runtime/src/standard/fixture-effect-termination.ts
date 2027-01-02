import { defineEffect, defineThreadEndpoint } from "@standardagents/spec";
import type { DecisionProviderFactory, ThreadState } from "@standardagents/spec";
import { z } from "zod";

// Test-only in-isolate observations, separate from the durable state whose
// mutation must be denied after explicit termination. No external service.
const observations = new Map<string, {
  execution: boolean; phase: string; outcome?: string; decisionAborted?: boolean;
  guestContinued?: boolean; bridgeReturned?: boolean; outsideScopeBlocked?: boolean; parentBlocked?: boolean; parentTerminateBlocked?: boolean; released?: boolean; late?: Record<string, boolean>;
}>();
const retainedCallbacks = new Map<string, () => Promise<void>>();

export const terminationEffect = defineEffect("Fixture effect termination",
  z.object({ mode: z.enum(["native", "sandbox", "decision", "self"]) }), async (state, { mode }) => {
    const probe = { execution: state.execution !== null, phase: "entered" } as NonNullable<ReturnType<typeof observations.get>>;
    observations.set(state.threadId, probe);
    // An event/callback may be invoked by a different asynchronous origin.
    // The effect's retained ThreadState must still carry its original scope.
    const parent = await state.getParentThread();
    retainedCallbacks.set(state.threadId, async () => {
      try { await state.setValue("termination-outside-scope", true); probe.outsideScopeBlocked = false; }
      catch { probe.outsideScopeBlocked = true; }
      if (parent) {
        try { await parent.setValue("effect-late-parent", true); probe.parentBlocked = false; }
        catch { probe.parentBlocked = true; }
        try { await parent.terminate(); probe.parentTerminateBlocked = false; }
        catch { probe.parentTerminateBlocked = true; }
      }
    });
    const wait = async () => {
      const until = Date.now() + 5000;
      while (!probe.released && !await state.getValue("termination-release") && Date.now() < until)
        await new Promise(resolve => setTimeout(resolve, 15));
    };
    if (mode === "sandbox" || mode === "decision") {
      await cancellableProbe(state, mode, probe, wait);
    } else {
      probe.phase = "waiting";
      await wait(); // arbitrary native code may ignore cancellation
      if (mode === "self") {
        try { await state.terminate(); probe.outcome = "resolved"; }
        catch { probe.outcome = "rejected"; }
      }
    }
    const late: Record<string, boolean> = {};
    async function attempt(name: string, fn: () => unknown) {
      try { await fn(); late[name] = false; } catch { late[name] = true; }
    }
    await attempt("kv", () => state.setValue("termination-late", true));
    await attempt("file", () => state.writeFile("/termination-late.txt", "late", "text/plain"));
    await attempt("message", () => state.injectMessage({ role: "assistant", content: "termination-late" }));
    await attempt("queue", () => state.queueMessage({ role: "user", content: "termination-late" }));
    await attempt("queueTool", () => state.queueTool("record", {}));
    await attempt("invokeTool", () => state.invokeTool("record", {}));
    await attempt("schedule", () => state.scheduleEffect("receipt_effect", { label: "late", payload: 0, mode: "done" }, 0));
    await attempt("event", () => state.emit("termination-late", {}));
    await attempt("parent", () => state.notifyParent("termination-late"));
    await attempt("status", () => state.setStatus("termination-late"));
    await attempt("terminate", () => state.terminate());
    await attempt("code", () => state.runCode("export default 42;"));
    probe.late = late;
    probe.phase = "settled";
  });

export const scheduleTerminationEffect = defineThreadEndpoint(async (req, state) => {
  const { mode } = z.object({ mode: z.enum(["native", "sandbox", "decision", "self"]) }).parse(await req.json());
  const effectId = await state.scheduleEffect("termination_effect", { mode }, 200);
  const successor = await state.scheduleEffect("receipt_effect", { label: "after-termination", payload: 313, mode: "done" }, 450);
  return Response.json({ effectId, successor });
});
export const releaseTerminationEffect = defineThreadEndpoint(async (_req, state) => {
  await state.setValue("termination-release", true);
  await retainedCallbacks.get(state.threadId)?.();
  retainedCallbacks.delete(state.threadId);
  return Response.json({ ok: true });
});
export const inspectTerminationEffect = defineThreadEndpoint(async (_req, state) =>
  Response.json(observations.get(state.threadId) ?? null));

// The addressed test thread is a surviving peer. Inspect/release only
// synthetic in-memory observations after deletion removed the target route.
export const peerTerminationEffect = defineThreadEndpoint(async (req, state) => {
  const { target, release } = z.object({ target: z.uuid(), release: z.boolean() }).parse(await req.json());
  const probe = observations.get(target);
  if (!probe || target === state.threadId) return Response.json(null, { status: 404 });
  if (release) {
    probe.released = true;
    await retainedCallbacks.get(target)?.();
    retainedCallbacks.delete(target);
  }
  return Response.json(probe);
});

export const triggerSelfTerminationEffect = defineThreadEndpoint(async (_req, state) => {
  // Unlike the post-cancellation release, this does not call retained state.
  await state.setValue("termination-release", true);
  return Response.json({ ok: true });
});
export const terminateFromState = defineThreadEndpoint(async (_req, state) => {
  await state.terminate();
  return Response.json({ ok: true });
});

async function cancellableProbe(state: ThreadState, mode: "sandbox" | "decision",
  probe: NonNullable<ReturnType<typeof observations.get>>, wait: () => Promise<void>) {
  if (mode === "sandbox") {
    const result = await state.runCode(`
      import { wait, continueGuest } from "fixture";
      await wait(); continueGuest(); export default 42;
    `, { imports: { fixture: {
      async wait() { probe.phase = "waiting"; await wait(); probe.bridgeReturned = true; },
      continueGuest() { probe.guestContinued = true; },
    } } });
    probe.outcome = result.status;
  } else if (mode === "decision") {
    const provider = (() => ({
      name: "termination-fixture", kind: "decision", specificationVersion: "1",
      async decide(req: { signal?: AbortSignal }) {
        probe.phase = "waiting";
        const signal = req.signal;
        await new Promise<void>((resolve, reject) => {
          const onAbort = () => { clearTimeout(timer); probe.decisionAborted = true; reject(Error("synthetic aborted")); };
          const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort); resolve();
          }, 5000);
          if (signal?.aborted) onAbort();
          else signal?.addEventListener("abort", onAbort, { once: true });
        });
        return { model: "fixture", answers: { yes: { type: "boolean", probability: 1 } },
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } };
      }
    })) as unknown as DecisionProviderFactory;
    try {
      await state.decide({ provider, model: "fixture", context: "fixture",
        questions: { yes: { type: "boolean", instructions: "Fixture?" } }, signal: new AbortController().signal });
      probe.outcome = "resolved";
    } catch { probe.outcome = "rejected"; }
  }
}

export const directTerminationProbe = defineThreadEndpoint(async (req, state) => {
  const { mode } = z.object({ mode: z.enum(["sandbox", "decision"]) }).parse(await req.json());
  const probe = { execution: state.execution !== null, phase: "entered" } as NonNullable<ReturnType<typeof observations.get>>;
  observations.set(state.threadId, probe);
  await cancellableProbe(state, mode, probe, async () => {
    const until = Date.now() + 5000;
    while (!probe.released && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 10));
  });
  probe.phase = "settled";
  return Response.json(probe);
});

// Simulate a native callback run by a separate request after child deletion.
export const retainEndpointProbe = defineThreadEndpoint(async (req, state) => {
  const parent = await state.getParentThread();
  if (!parent) throw Error("Expected fixture parent");
  const probe = { execution: state.execution !== null, phase: "waiting" } as NonNullable<ReturnType<typeof observations.get>>;
  const write = parent.writeFile.bind(parent);
  const local = state.setValue.bind(state);
  retainedCallbacks.set(state.threadId, async () => {
    try { await local("late", true); probe.outsideScopeBlocked = false; }
    catch { probe.outsideScopeBlocked = true; }
    try { await write("/late-child.txt", "late", "text/plain"); probe.parentBlocked = false; }
    catch { probe.parentBlocked = true; }
  });
  observations.set(state.threadId, probe);
  if ((await req.json<{ park: boolean }>()).park) {
    const until = Date.now() + 5000;
    while (!probe.released && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 10));
  }
  return Response.json({ captured: true });
});
