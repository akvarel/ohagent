import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

const bundle = fileURLToPath(new URL("../.bundle/standard/", import.meta.url));
let mf, dir, num = 0;
async function start(root) {
  const wasm = (await readdir(bundle)).find(entry => entry.endsWith(".wasm"));
  assert(wasm, "Wasm must be statically bundled");
  return new Miniflare({
    ...convertV4MiniflareOptions({
      name: "standard", modulesRoot: bundle, modules: [
        { type: "ESModule", path: join(bundle, "fixture-worker.js") },
        { type: "CompiledWasm", path: join(bundle, wasm) },
      ],
      compatibilityDate: "2026-11-30", compatibilityFlags: ["nodejs_compat"],
      durableObjects: { STANDARD_TREES: { className: "StandardTree", useSQLite: true } },
      bindings: { STANDARD_STORAGE_KEY: "ab".repeat(32) },
    }),
    resourcePersistencePath: root,
  });
}
before(async () => { dir = await mkdtemp(join(tmpdir(), "ohagent-standard-")); mf = await start(dir); });
after(async () => { await mf?.dispose(); await rm(dir, { recursive: true, force: true }); });

async function post(path, value) {
  const response = await mf.dispatchFetch("http://runtime" + path, { method: "POST", body: JSON.stringify(value) });
  return { status: response.status, body: await response.json() };
}

async function make(agent = "probe") {
  const params = { tenant: "tenant-1", tree: "tree-" + ++num, package: "ohagent-standard-fixture", agent };
  const result = await post("/threads/create", params);
  assert.equal(result.status, 201, JSON.stringify(result));
  return { tenant: params.tenant, tree: params.tree, thread: result.body.thread };
}

async function turn(id, content, expected) {
  assert.equal((await post("/threads/message", { ...id, content })).status, 202);
  return waitFor(id, expected);
}
async function waitFor(id, predicate) {
  const until = Date.now() + 4000;
  let latest;
  do {
    const result = await post("/threads/status", id);
    assert.equal(result.status, 200);
    latest = result.body;
    if (predicate(latest)) return latest;
    await sleep(20);
  } while (Date.now() < until);
  assert.fail(JSON.stringify(latest));
}
const hasText = (needle) => body => body.messages.some(m => typeof m.content === "string" && m.content.includes(needle));

test("loads a packed agent and executes model and ordered tools in workerd", async () => {
  const id = await make();
  const actual = await turn(id, "record", hasText("fixture-ok"));
  assert(hasText("recorded")(actual));
  assert.equal((await post("/threads/status", { ...id, tenant: "tenant-2" })).status, 404);
});

test("actually evaluates TypeScript through ThreadState.runCode in the Wasm sandbox", async () => {
  const id = await make();
  const actual = await turn(id, "arithmetic", hasText("fixture-ok"));
  const tool = actual.messages.find(m => m.role === "tool");
  assert(tool, JSON.stringify(actual));
  const result = JSON.parse(tool.content);
  assert.equal(result.status, "success", JSON.stringify(result));
  assert.equal(result.value ?? result.result, 42, JSON.stringify(result));
});

test("resumes a handler-backed thread after workerd restart", async () => {
  const id = await make("handler_probe");
  await turn(id, "one", hasText("handler:one"));
  await mf.dispose();
  mf = await start(dir);
  const resumed = await turn(id, "two", hasText("handler:two"));
  assert(hasText("handler:one")(resumed));
});

test("thread KV and attachment bytes survive a workerd restart", async () => {
  const id = await make();
  await turn(id, "record", hasText("fixture-ok"));
  await mf.dispose();
  mf = await start(dir);
  const resumed = await turn(id, "recall", hasText("durable attachment"));
  assert(hasText('"value":42')(resumed));
});

test("a Durable Object alarm fires a scheduled effect in an idle thread", async () => {
  const id = await make();
  await turn(id, "schedule", hasText("fixture-ok"));
  await waitFor(id, hasText("effect-fired"));
});

