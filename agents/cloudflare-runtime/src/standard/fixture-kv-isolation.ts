import { defineEffect, defineThreadEndpoint } from "@standardagents/spec";
import type { ThreadState } from "@standardagents/spec";
import { z } from "zod";

// Test the ordinary public relationship APIs, not runtime-private storage.
export async function inspectKvRelationships(state: ThreadState) {
  const others: ThreadState[] = [];
  for (const entry of state.children) {
    const child = await state.getChildThread(entry.reference);
    if (child) others.push(child);
  }
  const parent = await state.getParentThread();
  if (parent) {
    others.push(parent);
    for (const entry of parent.children) {
      if (entry.reference === state.threadId) continue;
      const sibling = await parent.getChildThread(entry.reference);
      if (sibling) others.push(sibling);
    }
  }
  const denied = [];
  for (const other of others) {
    let read = false, write = false;
    try { await other.getValue("isolation"); } catch { read = true; }
    try { await other.setValue("isolation", "foreign-write"); } catch { write = true; }
    denied.push({ id: other.threadId, read, write });
  }
  // Following the relationship back to the originating thread is legal.
  const own = parent ? await parent.getChildThread(state.threadId)
    : await others[0]?.getParentThread() ?? null;
  return { denied, own: await own?.getValue("isolation"), local: await state.getValue("isolation") };
}
export const kvIsolationEffect = defineEffect("Fixture KV isolation during effect ownership", z.object({}),
  async state => {
    await state.setValue("kv-effect", await inspectKvRelationships(state));
  });
export const scheduleKvIsolationEffect = defineThreadEndpoint(async (_req, state) =>
  Response.json({ id: await state.scheduleEffect("kv_isolation_effect", {}, 0) }));

export const kvIsolationFixture = defineThreadEndpoint(async (req, state) => {
  if (req.method === "POST") {
    const { value, boundary } = await req.json<{ value: unknown; boundary?: string }>();
    if (boundary === "nested") {
      let inner: Promise<void> | undefined;
      let saved = false;
      try {
        await state.setValue("outer", { get amount() {
          inner = state.setValue("ā".repeat(256), "inner");
          return 20;
        } });
        saved = true;
      } catch { /* The other write may have taken the last slot. */ }
      if (!inner) throw Error("Missing nested write");
      await inner;
      return Response.json({ saved, inner: await state.getValue("ā".repeat(256)),
        outer: await state.getValue("outer") });
    }
    if (boundary === "long-key") {
      await state.setValue("ā".repeat(256) + "x", 1);
      return Response.json({});
    }
    if (boundary === "fill") {
      // Sixteen JSON string values; account for the container, keys and separators.
      const keys = Array.from({ length: 16 }, (_, i) => String(i));
      const overhead = JSON.stringify(Object.fromEntries(keys.map(k => [k, ""]))).length;
      const last = 1024 * 1024 - overhead - 15 * 65534;
      for (const key of keys)
        await state.setValue(key, "x".repeat(key === "15" ? last : 65534));
      return Response.json({ last });
    }
    if (boundary === "resize") {
      const last = await state.getValue("15") as string;
      await state.setValue("15", last + "y");
      return Response.json({});
    }
    if (boundary === "replace") {
      await state.setValue("0", "y");
      return Response.json({});
    }
    await state.setValue("isolation", value);
    await state.setValue("delete-null", 1);
    await state.setValue("delete-undefined", 2);
    await state.setValue("delete-null", null);
    await state.setValue("delete-undefined", undefined);
    await state.setValue("__proto__", { fixture: true });
  }
  if (new URL(req.url).searchParams.has("sizes"))
    return Response.json({ first: (await state.getValue("0") as string)?.length,
      last: (await state.getValue("15") as string)?.length });
  if (new URL(req.url).searchParams.has("probe"))
    return Response.json(await inspectKvRelationships(state));
  return Response.json({ value: await state.getValue("isolation"), missing: await state.getValue("missing"),
    nullDeleted: await state.getValue("delete-null"), undefinedDeleted: await state.getValue("delete-undefined"),
    special: await state.getValue("__proto__"), inherited: await state.getValue("constructor"),
    handler: await state.getValue("kv-handler"), effect: await state.getValue("kv-effect") });
});