test("QuickJS interrupts a synchronous guest loop without losing the Worker", async () => {
  const id = await make();
  const actual = await turn(id, "loop-probe", hasText("fixture-ok"));
  const tool = actual.messages.find(m => m.role === "tool");
  assert(tool, JSON.stringify(actual));
  assert.equal(JSON.parse(tool.content).status, "terminated");
  assert.equal((await post("/threads/status", id)).status, 200);
});

test("spawns an internal child while rejecting it as an external entry point", async () => {
  const rejected = await post("/threads/create", {
    tenant: "tenant-1", tree: "rejected", package: "ohagent-standard-fixture", agent: "child_probe",
  });
  assert.equal(rejected.status, 404);
  const id = await make();
  const actual = await turn(id, "spawn-child", body => body.children.some(c => c.threadName === "fixture-child"));
  const child = actual.children.find(c => c.threadName === "fixture-child");
  const view = await post("/threads/status", { ...id, thread: child.reference });
  assert.equal(view.status, 200);
  assert.equal((await post("/threads/terminate", id)).body.terminated, true);
  assert((await post("/threads/status", { ...id, thread: child.reference })).body.terminated);
});

test("accepted handler messages retain their IDs and are delivered once, in persisted order", async () => {
  const id = await make("handler_probe");
  const one = await post("/threads/message", { ...id, content: "ordered one" });
  const two = await post("/threads/message", { ...id, content: "ordered two" });
  assert.equal(one.status, 202);
  assert.equal(two.status, 202);
  const done = await waitFor(id, hasText("handler:ordered two"));
  const messages = done.messages.filter(m => m.role === "user");
  assert.deepEqual(messages.map(m => m.id), [one.body.messageId, two.body.messageId]);
  assert.deepEqual(done.messages.filter(m => m.role === "assistant").map(m => m.content),
    ["handler:ordered one", "handler:ordered two"]);
});

test("foreign entry agent resolves its own colliding model, prompt and private tool", async () => {
  const parent = await make();
  const actual = await turn(parent, "spawn-foreign", body => body.children.some(c => c.threadName === "foreign-child"));
  const child = actual.children.find(c => c.threadName === "foreign-child");
  const ref = { ...parent, thread: child.reference };
  const childState = await waitFor(ref, hasText("secondary-ok"));
  assert(hasText("recorded-in-secondary")(childState));
  assert.equal((await post("/threads/status", { ...ref, tenant: "another" })).status, 404);
  await mf.dispose();
  mf = await start(dir);
  const resumed = await turn(ref, "continue after restart", body =>
    body.messages.filter(m => m.content === "secondary-ok").length === 2);
  assert.equal(resumed.messages.filter(m => m.content === "recorded-in-secondary").length, 2);
});

test("qualified lookups expose foreign entry agents, not private agents, prompts or tools", async () => {
  const parent = await make();
  const result = await turn(parent, "check-scope", hasText("fixture-ok"));
  const scope = result.messages.find(m => m.role === "tool" && m.name === "scope_probe");
  assert(scope, JSON.stringify(result));
  assert.deepEqual(JSON.parse(scope.content), { hidden: 4, visible: "probe", foreignTool: "error" });
});


test("cross-package handoff uses a unique tool alias and keeps the original thread", async () => {
  const parent = await make();
  const handoff = await turn(parent, "handoff-foreign", hasText("Handed off to probe"));
  const call = handoff.messages.find(m => m.role === "tool");
  assert.match(call.name, /^packed_probe_[a-f0-9]{16}$/);
  const resumed = await turn(parent, "continue after handoff", hasText("secondary-ok"));
  assert(hasText("recorded-in-secondary")(resumed));
  const createdAgain = await post("/threads/create", {
    tenant: parent.tenant, tree: parent.tree, package: "ohagent-standard-fixture", agent: "probe",
  });
  assert.equal(createdAgain.body.thread, parent.thread);
});
