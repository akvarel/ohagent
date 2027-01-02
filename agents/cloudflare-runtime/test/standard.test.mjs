import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { after, before, test } from "node:test";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

const bundle = fileURLToPath(new URL("../.bundle/standard/", import.meta.url));
let mf, dir, num = 0;
async function start(root, pauseHandlerClaim = false, pauseHandoff = false, shortWatchdog = pauseHandoff, deferScopedKick = false, pauseQueuedHandoffResult = false, accountScopeVersion = "off", rollout = "normal") {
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
      bindings: { STANDARD_STORAGE_KEY: "ab".repeat(32),
        FIXTURE_PAUSE_HANDLER_CLAIM: pauseHandlerClaim ? "yes" : "no",
        FIXTURE_PAUSE_HANDOFF: pauseHandoff ? "yes" : "no",
        FIXTURE_SHORT_WATCHDOG: shortWatchdog ? "yes" : "no",
        FIXTURE_DEFER_SCOPED_KICK: deferScopedKick ? "yes" : "no",
        FIXTURE_PAUSE_QUEUED_HANDOFF_RESULT: pauseQueuedHandoffResult ? "yes" : "no",
        FIXTURE_ROLLOUT: rollout, FIXTURE_ACCOUNT_SCOPE_VERSION: accountScopeVersion },
    }),
    resourcePersistencePath: root,
    unsafeInspectDurableObjects: shortWatchdog,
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
async function waitFor(id, predicate, { timeout = 4000, interval = 20 } = {}) {
  const until = Date.now() + timeout;
  let latest;
  do {
    const result = await post("/threads/status", id);
    assert.equal(result.status, 200);
    latest = result.body;
    if (predicate(latest)) return latest;
    await sleep(interval);
  } while (Date.now() < until);
  assert.fail(JSON.stringify(latest));
}
const hasText = (needle) => body => body.messages.some(m => typeof m.content === "string" && m.content.includes(needle));

test("packed install validates declared tool dependencies and disclosed parent hooks in workerd", async () => {
  async function check(scenario) {
    const response = await mf.dispatchFetch("http://runtime/__fixture/validate-pack/" + scenario);
    return { status: response.status, body: await response.json() };
  }
  assert.deepEqual(await check("valid"), { status: 200, body: { accepted: true } });
  for (const [scenario, message] of [
    ["missing-tool", /not_installed/],
    ["foreign-tool", /secondary\/record/],
    ["foreign-prompt", /secondary\/probe_prompt/],
    ["foreign-private-agent", /secondary\/private_probe/],
    ["invalid-uses", /uses/],
    ["invalid-use-name", /uses/],
    ["missing-parent-hook", /foreign_before_system/],
    ["invalid-parent-hook-type", /Invalid required parent hook 'foreign_system'/],
    ["invalid-parent-hook-body", /Invalid required parent hook 'foreign_system'/],
    ["user-parent-hook", /foreign_system.*user-scoped/],
    ["manifest-mismatch", /package\.json/],
    ["local-endpoint-collision", /Conflicting packed thread routes/],
  ]) {
    const excluded = await check(scenario);
    assert.equal(excluded.status, 422, scenario);
    assert.equal(excluded.body.accepted, false);
    assert.match(excluded.body.error, message, scenario);
  }
});

test("loads a packed agent and executes model and ordered tools in workerd", async () => {
  const id = await make();
  const actual = await turn(id, "record", hasText("fixture-ok"));
  assert(hasText("recorded")(actual));
  assert.equal((await post("/threads/status", { ...id, tenant: "tenant-2" })).status, 404);
});

test("workerd snapshots persisted history once after system hooks and keeps later messages for the next request", async () => {
  const id = await make("snapshot_probe");
  const replies = body => body.messages.filter(message => message.role === "assistant" &&
    message.content?.startsWith('{"fixture":"snapshot"'));
  const first = await turn(id, "first input", body => replies(body).length === 1 && body.status.state === "idle");
  const trace = ["system", "filter", "prefilter", "provider"];
  const { steps, provider } = JSON.parse(replies(first)[0].content);
  assert.deepEqual(steps, trace);
  assert.deepEqual(provider, [
    { role: "system", content: "fixture system / rendered" },
    { role: "user", content: "first input" },
    { role: "user", content: "snapshot:prefiltered" },
  ]);
  const before = first.messages.find(message => message.content === "snapshot:before");
  const after = first.messages.find(message => message.content === "snapshot:after");
  assert.equal(before?.silent, true);
  assert.equal(after?.silent, true);
  assert.equal(before.metadata.nested.marker, "original", "a filter edits its view, not stored metadata");

  await mf.dispose();
  mf = await start(dir);
  const second = await turn(id, "second input", body => replies(body).length === 2 && body.status.state === "idle");
  const resumed = JSON.parse(replies(second)[1].content);
  assert.deepEqual(resumed.steps, [...trace, ...trace]);
  assert.deepEqual(resumed.provider.map(message => message.content), [
    "fixture system / rendered", "first input", "snapshot:prefiltered", "snapshot:after", "second input",
  ]);
  assert.equal(second.messages.find(message => message.id === before.id)?.metadata.nested.marker, "original");
  assert.equal(second.messages.find(message => message.id === after.id)?.content, "snapshot:after");
});

test("workerd projects each prompt side with only its own tool history across restart", async () => {
  const id = await make("perspectives_probe");
  const user = content => ({ role: "user", content });
  const assistant = content => ({ role: "assistant", content });
  const system = side => ({ role: "system", content: "fixture side " + side });
  function ownCall(side, round, includeTool = true) {
    return { ...assistant(`${side} fixture progress ${round}`),
      reasoning: `${side} fixture reasoning ${round}`,
      reasoningDetails: [{ type: "encrypted", data: `${side} fixture reasoning detail ${round}` }],
      ...(includeTool ? { toolCalls: [{ id: `${side}-fixture-call-${round}`, name: `perspective_${side}_tool`, arguments: { round } }] } : {}) };
  }
  const ownResult = (side, round) => ({
    role: "tool", toolCallId: `${side}-fixture-call-${round}`, toolName: `perspective_${side}_tool`,
    content: `${side} fixture result ${round}`,
  });
  const requests = async () => {
    const { status, body } = await endpoint(id, "/test/perspectives", { token: "fixture-owner" });
    assert.equal(status, 200);
    return body;
  };
  const settled = round => body => body.status.state === "idle" && hasText("b fixture answer " + round)(body);

  const first = await turn(id, "fixture start", settled(1));
  assert.equal(first.status.reason, "max_session_turns");
  const aFirst = [system("a"), user("fixture start")];
  const bFirst = [system("b"), assistant("fixture start"), user("a fixture progress 1"), user("a fixture answer 1")];
  const initial = [
    aFirst, [...aFirst, ownCall("a", 1), ownResult("a", 1)],
    bFirst, [...bFirst, ownCall("b", 1), ownResult("b", 1)],
  ];
  assert.deepEqual(await requests(), initial);

  await mf.dispose();
  mf = await start(dir);
  const reopened = await post("/threads/status", id);
  assert.equal(reopened.status, 200);
  assert.deepEqual(reopened.body.messages, first.messages);
  const resumed = await turn(id, "fixture next", settled(2));
  assert.equal(resumed.status.reason, "max_session_turns");
  const aNext = [...aFirst, ownCall("a", 1, false), assistant("a fixture answer 1"),
    user("b fixture progress 1"), user("b fixture answer 1"), user("fixture next")];
  const bNext = [...initial[3], assistant("b fixture answer 1"), assistant("fixture next"),
    user("a fixture progress 2"), user("a fixture answer 2")];
  assert.deepEqual(await requests(), [
    ...initial,
    aNext, [...aNext, ownCall("a", 2), ownResult("a", 2)],
    bNext, [...bNext, ownCall("b", 2), ownResult("b", 2)],
  ]);
});

test("workerd assembles a filtered, side-scoped history for nested prompts", async () => {
  const id = await make("perspectives_probe");
  const settled = round => body => body.status.state === "idle" && hasText("b fixture answer " + round)(body);
  await turn(id, "fixture start", settled(1));
  await mf.dispose();
  mf = await start(dir);

  async function nested(input, round, requestCount) {
    await turn(id, input, settled(round));
    const { status, body } = await endpoint(id, "/test/subprompt", { token: "fixture-owner" });
    assert.equal(status, 200);
    assert.equal(body.length, requestCount);
    return body.at(-1);
  }
  const withTools = await nested("fixture nested with tools", 3, 1);
  assert.deepEqual(withTools[0], { role: "system", content: "nested history fixture / rendered" });
  assert.deepEqual(withTools.at(-1), { role: "user", content: "nested task" });
  assert(withTools.some(m => m.role === "assistant" && m.content === "nested prefiltered answer"));
  assert(withTools.some(m => m.role === "user" && m.content === "b fixture progress 1"));
  const callIndex = withTools.findIndex(m => m.toolCalls?.some(call => call.id === "a-fixture-call-1"));
  assert(callIndex > 0);
  assert.deepEqual(withTools[callIndex + 1], {
    role: "tool", toolCallId: "a-fixture-call-1", toolName: "perspective_a_tool", content: "a fixture result 1",
  });
  assert.deepEqual(withTools.filter(m => m.role === "tool").map(m => m.toolCallId), ["a-fixture-call-1"]);
  assert.deepEqual(withTools.flatMap(m => m.toolCalls ?? []).map(call => call.id), ["a-fixture-call-1"]);
  assert(withTools.every(m => !m.reasoning && !m.reasoningDetails &&
    !["fixture start", "nested late input", "b fixture result 1"].includes(m.content)));

  const withoutTools = await nested("fixture nested without tools", 4, 2);
  assert(withoutTools.some(m => m.role === "user" && m.content === "nested late input"));
  assert(withoutTools.some(m => m.role === "assistant" && m.content === "nested prefiltered answer"));
  assert(withoutTools.every(m => m.role !== "tool" && !m.toolCalls));
  const reopened = (await post("/threads/status", id)).body;
  assert(reopened.messages.some(m => m.content === "fixture start"));
  assert(reopened.messages.some(m => m.content === "a fixture answer 1"));
  assert(!reopened.messages.some(m => m.content === "nested prefiltered answer"));
});

test("focused history keeps the current tool exchange, not older turns", async () => {
  const id = await make("focused_history_probe");
  for (const [round, input] of [[1, "fixture start"], [2, "fixture next"]]) {
    const actual = await turn(id, input, body => body.status.state === "idle" &&
      body.messages.some(m => m.content === input));
    const reply = actual.messages.find(m => m.content === "a fixture answer " + round);
    assert(reply, JSON.stringify(actual.messages.map(m => [m.role, m.content])));
    assert.deepEqual(actual.messages.filter(m => m.role === "tool").map(m => m.tool_call_id),
      Array.from({ length: round }, (_, i) => "a-fixture-call-" + (i + 1)));
  }
  const { status, body } = await endpoint(id, "/test/perspectives", { token: "fixture-owner" });
  assert.equal(status, 200);
  assert.deepEqual(body.map(request => request.map(({ role, content }) => [role, content])), [
    [["system", "fixture side a"], ["user", "fixture start"]],
    [["system", "fixture side a"], ["user", "fixture start"], ["assistant", "a fixture progress 1"], ["tool", "a fixture result 1"]],
    [["system", "fixture side a"], ["user", "fixture next"]],
    [["system", "fixture side a"], ["user", "fixture next"], ["assistant", "a fixture progress 2"], ["tool", "a fixture result 2"]],
  ]);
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

test("QuickJS rejects malformed runCode options before evaluating guest source", async () => {
  const id = await make("handler_probe");
  const run = name => endpoint(id, "/test/code/option-" + name, { token: "fixture-owner" });
  for (const [scenario, message] of [
    ["unknown", /typo/], ["deadline", /timeoutMs/], ["unknown-nested", /execute.*values/],
    ["non-enumerable", /other/], ["symbol", /symbol/i],
    ["null", /options.*object/], ["array", /options.*object/],
    ["execute-null", /execute.*object/], ["execute-args", /execute.*args.*array/], ["execute-fn", /execute.*fn/],
    ["filename", /filename/], ["memory-type", /memoryLimitBytes/],
    ["language", /language/], ["report", /report/], ["module-source", /modules/], ["import-namespace", /imports/],
  ]) {
    const { status, body } = await run(scenario);
    assert.equal(status, 200, scenario);
    assert.equal(body.outcome.status, "error", JSON.stringify({ scenario, body }));
    assert.equal(body.outcome.error.name, "TypeError", scenario);
    assert.match(body.outcome.error.message, message, scenario);
    assert.equal(body.started, 0, scenario);
    assert.equal(body.running, false, scenario);
    assert(!Object.hasOwn(body.outcome, "result"), scenario);
    assert.deepEqual(body.outcome.reports, []);
    assert.deepEqual(body.outcome.logs, []);
  }
  const valid = await run("valid");
  assert.equal(valid.status, 200);
  assert.equal(valid.body.outcome.status, "success");
  assert.equal(valid.body.outcome.result, 42);
  assert.equal(valid.body.started, 1);
  assert.equal(valid.body.running, false);
});

test("QuickJS resolves named, callable and thenable exports in workerd", async () => {
  const id = await make("handler_probe");
  const run = name => endpoint(id, "/test/code/" + name, { token: "fixture-owner" });
  for (const scenario of ["value", "callable", "named", "promise", "async", "thenable", "named-undefined", "null"]) {
    const { status, body } = await run(scenario);
    assert.equal(status, 200, scenario);
    assert.equal(body.status, "success", JSON.stringify({ scenario, body }));
    assert.equal(body.hasResult, true, scenario);
    assert.equal(body.result, scenario === "named-undefined" ? undefined : scenario === "null" ? null : 42, scenario);
    assert.equal(body.error, undefined, scenario);
    assert.deepEqual(body.reports, []);
    assert.deepEqual(body.logs, []);
  }
});

test("QuickJS separates missing exports from execution errors in workerd", async () => {
  const id = await make("handler_probe");
  for (const [scenario, expected, message] of [
    ["missing", "link_error", /does not export 'missing'/],
    ["not-callable", "error", /not a function/],
    ["sync-error", "error", /sync export fixture/],
    ["async-error", "error", /async export fixture/],
    ["rejected-thenable", "error", /then getter fixture/],
  ]) {
    const { status, body } = await endpoint(id, "/test/code/" + scenario, { token: "fixture-owner" });
    assert.equal(status, 200, scenario);
    assert.equal(body.status, expected, JSON.stringify({ scenario, body }));
    assert.equal(body.hasResult, false, scenario);
    assert.match(body.error.message, message, scenario);
  }
});

test("QuickJS clones arguments, host bridge values and export results in workerd", async () => {
  const id = await make("handler_probe");
  const { status, body } = await endpoint(id, "/test/code/clone", { token: "fixture-owner" });
  assert.equal(status, 200);
  assert.deepEqual(body, { status: "success", argumentWasCloned: true, unbound: true,
    argsUntouched: true, returnUntouched: true, items: ["guest"], set: ["host", "guest"], map: 42,
    date: "2026-01-02T00:00:00.000Z", bytes: [9, 6], bigint: "9007199254740993", returnItems: [20] });
  const rejected = await endpoint(id, "/test/code/bridge-error", { token: "fixture-owner" });
  assert.equal(rejected.status, 200);
  assert.equal(rejected.body.status, "success");
  assert.deepEqual(rejected.body.result, { message: "bridge lookup failed", hostStack: false });
  const late = await endpoint(id, "/test/code/late-bridge", { token: "fixture-owner" });
  assert.equal(late.status, 200);
  assert.equal(late.body.status, "success");
  assert.equal(late.body.result, 42);
});

test("QuickJS bridges Promise values in arguments, globals, nested imports and host results", async () => {
  const id = await make("handler_probe");
  const { status, body } = await endpoint(id, "/test/code/promise-values", { token: "fixture-owner" });
  assert.equal(status, 200);
  assert.equal(body.status, "success", JSON.stringify(body));
  assert.equal(body.parked, true);
  assert.equal(body.running, false);
  assert.deepEqual(body.original, { amount: 40 });
  assert.deepEqual(body.result, { allPromises: true, values: [40, 1, 2, 3, 4],
    failure: { message: "direct host rejection", hostStack: false }, ambient: "undefined" });
});

test("QuickJS fences pending Promise value resolution on cancellation and heap failure", async () => {
  const id = await make("handler_probe");
  for (const [mode, expected] of [["high", "success"], ["top-level", "success"], ["low", "memory"], ["reject", "success"], ["cancel", "terminated"]]) {
    const { status, body } = await endpoint(id, "/test/code/promise-value-" + mode, { token: "fixture-owner" });
    assert.equal(status, 200);
    assert.equal(body.status, expected, JSON.stringify({ mode, body }));
    assert.equal(body.parked, true, mode);
    assert.equal(body.running, false, mode);
    assert.equal(body.resumed, ["high", "top-level"].includes(mode) ? 1 : 0, mode);
    assert.equal(body.caught, mode === "reject" ? 1 : 0, mode);
    if (["high", "top-level"].includes(mode)) assert.equal(body.result, 512 * 1024);
    if (mode === "reject") assert.equal(body.result, "ordinary direct rejection");
    if (mode === "cancel") assert.match(body.error.message, /direct promise canceled/);
    if (mode === "low") assert.match(body.error.message, /262144/);
    if (expected !== "success") assert(!Object.hasOwn(body, "result"), mode);
  }
  const late = await endpoint(id, "/test/code/promise-value-late", { token: "fixture-owner" });
  assert.equal(late.status, 200);
  assert.equal(late.body.status, "success");
  assert.deepEqual(late.body.result, [true, true]);
  assert.equal(late.body.running, false);
  assert.equal((await endpoint(id, "/test/code/value", { token: "fixture-owner" })).body.result, 42);
});

test("QuickJS preserves repeated references and cycles within cloned value graphs", async () => {
  const id=await make("handler_probe");
  const {status,body}=await endpoint(id,"/test/code/graph-clone",{token:"fixture-owner"});
  assert.equal(status,200);
  const describe=label=>({label,root:true,aliases:true,array:true,map:true,set:true,plain:true,atoms:true});
  const originals=["args","global","import","sync","async"].map(describe), guest=describe("guest");
  assert.deepEqual(body,{status:"success",observed:originals,
    result:[guest,describe("guest changed return"),describe("async")],calls:[guest,guest],
    reports:[guest],handleReports:[guest],logs:[[guest]],originals});
});

test("QuickJS preserves argument graph identity across slots for export, bridges and console", async () => {
  const id=await make("handler_probe");
  const {status,body}=await endpoint(id,"/test/code/argument-graph",{token:"fixture-owner"});
  assert.equal(status,200);
  const describe=label=>({alias:true,distinct:true,cycle:true,label});
  assert.deepEqual(body,{status:"success",
    result:{inputs:describe("host"),s:"host mutated",t:"host mutated",guestLabel:"guest",zero:0,explicit:[2,true,true]},
    observations:[{...describe("guest"),fresh:true},{...describe("guest"),fresh:true}],
    logs:describe("guest"),emptyLog:0,original:"host"});
});

test("QuickJS rejects malformed call envelopes without invoking host or logging partial arguments", async () => {
  const id=await make("handler_probe");
  const {status,body}=await endpoint(id,"/test/code/argument-wire-reject",{token:"fixture-owner"});
  assert.equal(status,200);
  assert.deepEqual(body,{status:"success",calls:1,result:Array(10).fill(true),logs:[[1,2]]});
  assert.equal((await endpoint(id,"/test/code/value",{token:"fixture-owner"})).body.result,42);
});

test("QuickJS preserves noncyclic alias identity without sharing host objects", async () => {
  const id=await make("handler_probe");
  const {status,body}=await endpoint(id,"/test/code/graph-alias",{token:"fixture-owner"});
  assert.equal(status,200);
  assert.deepEqual(body,{status:"success",guestSame:true,hostSame:true,distinct:true,labels:["guest","guest","host"]});
});

test("QuickJS rejects forged graph references and definitions before host invocation", async () => {
  const id=await make("handler_probe");
  for(const mode of ["unknown-ref","forward","duplicate","gapped","missing-id","negative-ref","fractional-ref","large-id","primitive-ref","capability","map-shape","map-duplicate","set-duplicate","record-shape"]){
    const {status,body}=await endpoint(id,"/test/code/graph-wire-reject-"+mode,{token:"fixture-owner"});
    assert.equal(status,200,mode);
    assert.equal(body.calls,0,mode);
    assert.equal(body.status,"error",mode);
    assert.equal(body.error.name,"SerializationError",mode);
  }
  assert.equal((await endpoint(id,"/test/code/value",{token:"fixture-owner"})).body.result,42);
});

test("QuickJS preserves sparse array holes, length and enumerable data properties", async () => {
  const id = await make("handler_probe");
  const {status,body}=await endpoint(id,"/test/code/sparse-array-clone",{token:"fixture-owner"});
  assert.equal(status,200);
  const describe=(label,proto=label,map=null)=>({array:true,plain:true,length:12,
    keys:["1","3","4","9","01","4294967295","__proto__",...(map===null?[]:["map"])],
    hole:true,label,undef:true,nil:true,signedZero:true,nonIndex:"non-index",limitKey:"non-index-limit",
    protoData:proto,hidden:false,map});
  const guest=describe("guest","guest","own map property");
  const labels=["args","global","import","sync","async"];
  assert.deepEqual(body,{status:"success",observed:labels.map(x=>describe(x)),
    result:[guest,describe("guest changed return","sync"),describe("async")],
    calls:[guest,guest],reports:[guest],handleReports:[guest],logs:[[guest]],
    originals:labels.map(label=>({label,inherited:"inherited",hidden:"not enumerable",length:12})),
    sparse:{array:true,length:1000000,keys:["999999"],end:7}});
});

test("QuickJS clones a million-slot sparse array within a small guest heap", async () => {
  const id=await make("handler_probe");
  const {status,body}=await endpoint(id,"/test/code/sparse-array-compact",{token:"fixture-owner"});
  assert.equal(status,200);
  const describe=end=>({length:1000000,keys:["1","3","999998"],undef:true,nil:true,end,holes:true});
  assert.deepEqual(body,{status:"success",observed:describe(7),result:describe(8),original:describe(7)});
});

test("QuickJS rejects malformed array wire before invoking a host callback", async () => {
  const id=await make("handler_probe");
  for (const mode of ["bad-length","missing-length","bad-entries","negative-length","fractional-length","duplicate","length-property","outside","bad-entry","bad-value"]) {
    const {status,body}=await endpoint(id,"/test/code/array-wire-reject-"+mode,{token:"fixture-owner"});
    assert.equal(status,200,mode);
    assert.equal(body.calls,0,mode);
    assert.equal(body.status,"error",mode);
    assert.equal(body.error.name,"SerializationError",mode);
  }
  assert.equal((await endpoint(id,"/test/code/value",{token:"fixture-owner"})).body.result,42);
});

test("QuickJS preserves record keys, signed zero and invalid dates across the bridge", async () => {
  const id = await make("handler_probe");
  const { status, body } = await endpoint(id, "/test/code/record-clone", { token: "fixture-owner" });
  assert.equal(status, 200);
  const describe = label => ({ label, special: label, constructor: "data", toString: 7, plain: true,
    numbers: ["-0", "NaN", "Infinity", "-Infinity", "0"], dates: ["NaN", "0"] });
  const originals = ["args", "global", "import", "sync", "async"].map(describe);
  const guest = describe("guest");
  assert.deepEqual(body, { status: "success", observed: originals,
    result: [guest, describe("sync"), describe("async")], calls: [guest, guest],
    reports: [guest], handleReports: [guest], logs: [[guest]], originals });
});

test("QuickJS clones ArrayBuffer across arguments, globals, imports, bridges and results", async () => {
  const id = await make("handler_probe");
  const { status, body } = await endpoint(id, "/test/code/binary-clone", { token: "fixture-owner" });
  assert.equal(status, 200);
  assert.deepEqual(body, { status: "success",
    result: { input: [9, 255, 7], supplied: [8, 32], imported: [7, 42], got: [6, 52], other: [5, 62], empty: [] },
    calls: [[[9, 255, 7], []], [[8, 32], [7, 42]]],
    reports: [[6, 52]], handleReports: [[6, 52]], logs: [[[5, 62]]],
    originals: [[0, 255, 7], [31, 32], [41, 42], [51, 52], [61, 62]] });
});

test("QuickJS preserves shared binary backing and view layout without sharing host memory", async () => {
  const id=await make("handler_probe");
  const {status,body}=await endpoint(id,"/test/code/binary-view-graph",{token:"fixture-owner"});
  assert.equal(status,200);
  const bytes=(first,changed=4)=>[first,2,3,changed,5,6,7,8];
  const describe=(first,changed=4)=>({alias:true,shared:true,separate:true,
    layout:[1,5,2,2,3,3,8,0],bytes:bytes(first,changed),values:[changed,changed]});
  const guest=describe(21,42);
  assert.deepEqual(body,{status:"success",observed:[11,12,13,14,15].map(n=>describe(n)),
    result:[guest,describe(14,46),describe(15)],calls:[guest,guest],reports:[guest],handleReports:[guest],logs:[[guest]],
    originals:[11,12,13,14,15].map(n=>bytes(n))});
});

test("QuickJS does not expose adjacent backing bytes of a non-standard Node Buffer slice", async () => {
  const id=await make("handler_probe");
  const {status,body}=await endpoint(id,"/test/code/buffer-slice-clone",{token:"fixture-owner"});
  assert.equal(status,200);
  assert.deepEqual(body,{status:"success",result:{alias:true,offset:0,bytes:[42,3],elements:[42,3]},original:[99,2,3,88],sourceLength:4});
});

test("QuickJS rejects malformed binary view ranges and backing references before a host call", async () => {
  const id=await make("handler_probe");
  const {status,body}=await endpoint(id,"/test/code/binary-view-wire",{token:"fixture-owner"});
  assert.equal(status,200);
  assert.deepEqual(body,{status:"success",calls:1,result:Array(15).fill(true)});
  assert.equal((await endpoint(id,"/test/code/value",{token:"fixture-owner"})).body.result,42);
});

test("QuickJS decodes only supported binary types, independently of constructor properties", async () => {
  const id = await make("handler_probe");
  const run = name => endpoint(id, "/test/code/" + name, { token: "fixture-owner" });
  const typed = await run("typed-clone");
  assert.equal(typed.status, 200);
  assert.deepEqual(typed.body, { status: "success", calls: 1, backing: [99, 2, 255, 88],
    copied: [5, 255], big: ["-9", "123456789012345"], floats: ["-0", "NaN", "Infinity", "-Infinity"],
    clamped: [255, 0, 4] });
  for (const name of ["typed-wire-reject", "binary-wire-reject"]) {
    const rejected = await run(name);
    assert.equal(rejected.status, 200);
    assert.equal(rejected.body.calls, 0, name);
    assert.equal(rejected.body.status, "error", name);
    assert.equal(rejected.body.error.name, "SerializationError", name);
  }
  assert.equal((await run("value")).body.result, 42);
});

test("QuickJS keeps module-only bindings off the ambient global and uses fresh guest state", async () => {
  const id = await make("handler_probe");
  const { status, body } = await endpoint(id, "/test/code/isolate", { token: "fixture-owner" });
  assert.equal(status, 200);
  assert.equal(body.hostClean, true);
  for (const label of ["first", "second", "third"]) {
    const outcome = body[label];
    assert.equal(outcome.status, "success", JSON.stringify(outcome));
    assert.deepEqual(outcome.result, {
      label, imported: "fixed-" + label, outside: true, hadPrior: false, counter: 1,
      entryAmbientStable: true, dependencyAmbientStable: true,
    });
    assert.deepEqual(outcome.logs.map(row => [row.level, row.args]), [["info", ["fixture console", label]]]);
  }
});

test("QuickJS resolves modules relative to the synthetic filename in workerd", async () => {
  const id = await make("handler_probe");
  for (let i = 0; i < 2; i++) {
    const { status, body } = await endpoint(id, "/test/code/nested-modules", { token: "fixture-owner" });
    assert.equal(status, 200);
    assert.equal(body.status, "success", JSON.stringify(body));
    assert.deepEqual(body.result, { count: [1, 2], entry: "sandbox:src/main.ts", module: "sandbox:./src/math.ts" });
  }
});

test("QuickJS links standard bare module namespaces and reports unresolved imports in workerd", async () => {
  const id = await make("handler_probe");
  const run = name => endpoint(id, "/test/code/" + name, { token: "fixture-owner" });
  const bridged = await run("bare-exports");
  assert.equal(bridged.status, 200);
  assert.equal(bridged.body.status, "success", JSON.stringify(bridged.body));
  assert.deepEqual(bridged.body.result, { label: "ready", ns: "sample", size: 42, category: "demo", extensible: false });
  for (const [scenario, specifier] of [
    ["missing-static-module", "missing-package"],
    ["missing-dynamic-module", "./missing.ts"],
    ["missing-named-export", "fixture"],
    ["url-module", "https://fixture.invalid/module.js"],
    ["configured-url-module", "https://fixture.invalid/module.js"],
    ["configured-relative-import", "./missing.ts"],
  ]) {
    const { status, body } = await run(scenario);
    assert.equal(status, 200, scenario);
    assert.equal(body.status, "link_error", JSON.stringify({ scenario, body }));
    assert.equal(body.error.specifier, specifier, scenario);
    assert.equal(body.result, undefined, scenario);
  }
});

test("QuickJS reports syntax errors against the original entry or dependency in workerd", async () => {
  const id = await make("handler_probe");
  const run = name => endpoint(id, "/test/code/" + name, { token: "fixture-owner" });
  for (const [scenario, filename, line, column, specifier] of [
    ["syntax-js-entry", "src/main.js", 2, 22, undefined],
    ["syntax-ts-entry", "src/main.ts", 2, 30, undefined],
    ["syntax-js-relative", "./src/bad.js", 1, 22, "./src/bad.js"],
    ["syntax-js-dynamic", "./src/bad.js", 1, 22, "./src/bad.js"],
    ["syntax-ts-relative", "./src/bad.ts", 1, 30, "./src/bad.ts"],
    ["syntax-after-ts-erasure", "src/duplicate.ts", undefined, undefined, undefined],
  ]) {
    const { status, body } = await run(scenario);
    assert.equal(status, 200, scenario);
    assert.equal(body.status, "link_error", JSON.stringify({ scenario, body }));
    assert.equal(body.error.name, "SyntaxError", scenario);
    assert.equal(body.error.filename, filename, scenario);
    assert.equal(body.error.line, line, scenario);
    assert.equal(body.error.column, column, scenario);
    assert.equal(body.error.specifier, specifier, scenario);
    assert(!Object.hasOwn(body, "result"), scenario);
    assert.equal(body.error.stack, undefined, scenario);
  }
  for (const where of ["entry", "export"]) {
    const { status, body } = await run("syntax-thrown-" + where);
    assert.equal(status, 200, where);
    assert.equal(body.status, "error", JSON.stringify(body));
    assert.equal(body.error.name, "SyntaxError");
    assert.equal(body.error.message, "executing " + where);
  }
  assert.equal((await run("syntax-unused-module")).body.result, 42);
});

test("QuickJS enforces guest heap budgets at entry and exported functions in workerd", async () => {
  const id = await make("handler_probe");
  const run = async scenario => {
    const { status, body } = await endpoint(id, "/test/code/memory-" + scenario, { token: "fixture-owner" });
    assert.equal(status, 200, JSON.stringify({ scenario, body }));
    assert.equal(body.running, false, scenario);
    return body;
  };
  const healthy = await run("under");
  assert.equal(healthy.status, "success", JSON.stringify(healthy));
  assert.equal(healthy.result, 512 * 1024);
  for (const [scenario, limit] of [["entry", 262144], ["sync-export", 262144], ["async-export", 262144],
    ["zero", 0], ["tiny", 1], ["small", 32768]]) {
    const body = await run(scenario);
    assert.equal(body.status, "memory", JSON.stringify({ scenario, body }));
    assert.match(body.error.message, new RegExp(`limit ${limit} bytes$`), scenario);
    assert(!Object.hasOwn(body, "result"), scenario);
    assert(!Object.hasOwn(body, "memoryUsedBytes"), scenario);
  }
  for (const scenario of ["negative", "fractional", "nonfinite"]) {
    const invalid = await run(scenario);
    assert.equal(invalid.status, "error", JSON.stringify({ scenario, invalid }));
    assert.equal(invalid.error.name, "RangeError", scenario);
  }
  assert.equal((await run("under")).result, 512 * 1024);
});

test("QuickJS enforces guest heap budgets while importing input values in workerd", async () => {
  const id = await make("handler_probe");
  const run = async (path, budget) => {
    const { status, body } = await endpoint(id, "/test/code/memory-input-" + path + "-" + budget,
      { token: "fixture-owner" });
    assert.equal(status, 200, JSON.stringify({ path, budget, body }));
    assert.equal(body.running, false, path);
    return body;
  };
  for (const [path, expected] of [["global", 512 * 1024], ["import", 512 * 1024], ["args", 512 * 1024 + 7]]) {
    const healthy = await run(path, "high");
    assert.equal(healthy.status, "success", JSON.stringify({ path, healthy }));
    assert.equal(healthy.result, expected, path);
    assert.equal(healthy.started, 1, path);
    const limited = await run(path, "low");
    assert.equal(limited.status, "memory", JSON.stringify({ path, limited }));
    assert.equal(limited.error.name, "InternalError", path);
    assert.match(limited.error.message, /limit 262144 bytes$/, path);
    assert.equal(limited.started, 0, path);
    assert(!Object.hasOwn(limited, "result"), path);
  }
  // The compact array encoding fits as a transport string, but parsing
  // and mapping it need more guest heap.
  assert.equal((await run("decode", "high")).result, 16 * 1024 + 7);
  const decoding = await run("decode", "low");
  assert.equal(decoding.status, "memory", JSON.stringify(decoding));
  assert.match(decoding.error.message, /limit 262144 bytes$/);
  assert.equal(decoding.started, 0);
  assert(!Object.hasOwn(decoding, "result"));
  const invalid = await run("invalid", "high");
  assert.equal(invalid.status, "error", JSON.stringify(invalid));
  assert.equal(invalid.error.name, "SerializationError");
  assert.equal(invalid.started, 0);
  assert(!Object.hasOwn(invalid, "result"));
  assert.equal((await run("args", "high")).result, 512 * 1024 + 7);
});

test("QuickJS separates export serialization heap exhaustion from clone errors in workerd", async () => {
  const id = await make("handler_probe");
  const run = async (path, budget) => {
    const { status, body } = await endpoint(id, "/test/code/memory-output-" + path + "-" + budget,
      { token: "fixture-owner" });
    assert.equal(status, 200, JSON.stringify({ path, budget, body }));
    assert.equal(body.running, false, path);
    assert.equal(body.constructed, 1, path);
    return body;
  };
  for (const path of ["value", "sync", "async"]) {
    const healthy = await run(path, "high");
    assert.equal(healthy.status, "success", JSON.stringify({ path, healthy }));
    assert.equal(healthy.hasResult, true, path);
    assert.deepEqual(healthy.clone, [32 * 1024, 7, 7], path);
    const limited = await run(path, "low");
    assert.equal(limited.status, "memory", JSON.stringify({ path, limited }));
    assert.equal(limited.error.name, "InternalError", path);
    assert.match(limited.error.message, /limit 262144 bytes$/, path);
    assert.equal(limited.hasResult, false, path);
    assert.equal(limited.clone, null, path);
  }
  const invalid = await run("unsupported", "low");
  assert.equal(invalid.status, "error", JSON.stringify(invalid));
  assert.equal(invalid.error.name, "SerializationError");
  assert.equal(invalid.hasResult, false);
  assert.deepEqual((await run("async", "high")).clone, [32 * 1024, 7, 7]);
});

test("QuickJS fences reentrant bridge heap failures before outer host effects or export success", async () => {
  const id = await make("handler_probe");
  const run = async (path, budget) => {
    const { status, body } = await endpoint(id, "/test/code/reentrant-bridge-heap-" + path + "-" + budget,
      { token: "fixture-owner" });
    assert.equal(status, 200, JSON.stringify({ path, budget, body }));
    assert.equal(body.running, false, path);
    assert.equal(body.loaded, 1, path);
    return body;
  };
  for (const path of ["arg", "console", "report", "export", "throw", "exportThrow", "prefix", "decodeSync", "decodeAsync", "thenAsync", "loop"]) {
    const high = await run(path, "high");
    if (path === "exportThrow") {
      assert.equal(high.status, "error", JSON.stringify(high));
      assert.equal(high.error.name, "SerializationError");
      assert(!Object.hasOwn(high, "result"));
    } else {
      assert.equal(high.status, "success", JSON.stringify({ path, high }));
      assert.deepEqual(high.result, path === "export" ? { amount: 7 } : 42);
    }
    assert.equal(high.called, ["arg", "prefix", "loop"].includes(path) ? 1 : 0, path);
    assert.equal(high.continued, path.startsWith("export") ? 0 : 1, path);
    assert.deepEqual(high.logs.map(log => log.args),
      path === "console" ? [[42, { amount: 7 }]] : path === "prefix" ? [["before"]] : []);
    assert.deepEqual(high.reports, path === "report" ? [{ amount: 7 }] : path === "prefix" ? ["before"] : []);
    assert.deepEqual(high.sink, high.reports);
    const low = await run(path, "low");
    assert.equal(low.status, "memory", JSON.stringify({ path, low }));
    assert.equal(low.error.name, "InternalError", path);
    assert.match(low.error.message, /limit 262144 bytes$/, path);
    assert(!Object.hasOwn(low, "result"), path);
    assert.equal(low.called, 0, path);
    assert.equal(low.continued, 0, path);
    assert.deepEqual(low.logs.map(log => log.args), path === "prefix" ? [["before"]] : [], path);
    assert.deepEqual(low.reports, path === "prefix" ? ["before"] : [], path);
    assert.deepEqual(low.sink, low.reports, path);
  }
  const canceled = await run("cancel", "low");
  assert.equal(canceled.status, "terminated");
  assert.equal(canceled.error.message, "nested bridge canceled");
  assert.equal(canceled.called, 0);
  assert.equal(canceled.continued, 0);
  assert(!Object.hasOwn(canceled, "result"));
  assert.equal((await run("arg", "high")).called, 1);
});

test("QuickJS settles guest bridge argument encoding heap exhaustion in workerd", async () => {
  const id = await make("handler_probe");
  const run = async mode => {
    const { status, body } = await endpoint(id, "/test/code/bridge-arg-heap-" + mode, { token: "fixture-owner" });
    assert.equal(status, 200, JSON.stringify({ mode, body }));
    assert.equal(body.constructed, 1, mode);
    assert.equal(body.running, false, mode);
    return body;
  };
  const high = await run("high");
  assert.equal(high.status, "success");
  assert.equal(high.result, 42);
  assert.equal(high.called, 1);
  assert.equal(high.continued, 1);
  assert.deepEqual(high.received, [42, 32 * 1024, 7, 7]);
  for (const mode of ["low", "top-level", "async-export"]) {
    const low = await run(mode);
    assert.equal(low.status, "memory", JSON.stringify({ mode, low }));
    assert.equal(low.error.name, "InternalError");
    assert.match(low.error.message, /limit 262144 bytes$/);
    assert(!Object.hasOwn(low, "result"));
    assert.equal(low.called, 0);
    assert.equal(low.continued, 0);
    assert.equal(low.received, null);
  }
  const logging = await run("console-high");
  assert.equal(logging.status, "success");
  assert.equal(logging.result, 42);
  assert.deepEqual(logging.captured, [[42, [32 * 1024, 7, 7]], ["after"]]);
  assert.equal(logging.continued, 1);
  const logLimited = await run("console-low");
  assert.equal(logLimited.status, "memory", JSON.stringify(logLimited));
  assert.match(logLimited.error.message, /limit 262144 bytes$/);
  assert(!Object.hasOwn(logLimited, "result"));
  assert.deepEqual(logLimited.captured, []);
  assert.equal(logLimited.continued, 0);
  const invalid = await run("unsupported");
  assert.equal(invalid.status, "success");
  assert.equal(invalid.result, "caught");
  assert.equal(invalid.called, 0);
  assert.equal(invalid.continued, 1);
  assert.deepEqual((await run("high")).received, [42, 32 * 1024, 7, 7]);
});

test("QuickJS settles synchronous bridge-return heap exhaustion in workerd", async () => {
  const id = await make("handler_probe");
  const run = async mode => {
    const { status, body } = await endpoint(id, "/test/code/sync-bridge-heap-" + mode, { token: "fixture-owner" });
    assert.equal(status, 200, JSON.stringify({ mode, body }));
    assert.equal(body.loaded, 1, mode);
    assert.equal(body.running, false, mode);
    return body;
  };
  const high = await run("high");
  assert.equal(high.status, "success");
  assert.equal(high.result, 512 * 1024);
  assert.equal(high.continued, 1);
  for (const mode of ["low", "top-level", "async-export"]) {
    const low = await run(mode);
    assert.equal(low.status, "memory", JSON.stringify({ mode, low }));
    assert.match(low.error.message, /limit 262144 bytes$/);
    assert(!Object.hasOwn(low, "result"));
    assert.equal(low.continued, 0);
  }
  const ordinary = await run("throw");
  assert.equal(ordinary.status, "success");
  assert.equal(ordinary.result, "ordinary host error");
  assert.equal(ordinary.continued, 1);
  const unsupported = await run("unsupported");
  assert.equal(unsupported.status, "success");
  assert.equal(typeof unsupported.result, "string");
  assert.equal(unsupported.continued, 1);
  assert.equal((await run("high")).result, 512 * 1024);
});

test("QuickJS settles async bridge heap exhaustion before resuming the guest in workerd", async () => {
  const id = await make("handler_probe");
  const run = async mode => {
    const { status, body } = await endpoint(id, "/test/code/bridge-heap-" + mode, { token: "fixture-owner" });
    assert.equal(status, 200, JSON.stringify({ mode, body }));
    assert.equal(body.parked, true, mode);
    assert.equal(body.running, false, mode);
    return body;
  };
  const high = await run("high");
  assert.equal(high.status, "success");
  assert.equal(high.result, 512 * 1024);
  assert.equal(high.resumed, 1);
  const low = await run("low");
  assert.equal(low.status, "memory", JSON.stringify(low));
  assert.match(low.error.message, /limit 262144 bytes$/);
  assert.equal(low.resumed, 0);
  assert.equal(low.caught, 0);
  assert(!Object.hasOwn(low, "result"));
  const top = await run("top-level");
  assert.equal(top.status, "memory", JSON.stringify(top));
  assert.equal(top.resumed, 0);
  assert(!Object.hasOwn(top, "result"));
  const rejected = await run("reject");
  assert.equal(rejected.status, "success", JSON.stringify(rejected));
  assert.equal(rejected.result, "ordinary host rejection");
  assert.equal(rejected.caught, 1);
  const canceled = await run("cancel");
  assert.equal(canceled.status, "terminated");
  assert.equal(canceled.error.message, "bridge canceled");
  assert.equal(canceled.resumed, 0);
  assert.equal(canceled.caught, 0);
  assert.equal((await run("high")).result, 512 * 1024);
});

test("QuickJS cancels a yielded guest and ignores late host completion in workerd", async () => {
  const id = await make("handler_probe");
  const run = name => endpoint(id, "/test/code/" + name, { token: "fixture-owner" });
  const { status, body } = await run("cancel");
  assert.equal(status, 200);
  assert.equal(body.parked, true, JSON.stringify(body));
  assert.deepEqual(body.before, { running: true, reports: [
    { phase: "start", ambientReport: "undefined" }, { phase: "waiting" },
  ] });
  assert.equal(body.outcome.status, "terminated");
  assert.equal(body.outcome.error.message, "fixture canceled at await");
  assert(body.elapsedMs >= 0 && body.elapsedMs <= 50, JSON.stringify(body));
  assert.equal(body.resumed, false);
  assert.deepEqual(body.after, { running: false, reports: body.before.reports });
  assert.deepEqual(body.outcome.reports, body.before.reports);
  assert.deepEqual(body.sink, body.before.reports);
  const immediate = await run("cancel-immediately");
  assert.equal(immediate.status, 200);
  assert.equal(immediate.body.status, "terminated");
  assert.equal(immediate.body.error.message, "terminated by caller");
  const healthy = await run("value");
  assert.equal(healthy.status, 200);
  assert.equal(healthy.body.result, 42);
});

test("QuickJS allows a bridged timer without a hidden wall-clock deadline in workerd", async () => {
  const id = await make("handler_probe");
  const { status, body } = await endpoint(id, "/test/code/bridged-timer", { token: "fixture-owner" });
  assert.equal(status, 200);
  assert.equal(body.status, "success", JSON.stringify(body));
  assert.deepEqual(body.result.timers, ["undefined", "undefined"]);
  assert(body.result.elapsed >= 2500, JSON.stringify(body));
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

test("mixed-side effect wakes reach the intended prompt after an earlier human wake", { timeout: 25000 }, async () => {
  for (const [agent, humanRole, park] of [["mixed_wake_a", "assistant", false], ["mixed_wake_b", "user", true]]) {
    await mf.dispose();
    mf = await start(dir, false, false, true);
    const id = await make(agent);
    const name = JSON.stringify([id.tenant, id.tree]);
    const read = async kind => {
      const db = await mf.unsafeGetDurableObjectStorage("standard", "StandardTree", { name });
      const rows = await db.exec("SELECT payload FROM sa_documents WHERE id=? AND kind=?", id.thread, kind);
      return rows.length ? JSON.parse(rows[0].payload) : null;
    };
    const accepted = await endpoint(id, "/test/mixed-wake", { token: "fixture-owner", method: "POST", data: { humanRole, park } });
    assert.equal(accepted.status, 200);
    let marker;
    const until = Date.now() + 3500;
    do {
      marker = (await read("kv"))?.["mixed-wake-accepted"];
      if (marker) break;
      await sleep(20);
    } while (Date.now() < until);
    assert(marker);
    let pending;
    if (park) {
      pending = await read("queue");
      assert.deepEqual(pending.map(q => q.content), ["mixed-human", "mixed-model-first", "mixed-model-second"]);
      assert.equal(pending[0].id, marker);
      assert.deepEqual(pending.map(q => q.side), ["a", "b", "b"]);
      await mf.dispose();
      mf = await start(dir, false, false, true);
    }
    const result = await waitFor(id, s => s.status.state === "idle" && hasText('"fixture":"mixed-wake"')(s),
      { timeout: 6500, interval: 80 });
    const trace = result.messages.filter(m => m.content?.startsWith('{"fixture":"mixed-wake"'));
    assert.equal(trace.length, 1, "two same-side inputs share one prompt turn");
    assert.deepEqual(JSON.parse(trace[0].content), { fixture: "mixed-wake", calls: 1,
      history: [{ role: "assistant", content: "mixed-human" }, { role: "user", content: "mixed-model-first" },
        { role: "user", content: "mixed-model-second" }] });
    const input = result.messages.filter(m => m.content?.startsWith("mixed-"));
    assert.deepEqual(input.map(m => m.content), ["mixed-human", "mixed-model-first", "mixed-model-second"]);
    assert.equal(input[0].id, marker);
    if (pending) assert.deepEqual(input.map(m => m.id), pending.map(q => q.id));
    assert.equal(input[2].silent, true);
    assert.deepEqual(await read("queue"), []);
    assert.deepEqual((await read("effect_receipts")).map(r => [r.id, r.outcome]),
      [[accepted.body.effectId, park ? "interrupted" : "completed"]]);
    await mf.dispose();
    mf = await start(dir, false, false, true);
    assert.equal((await read("kv"))["mixed-wake-calls"], 1);
    assert.deepEqual(await read("queue"), []);
  }
});

test("a scheduled effect fences same-thread turns and preserves injected and queued wakes", { timeout: 25000 }, async () => {
  for (const park of [false, true]) {
    await mf.dispose();
    mf = await start(dir, false, false, true);
    const id = await make("handler_probe");
    const name = JSON.stringify([id.tenant, id.tree]);
    const read = async kind => {
      const db = await mf.unsafeGetDurableObjectStorage("standard", "StandardTree", { name });
      const rows = await db.exec("SELECT payload FROM sa_documents WHERE id=? AND kind=?", id.thread, kind);
      return rows.length ? JSON.parse(rows[0].payload) : null;
    };
    const accepted = await endpoint(id, "/test/serialized-effect", { token: "fixture-owner", method: "POST", data: { park } });
    assert.equal(accepted.status, 200);
    let marker;
    const until = Date.now() + 3500;
    do {
      marker = (await read("kv"))?.["effect-serialization"];
      if (marker) break;
      await sleep(20);
    } while (Date.now() < until);
    assert(marker?.id);
    assert.equal(marker.execution, false, "effect code must not acquire a parallel execution");
    const external = await post("/threads/message", { ...id, content: "effect-external" });
    assert.equal(external.status, 202);
    await sleep(180);
    const paused = (await post("/threads/status", id)).body;
    assert.equal(paused.status.state, "idle");
    assert.deepEqual(paused.messages.map(m => m.content), ["effect-injected"]);
    assert.equal(paused.messages[0].id, marker.id);
    assert.equal(paused.messages[0].silent, true);
    assert.equal(paused.messages[0].metadata.effectHook, 1);
    const pending = await read("queue");
    assert.deepEqual(pending.map(q => q.content), ["effect-injected", "effect-queued", "effect-external"]);
    assert.deepEqual(pending.map(q => q.id), [marker.id, pending[1].id, external.body.messageId]);
    if (park) {
      await mf.dispose();
      mf = await start(dir, false, false, true);
    } else {
      assert.equal((await endpoint(id, "/test/serialized-effect-release", { token: "fixture-owner", method: "POST" })).status, 200);
    }
    const done = await waitFor(id, s => s.status.state === "idle" && hasText("handler:effect-external")(s),
      { timeout: 6500, interval: 80 });
    assert.deepEqual(done.messages.filter(m => m.role === "user").map(m => m.id), pending.map(q => q.id));
    assert.deepEqual(done.messages.filter(m => m.role === "assistant").map(m => m.content),
      ["handler:effect-injected", "handler:effect-queued", "handler:effect-external"]);
    assert.deepEqual((await read("effect_receipts")).map(r => [r.id, r.outcome]),
      [[accepted.body.effectId, park ? "interrupted" : "completed"]]);
    assert.deepEqual(await read("queue"), []);
    const kv = await read("kv");
    assert.equal(Boolean(kv["effect-finished"]), !park);
    assert.equal(kv["effect-before-hook"], 1);
    assert.equal(kv["effect-after-hook"], 1);
  }
});

test("explicit termination aborts effect-owned work and fences late runtime operations", { timeout: 25000 }, async () => {
  for (const mode of ["native", "sandbox", "decision"]) {
    await mf.dispose();
    mf = await start(dir, false, false, true);
    const id = await make("handler_probe");
    const name = JSON.stringify([id.tenant, id.tree]);
    const read = async kind => {
      const db = await mf.unsafeGetDurableObjectStorage("standard", "StandardTree", { name });
      const rows = await db.exec("SELECT payload FROM sa_documents WHERE id=? AND kind=?", id.thread, kind);
      return rows.length ? JSON.parse(rows[0].payload) : null;
    };
    const auth = { token: "fixture-owner" };
    const observe = async () => (await endpoint(id, "/test/termination-effect", auth)).body;
    const poll = async (fn, condition, timeout = 2500) => {
      const deadline = Date.now() + timeout;
      let value;
      do {
        value = await fn();
        if (condition(value)) return value;
        await sleep(20);
      } while (Date.now() < deadline);
      assert.fail(JSON.stringify({ mode, value }));
    };
    const scheduled = await endpoint(id, "/test/termination-effect", { ...auth, method: "POST", data: { mode } });
    assert.equal(scheduled.status, 200);
    const { effectId, successor } = scheduled.body;
    const probe = await poll(observe, value => value?.phase === "waiting");
    assert.equal(probe.execution, false);
    assert.equal((await read("effect_claim")).id, effectId);
    const pending = await post("/threads/message", { ...id, content: "accepted before termination" });
    assert.equal(pending.status, 202);
    const originalQueue = await read("queue");
    assert.deepEqual(originalQueue.map(q=>q.id), [pending.body.messageId]);
    assert.equal((await post("/threads/terminate", id)).status, 200);
    const stopped = (await post("/threads/status", id)).body;
    assert(stopped.terminated);
    assert.equal(stopped.status.reason, "terminated");
    assert.equal((await post("/threads/message", { ...id, content: "rejected after termination" })).status, 409);
    // Settlement must happen before the non-cooperative native handler is
    // released, or the tree-wide single pump remains stalled.
    const receipts = await poll(() => read("effect_receipts"), r => r?.some(e => e.id === effectId), 1500);
    assert.deepEqual(receipts.map(r => [r.id, r.outcome]), [[effectId, "interrupted"]]);
    assert.equal(await read("effect_claim"), null);
    assert.deepEqual((await read("effects")).map(e=>e.id), [successor]);
    assert.deepEqual(await read("queue"), originalQueue);
    assert.equal((await endpoint(id, "/test/termination-effect-release", { ...auth, method: "POST" })).status, 200);
    const late = await poll(observe, value => value?.phase === "settled");
    assert.equal(late.outsideScopeBlocked, true, "retained state in a different caller context must not regain authority");
    assert.deepEqual(late.late, Object.fromEntries(
      ["kv","file","message","queue","queueTool","invokeTool","schedule","event","parent","status","terminate","code"].map(k=>[k,true])));
    if (mode === "sandbox") {
      assert.equal(late.outcome, "terminated");
      const returned = await poll(observe, value => value?.bridgeReturned);
      assert.equal(returned.guestContinued, undefined);
    } else if (mode === "decision") {
      assert.equal(late.decisionAborted, true);
      assert.equal(late.outcome, "rejected");
    }
    assert.equal((await read("kv"))?.["termination-late"], undefined);
    assert.equal((await read("kv"))?.["termination-outside-scope"], undefined);
    assert.equal((await read("kv"))?.["fixture"], undefined);
    assert.equal((await read("kv"))?.["effect-observation:after-termination"], undefined);
    const db = await mf.unsafeGetDurableObjectStorage("standard", "StandardTree", { name });
    assert.deepEqual(await db.exec("SELECT path FROM sa_files WHERE id=?", id.thread), []);
    const afterTermination = await endpoint(id, "/test/termination-effect", { ...auth, method: "POST", data: { mode } });
    assert.equal(afterTermination.status, 500, "terminated thread rejects a new effect from a packed endpoint");
    assert.deepEqual((await post("/threads/status", id)).body, stopped);
    assert.deepEqual(await read("queue"), originalQueue);
    assert.deepEqual((await read("effects")).map(e=>e.id), [successor]);
    await mf.dispose(); mf = await start(dir, false, false, true);
    assert.deepEqual((await post("/threads/status", id)).body, stopped);
    assert.deepEqual(await read("effect_receipts"), receipts);
    assert.deepEqual(await read("queue"), originalQueue);
    assert.deepEqual((await read("effects")).map(e=>e.id), [successor]);
  }
});

test("scheduled effect claim transaction rollback retains pending IDs and arguments", { timeout: 20000 }, async () => {
  await mf.dispose();
  mf = await start(dir, false, false, true);
  const id = await make("handler_probe");
  const name = JSON.stringify([id.tenant, id.tree]);
  const tree = (await mf.getDurableObjectNamespace("STANDARD_TREES", "standard")).getByName(name);
  const db = await mf.unsafeGetDurableObjectStorage("standard", "StandardTree", { name });
  const read = async kind => {
    const rows = await db.exec("SELECT payload FROM sa_documents WHERE id=? AND kind=?", id.thread, kind);
    return rows.length ? JSON.parse(rows[0].payload) : null;
  };
  const request = await endpoint(id, "/test/receipt-effect-rollback", { token: "fixture-owner", method: "POST" });
  assert.equal(request.status, 200);
  const { first, next, pending } = request.body;
  const due = Math.ceil(pending[0].scheduledAt / 1000);
  // Wait for the initial idle pump to install the due alarm.
  let alarm;
  do {
    alarm = await tree.fixtureAlarmTime();
    if (alarm === due) break;
    await sleep(12);
  } while (Date.now() < due - 5);
  assert.equal(alarm, due);
  do {
    await sleep(25);
    alarm = await tree.fixtureAlarmTime();
  } while (!(alarm > due) && Date.now() < due + 1300);
  assert(alarm > due, "the attempted alarm armed its recovery watchdog");
  // The fault occurs after both writes but inside the transaction. Neither
  // a claim nor the removal of its exact pending arguments may survive.
  assert.equal(await read("effect_claim"), null);
  assert.equal(await read("effect_receipts"), null);
  assert.deepEqual(await read("effects"), pending);
  assert.equal((await read("kv"))?.["effect-observation:rollback"], undefined);
  const until = Date.now() + 5000;
  let receipts;
  do {
    receipts = await read("effect_receipts");
    if (receipts?.length === 2) break;
    await sleep(50);
  } while (Date.now() < until);
  assert.deepEqual(receipts?.map(r => [r.id, r.outcome]), [[first, "completed"], [next, "completed"]]);
  assert.deepEqual(await read("effects"), []);
  assert.equal(await read("effect_claim"), null);
  const kv = await read("kv");
  assert.deepEqual(kv["effect-observation:rollback"], { count: 1, payload: 523 });
  assert.deepEqual(kv["effect-observation:successor"], { count: 1, payload: 781 });
});

test("scheduled effect claims survive interruption without replay and retain later work", { timeout: 20000 }, async () => {
  await mf.dispose();
  mf = await start(dir, false, false, true);
  const id = await make("handler_probe");
  const name = JSON.stringify([id.tenant, id.tree]);
  const read = async kind => {
    const db = await mf.unsafeGetDurableObjectStorage("standard", "StandardTree", { name });
    const rows = await db.exec("SELECT payload FROM sa_documents WHERE id=? AND kind=?", id.thread, kind);
    return rows.length ? JSON.parse(rows[0].payload) : null;
  };
  const request = await endpoint(id, "/test/receipt-effects", { token: "fixture-owner", method: "POST" });
  assert.equal(request.status, 200);
  const { first, next, failing, cancelled, removed, pending } = request.body;
  assert.equal(removed, true);
  assert.deepEqual(pending.map(e => e.id), [first, next, failing]);
  assert.deepEqual(pending.map(e => e.args.payload), [37, 81, 94]);
  const until = Date.now() + 3500;
  let observed;
  do {
    observed = (await read("kv"))?.["effect-observation:first"];
    if (observed) break;
    await sleep(20);
  } while (Date.now() < until);
  assert.deepEqual(observed, { count: 1, payload: 37 });
  const claim = await read("effect_claim");
  assert.equal(claim?.id, first, "claim is durable before invoking the body");
  assert.equal(claim.name, "ohagent-standard-fixture/receipt_effect");
  assert(!Object.hasOwn(claim, "args"), "claim does not copy arguments");
  assert.deepEqual((await read("effects")).map(e => e.id), [next, failing]);
  assert.equal((await post("/threads/message", { ...id, content: "after interrupted effect" })).status, 202);
  await mf.dispose();
  mf = await start(dir, false, false, true);
  await waitFor(id, s => s.status.state === "idle" && hasText("handler:after interrupted effect")(s),
    { timeout: 6500, interval: 80 });
  const receipts = await read("effect_receipts");
  assert.deepEqual(receipts.map(r => [r.id, r.outcome]), [[first, "interrupted"], [next, "completed"], [failing, "failed"]]);
  assert.equal(await read("effect_claim"), null);
  const inspect = await endpoint(id, "/test/receipt-effects", { token: "fixture-owner" });
  assert.deepEqual(inspect.body, { pending: [], observations: [
    { count: 1, payload: 37 }, { count: 1, payload: 81 }, { count: 1, payload: 94 }, null,
  ] });
  assert(!receipts.some(r => r.id === cancelled));
  await mf.dispose();
  mf = await start(dir, false, false, true);
  const reopened = await endpoint(id, "/test/receipt-effects", { token: "fixture-owner" });
  assert.deepEqual(reopened.body, inspect.body);
  assert.deepEqual(await read("effect_receipts"), receipts);
});

test("an alarm-started pump renews its fallback and recovers unclaimed work after restart", { timeout: 25000 }, async () => {
  await mf.dispose();
  mf = await start(dir, false, false, true);
  const id = await make("handler_probe");
  const name = JSON.stringify([id.tenant, id.tree]);
  const tree = (await mf.getDurableObjectNamespace("STANDARD_TREES", "standard")).getByName(name);
  const db = await mf.unsafeGetDurableObjectStorage("standard", "StandardTree", { name });
  const queued = await endpoint(id, "/test/arm-alarm-queue", { token: "fixture-owner", method: "POST" });
  assert.equal(queued.status, 200);
  assert.match(queued.body.effectId, /^[0-9a-f-]{36}$/);

  // The endpoint schedules a future effect, then its own idle pump only arms
  // the earlier effect alarm. No client work wakes the object from here.
  const scheduled = (await db.exec("SELECT payload FROM sa_documents WHERE id=? AND kind='effects'", id.thread))
    .flatMap(row => JSON.parse(row.payload));
  assert.deepEqual(scheduled.map(e => e.id), [queued.body.effectId]);
  let effectAlarm;
  const beforeDue = Math.ceil(scheduled[0].scheduledAt / 1000) - 5;
  do {
    effectAlarm = await tree.fixtureAlarmTime();
    if (effectAlarm === Math.ceil(scheduled[0].scheduledAt / 1000)) break;
    await sleep(12);
  } while (Date.now() < beforeDue);
  assert.equal(effectAlarm, Math.ceil(scheduled[0].scheduledAt / 1000), "idle pump armed the effect deadline");

  const marker = "handler:before-interruption";
  const active = await waitFor(id, s => s.status.state === "running" && hasText(marker)(s));
  const first = active.messages.find(m => m.content === "handler-crash-fixture");
  assert(first?.metadata?.handler_delivered, "the first input has a durable handler claim");
  assert.equal(active.messages.filter(m => m.content === "fixture:alarm-effect-fired").length, 1);
  const fallback = await tree.fixtureAlarmTime();
  assert(fallback > effectAlarm, "the effect alarm started a pump with a watchdog");
  let nextAlarm;
  do {
    await sleep(55);
    nextAlarm = await tree.fixtureAlarmTime();
  } while (!(nextAlarm > fallback) && Date.now() < fallback + 1700);
  assert(nextAlarm > fallback, "the alarm-started pump did not block the successor alarm");
  const paused = (await post("/threads/status", id)).body;
  assert.equal(paused.status.since, active.status.since, "the watchdog did not start a parallel flow");
  const entries = (await db.exec("SELECT payload FROM sa_documents WHERE id=? AND kind='queue'", id.thread))
    .flatMap(row => JSON.parse(row.payload));
  assert.deepEqual(entries.map(q => q.content), ["after alarm interruption"]);

  await mf.dispose();
  mf = await start(dir, false, false, true);
  const done = await waitFor(id, s => s.status.state === "idle" && hasText("handler:after alarm interruption")(s),
    { timeout: 6500, interval: 80 });
  const resumed = done.messages.find(m => m.id === first.id);
  assert.equal(resumed.metadata.handler_outcome, "interrupted");
  assert.equal(done.messages.filter(m => m.content === "fixture:alarm-effect-fired").length, 1);
  assert.equal(done.messages.filter(m => m.content === marker).length, 1);
  assert.deepEqual(done.messages.filter(m => m.content === "after alarm interruption").map(m => m.id), [entries[0].id]);
  assert.equal(done.messages.filter(m => m.content === "handler:after alarm interruption").length, 1);
  assert(!hasText("handler:handler-crash-fixture")(done));

  const reopened = (await mf.getDurableObjectNamespace("STANDARD_TREES", "standard")).getByName(name);
  const end = Date.now() + 1800;
  let settledAlarm;
  do {
    settledAlarm = await reopened.fixtureAlarmTime();
    if (settledAlarm === null) break;
    await sleep(20);
  } while (Date.now() < end);
  assert.equal(settledAlarm, null, "an idle tree does not renew the watchdog");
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

test("cross-thread attachments are independent local copies on create, message, completion and failure in workerd", async () => {
  const parent = await make("transfer_parent");
  const auth = { token: "fixture-owner" };
  async function file(id, path, origin, stage, bytes) {
    const result = await endpoint(id, "/test/transfer?path=" + encodeURIComponent(path), auth);
    assert.equal(result.status, 200, JSON.stringify({ id, path, result }));
    assert.deepEqual(result.body, { name: "transfer.bin", size: 3, mimeType: "application/octet-stream",
      metadata: { origin, stage }, bytes });
  }
  function localAttachment(message) {
    assert(message, "expected delivery message");
    assert.equal(message.attachments?.length, 1, JSON.stringify(message));
    const [attachment] = message.attachments;
    assert.equal(attachment.name, "transfer.bin");
    assert.equal(attachment.size, 3);
    assert.equal(attachment.mimeType, "application/octet-stream");
    assert.match(attachment.path, /^\/attachments\/[^/]+\/transfer\.bin$/);
    return attachment.path;
  }
  const first = await turn(parent, "transfer-start", hasText("fixture complete"));
  await file(parent, "/transfer.bin", "parent", 1, [0, 255, 1]);
  const [entry] = first.children;
  assert(entry, JSON.stringify(first));
  const child = { ...parent, thread: entry.reference };
  const firstChild = await waitFor(child, hasText("transfer-success"));
  const firstInput = firstChild.messages.find(m => m.role === "user" && m.content === "transfer-success");
  const initial = localAttachment(firstInput);
  const completed = first.messages.find(m => m.silent && m.content.includes("has returned the following result"));
  const reply1 = localAttachment(completed);
  assert.equal(completed.metadata.subagent_id, child.thread);
  await file(child, initial, "parent", 1, [0, 255, 1]);
  await file(parent, reply1, "child", 9, [253, 0, 9]);

  const second = await turn(parent, "transfer-next", hasText("fixture failed"));
  assert.deepEqual(second.children.map(c => c.reference), [child.thread]);
  const secondChild = await waitFor(child, hasText("transfer-failure"));
  const secondInput = secondChild.messages.find(m => m.role === "user" && m.content === "transfer-failure");
  const later = localAttachment(secondInput);
  const failed = second.messages.find(m => m.silent && m.content.includes("has reported a failure"));
  const reply2 = localAttachment(failed);
  assert.equal(failed.metadata.subagent_id, child.thread);
  assert.equal(new Set([initial, later, reply1, reply2]).size, 4);
  await file(parent, "/transfer.bin", "parent", 2, [0, 255, 2]);
  await file(child, "/transfer.bin", "child", 8, [253, 0, 8]);
  for (const id of [parent, child]) {
    assert.equal((await endpoint(id, "/test/transfer", { ...auth, method: "DELETE" })).status, 200);
  }

  await mf.dispose();
  mf = await start(dir);
  for (const id of [parent, child]) {
    assert.equal((await endpoint(id, "/test/transfer?path=%2Ftransfer.bin", auth)).status, 404);
  }
  await file(child, initial, "parent", 1, [0, 255, 1]);
  await file(child, later, "parent", 2, [0, 255, 2]);
  await file(parent, reply1, "child", 9, [253, 0, 9]);
  await file(parent, reply2, "child", 8, [253, 0, 8]);
  for (const [id, foreignPath] of [[parent, initial], [child, reply1]]) {
    assert.equal((await endpoint(id, "/test/transfer?path=" + encodeURIComponent(foreignPath), auth)).status, 404);
  }
  const reopened = await post("/threads/status", parent);
  assert.equal(reopened.status, 200);
  for (const [saved, path] of [[completed, reply1], [failed, reply2]]) {
    assert.equal(localAttachment(reopened.body.messages.find(m => m.id === saved.id)), path);
  }
  const reopenedChild = await post("/threads/status", child);
  assert.equal(reopenedChild.status, 200);
  for (const [saved, path] of [[firstInput, initial], [secondInput, later]]) {
    assert.equal(localAttachment(reopenedChild.body.messages.find(m => m.id === saved.id)), path);
  }
});

test("initial child copies roll back with missing files or a failed queue write in workerd", async () => {
  const cases = [];
  for (const command of ["transfer-init-rollback-request", "transfer-init-missing-request"]) {
    const parent = await make("transfer_parent");
    const result = await turn(parent, command, body => body.status.state === "idle" &&
      body.messages.some(m => m.role === "assistant" && m.content.startsWith("transfer-dispatch:")));
    const [entry] = result.children;
    assert.equal(result.children.length, 1, "preserve the created child and its hook effects");
    cases.push({ parent, child: { ...parent, thread: entry.reference }, result });
  }
  const owner = { token: "fixture-owner" };
  async function checkUnaccepted({ child, result }) {
    const dirs = await endpoint(child, "/test/transfer?list=1", owner);
    assert.deepEqual(dirs, { status: 200, body: [] }, "failed initial delivery left an orphan destination copy");
    assert.equal(result.messages.find(m => m.content.startsWith("transfer-dispatch:"))?.content, "transfer-dispatch:error");
    const status = (await post("/threads/status", child)).body;
    assert.equal(status.status.state, "idle");
    assert.deepEqual(status.messages, []);
  }
  for (const pair of cases) await checkUnaccepted(pair);
  await mf.dispose();
  mf = await start(dir);
  for (const pair of cases) {
    await checkUnaccepted(pair);
    await turn(pair.parent, "transfer-next", hasText("fixture failed"));
    const received = await waitFor(pair.child, hasText("fixture written"));
    assert.deepEqual(received.messages.filter(m => m.role === "user").map(m => m.content), ["transfer-failure"]);
  }
});

test("workerd recovers the first mapped child message and its same file before dispatch", { timeout: 25000 }, async () => {
  await mf.dispose();
  mf = await start(dir, false, false, true);
  const parent = await make("transfer_parent");
  const owner = { token: "fixture-owner" };
  const conn = connect(await upgrade(parent, "", owner));
  let child, accepted, attachment;
  try {
    assert.equal((await post("/threads/message", { ...parent, content: "transfer-init-park-request" })).status, 202);
    const paused = await frameUntil(conn, f => f.type === "event" && f.eventType === "fixture_after_child_message_commit");
    accepted = paused.data.messageId;
    child = { ...parent, thread: paused.data.childId };
    const pending = (await post("/threads/status", child)).body;
    assert.deepEqual(pending.messages, [], "the first child input has not yet been dispatched");
    assert.equal(pending.status.state, "idle");
    const name = JSON.stringify([parent.tenant, parent.tree]);
    const db = await mf.unsafeGetDurableObjectStorage("standard", "StandardTree", { name });
    const [row] = await db.exec("SELECT payload FROM sa_documents WHERE id=? AND kind='queue'", child.thread);
    const queue = JSON.parse(row.payload);
    assert.deepEqual(queue.map(q => [q.id, q.content, q.metadata.forwarded_from]),
      [[accepted, "transfer-init-parked", parent.thread]]);
    [attachment] = queue[0].attachments;
    assert.match(attachment.path, /^\/attachments\/[^/]+\/transfer\.bin$/);
    assert.equal((await db.exec("SELECT path FROM sa_file_parts WHERE id=? AND path=?", child.thread, attachment.path)).length, 1);
  } finally { conn.ws.close(1000); }

  await mf.dispose();
  mf = await start(dir);
  const recovered = await waitFor(child, body => body.status.state === "idle" &&
    hasText("fixture written")(body), { timeout: 7500, interval: 60 });
  assert.deepEqual(recovered.messages.filter(m => m.role === "user").map(m => [m.id, m.attachments]),
    [[accepted, [attachment]]]);
  assert.equal(recovered.messages.filter(m => m.role === "tool" && m.name === "transfer_complete").length, 1);
  const file = await endpoint(child, "/test/transfer?path=" + encodeURIComponent(attachment.path), owner);
  assert.equal(file.status, 200);
  assert.deepEqual(file.body.bytes, [0, 255, 1]);
  const resumed = await waitFor(parent, body => body.status.state === "idle" && hasText("fixture complete")(body));
  assert.deepEqual(resumed.children.map(c => c.reference), [child.thread], "do not replay creation");
  assert.equal(resumed.messages.find(m => m.content === "transfer-init-park-request")?.metadata.handler_outcome, "interrupted");
  assert(!hasText("transfer-dispatch:success")(resumed));
});

test("initial attachment-only and blocking JSON inputs reach the new child in workerd", async () => {
  for (const [command, content] of [
    ["transfer-init-files-only", ""],
    ["transfer-init-blocking", JSON.stringify({ task: "transfer-success", files: ["/transfer.bin"] })],
  ]) {
    const parent = await make("transfer_parent");
    const result = await turn(parent, command, hasText("transfer-dispatch:success"));
    assert.equal(result.children.length, 1);
    const child = { ...parent, thread: result.children[0].reference };
    const received = await waitFor(child, body => body.status.state === "idle" && hasText("fixture written")(body));
    const input = received.messages.filter(m => m.role === "user");
    assert.deepEqual(input.map(m => m.content), [content], command);
    assert.equal(input[0].metadata.forwarded_from, parent.thread);
    const [attachment] = input[0].attachments;
    const file = await endpoint(child, "/test/transfer?path=" + encodeURIComponent(attachment.path), { token: "fixture-owner" });
    assert.equal(file.status, 200);
    assert.deepEqual(file.body.bytes, [0, 255, 1]);
  }
});

test("blocking child continuation keeps identity and commits only complete inputs in workerd", async () => {
  const parent = await make("transfer_parent");
  const owner = { token: "fixture-owner" };
  const initial = await turn(parent, "transfer-init-blocking-mapped", hasText("transfer-dispatch:success"));
  const [entry] = initial.children;
  assert.equal(entry.relationship, "transfer_blocking_mapped");
  assert.equal(entry.threadName, "Mapped attachment fixture");
  assert.deepEqual(entry.initialArguments, {
    task: "transfer-success", files: ["/transfer.bin"], display: "Mapped attachment fixture",
  });
  const child = { ...parent, thread: entry.reference };
  const childBefore = (await post("/threads/status", child)).body;
  const before = childBefore.messages.filter(m => m.role === "user");
  assert.deepEqual(before.map(m => m.content), ["transfer-success"]);
  const paths = async () => (await endpoint(child, "/test/transfer?list=1", owner)).body;
  const dirs = await paths();
  assert.equal(dirs.length, 1);
  const responses = body => body.messages.filter(m => m.role === "assistant" && m.content?.startsWith("transfer-continuation:"));
  for (const [i, command] of ["transfer-continue-rollback", "transfer-continue-missing"].entries()) {
    const rejected = await turn(parent, command, body => body.status.state === "idle" && responses(body).length === i + 1);
    assert.deepEqual(await paths(), dirs, "a rejected continuation must not leave new destination files");
    assert.equal(responses(rejected).length, i + 1);
    assert.match(responses(rejected).at(-1).content, /^transfer-continuation:error:/);
    assert.deepEqual((await post("/threads/status", child)).body.messages.filter(m => m.role === "user"), before);
  }

  await mf.dispose();
  mf = await start(dir);
  assert.deepEqual(await paths(), dirs);
  for (const [i, [command, expected, content, attached]] of [
    ["transfer-continue-next", "fixture continued", "transfer-continuation-new", true],
    ["transfer-continue-files-only", "fixture complete", "", true],
    ["transfer-continue-args-only", "fixture continued", '{"note":"transfer-continuation-new"}', false],
  ].entries()) {
    const parentState = await turn(parent, command, body => body.status.state === "idle" && responses(body).length === i + 3);
    assert.equal(responses(parentState).at(-1).content, "transfer-continuation:success:" + expected);
    assert.deepEqual(parentState.children.map(c => [c.reference, c.threadName, c.initialArguments]),
      [[entry.reference, entry.threadName, entry.initialArguments]]);
    assert(!parentState.messages.some(m => m.silent && m.content.includes("has returned the following result")));
    const after = (await post("/threads/status", child)).body;
    const inputs = after.messages.filter(m => m.role === "user");
    assert.equal(inputs.length, i + 2);
    assert.equal(inputs[0].id, before[0].id);
    assert.equal(inputs.at(-1).content, content);
    assert.equal(inputs.at(-1).metadata.forwarded_from, parent.thread);
    assert.equal(inputs.at(-1).attachments?.length ?? 0, Number(attached));
    if (attached) {
      const path = inputs.at(-1).attachments[0].path;
      assert.match(path, /^\/attachments\/[^/]+\/transfer\.bin$/);
      assert.notEqual(path, before[0].attachments[0].path);
      const file = await endpoint(child, "/test/transfer?path=" + encodeURIComponent(path), owner);
      assert.equal(file.status, 200);
      assert.deepEqual(file.body.bytes, [0, 255, 2]);
    }
  }
  assert.equal((await paths()).length, 3);
});

test("workerd recovers a blocking continuation after commit without rerunning the waiting parent", { timeout: 25000 }, async () => {
  await mf.dispose();
  mf = await start(dir, false, false, true);
  const parent = await make("transfer_parent");
  const initial = await turn(parent, "transfer-init-blocking-mapped", hasText("transfer-dispatch:success"));
  const child = { ...parent, thread: initial.children[0].reference };
  const owner = { token: "fixture-owner" };
  const conn = connect(await upgrade(parent, "", owner));
  let accepted, attachment;
  try {
    assert.equal((await post("/threads/message", { ...parent, content: "transfer-continue-park" })).status, 202);
    const paused = await frameUntil(conn, f => f.type === "event" && f.eventType === "fixture_after_child_message_commit");
    accepted = paused.data.messageId;
    assert.equal(paused.data.childId, child.thread);
    assert(!(await post("/threads/status", child)).body.messages.some(m => m.id === accepted));
    const name = JSON.stringify([parent.tenant, parent.tree]);
    const db = await mf.unsafeGetDurableObjectStorage("standard", "StandardTree", { name });
    const [row] = await db.exec("SELECT payload FROM sa_documents WHERE id=? AND kind='queue'", child.thread);
    const queue = JSON.parse(row.payload);
    assert.deepEqual(queue.map(q => [q.id, q.content, q.metadata.forwarded_from]),
      [[accepted, "transfer-parked", parent.thread]]);
    [attachment] = queue[0].attachments;
    assert.match(attachment.path, /^\/attachments\/[^/]+\/transfer\.bin$/);
  } finally { conn.ws.close(1000); }

  await mf.dispose();
  mf = await start(dir);
  const recovered = await waitFor(child, body => body.status.state === "idle" &&
    body.messages.some(m => m.id === accepted), { timeout: 7500, interval: 60 });
  assert.deepEqual(recovered.messages.filter(m => m.content === "transfer-parked").map(m => [m.id, m.attachments]),
    [[accepted, [attachment]]]);
  assert.equal(recovered.messages.filter(m => m.role === "tool" && m.name === "transfer_complete").length, 2);
  const file = await endpoint(child, "/test/transfer?path=" + encodeURIComponent(attachment.path), owner);
  assert.equal(file.status, 200);
  assert.deepEqual(file.body.bytes, [0, 255, 2]);
  const reopened = await waitFor(parent, body =>
    body.messages.find(m => m.content === "transfer-continue-park")?.metadata.handler_outcome === "interrupted");
  assert.equal(reopened.status.reason, "execution_lost");
  assert.deepEqual(reopened.children.map(c => c.reference), [child.thread]);
  assert(!hasText("transfer-continuation:success")(reopened));

  const next = await turn(parent, "transfer-continue-next", hasText("transfer-continuation:success:fixture continued"));
  assert.deepEqual(next.children.map(c => c.reference), [child.thread]);
  assert.deepEqual((await post("/threads/status", child)).body.messages.filter(m => m.role === "user").map(m => m.content),
    ["transfer-success", "transfer-parked", "transfer-continuation-new"]);
});

async function gatedBlockingContinuation() {
  await mf.dispose();
  mf = await start(dir, false, false, true);
  const parent = await make("transfer_parent");
  const owner = { token: "fixture-owner" };
  const initial = await turn(parent, "transfer-init-blocking-mapped", hasText("transfer-dispatch:success"));
  const child = { ...parent, thread: initial.children[0].reference };
  async function gate(phase, method) {
    const result = await endpoint(child, "/test/transfer-gate?gate=" + phase, { ...owner, method });
    assert.equal(result.status, 200);
    return result.body.started;
  }
  async function waitGate(phase) {
    const until = Date.now() + 2500;
    while (!await gate(phase)) {
      if (Date.now() >= until) assert.fail("Gate not entered: " + phase);
      await sleep(20);
    }
  }
  assert.equal((await post("/threads/message", { ...parent, content: "transfer-continue-busy" })).status, 202);
  await waitGate("prior");
  const name = JSON.stringify([parent.tenant, parent.tree]);
  const db = await mf.unsafeGetDurableObjectStorage("standard", "StandardTree", { name });
  let input;
  const until = Date.now() + 2500;
  while (!input && Date.now() < until) {
    const [row] = await db.exec("SELECT payload FROM sa_documents WHERE id=? AND kind='queue'", child.thread);
    input = JSON.parse(row?.payload ?? "[]").find(q => q.content === "transfer-work-continued");
    if (!input) await sleep(20);
  }
  assert(input, "continuation was accepted durably while the first child run was busy");
  assert.equal(input.metadata.forwarded_from, parent.thread);
  assert.equal(input.attachments.length, 1);
  assert(!(await post("/threads/status", child)).body.messages.some(m => m.id === input.id));
  return { parent, child, input, gate, waitGate };
}

test("blocking continuation waits for its own input after an already-running child closes in workerd", { timeout: 25000 }, async () => {
  const { parent, child, input, gate, waitGate } = await gatedBlockingContinuation();
  await gate("prior", "POST");
  await waitGate("continued");
  try {
    const waiting = (await post("/threads/status", parent)).body;
    assert.equal(waiting.status.state, "running");
    assert(!hasText("transfer-continuation:")(waiting), "the previous session must not resolve the waiting call");
  } finally { await gate("continued", "POST"); }

  const result = await waitFor(parent, body => body.status.state === "idle" &&
    hasText("transfer-continuation:success:fixture new busy result")(body));
  assert.deepEqual(result.children.map(c => c.reference), [child.thread]);
  const settledChild = (await post("/threads/status", child)).body;
  assert.deepEqual(settledChild.messages.filter(m => m.content === input.content).map(m => [m.id, m.attachments]),
    [[input.id, input.attachments]]);
  assert.equal(settledChild.messages.filter(m => m.role === "tool" && m.name === "transfer_complete").length, 3);
  const local = await endpoint(child, "/test/transfer?path=" + encodeURIComponent(input.attachments[0].path),
    { token: "fixture-owner" });
  assert.equal(local.status, 200);
  assert.deepEqual(local.body.bytes, [0, 255, 2]);
});

test("stopping the waiting parent does not delete the accepted busy-child input in workerd", { timeout: 25000 }, async () => {
  const { parent, child, input, gate, waitGate } = await gatedBlockingContinuation();
  try {
    assert.equal((await endpoint(parent, "/stop", { token: "fixture-owner", method: "POST" })).status, 200);
    const stopped = await waitFor(parent, body => body.status.reason === "aborted_by_user");
    assert.equal(stopped.messages.find(m => m.content === "transfer-continue-busy")?.metadata.handler_outcome, "aborted");
    assert(!hasText("transfer-continuation:")(stopped));
  } finally { await gate("prior", "POST"); }

  await waitGate("continued");
  await gate("continued", "POST");
  const delivered = await waitFor(child, body => body.status.state === "idle" &&
    body.messages.some(m => m.id === input.id));
  assert.deepEqual(delivered.messages.filter(m => m.content === input.content).map(m => [m.id, m.attachments]),
    [[input.id, input.attachments]]);
  assert(!hasText("transfer-continuation:")((await post("/threads/status", parent)).body));
  const next = await turn(parent, "transfer-continue-next", hasText("transfer-continuation:success:fixture continued"));
  assert.deepEqual(next.children.map(c => c.reference), [child.thread]);
});

test("terminating a busy child releases its blocked parent without borrowing a previous result in workerd", { timeout: 25000 }, async () => {
  const { parent, child, input } = await gatedBlockingContinuation();
  assert.equal((await post("/threads/terminate", child)).status, 200);
  const closed = await waitFor(parent, body => body.status.state === "idle" &&
    hasText("transfer-continuation:error:Child thread no longer available")(body));
  assert(!hasText("transfer-continuation:success")(closed));
  const target = (await post("/threads/status", child)).body;
  assert(target.terminated);
  assert.deepEqual(target.status,{state:"idle",since:target.terminated,reason:"terminated"});
  assert.equal(closed.children.find(c=>c.reference===child.thread).status,"terminated");
  assert(!target.messages.some(m => m.id === input.id));
});

test("later subagent attachment copies roll back with a failed queue write in workerd", async () => {
  const parent = await make("transfer_parent");
  const owner = { token: "fixture-owner" };
  const expectedError = count => body => body.status.state === "idle" &&
    body.messages.filter(m => m.role === "assistant" && m.content === "transfer-dispatch:error").length === count;
  const initial = await turn(parent, "transfer-start", hasText("fixture complete"));
  const child = { ...parent, thread: initial.children[0].reference };
  const directories = async () => {
    const result = await endpoint(child, "/test/transfer?list=1", owner);
    assert.equal(result.status, 200);
    return result.body;
  };
  const before = await directories();
  assert.equal(before.length, 1, JSON.stringify(before));

  await turn(parent, "transfer-rollback-request", expectedError(1));
  assert.deepEqual(await directories(), before, "the failed queue commit left an orphan destination copy");
  await turn(parent, "transfer-missing-request", expectedError(2));
  assert.deepEqual(await directories(), before, "missing second attachment must roll back the first copy");
  assert(!(await post("/threads/status", child)).body.messages.some(m =>
    ["transfer-queue-rollback", "transfer-missing-copy"].includes(m.content)));

  await mf.dispose();
  mf = await start(dir);
  assert.deepEqual(await directories(), before, "rolled-back copies must not reappear after restart");
  const saved = await post("/threads/status", child);
  assert.deepEqual(saved.body.messages.filter(m => m.role === "user").map(m => m.content), ["transfer-success"]);

  await turn(parent, "transfer-next", hasText("fixture failed"));
  const next = await waitFor(child, hasText("transfer-failure"));
  const messages = next.messages.filter(m => m.role === "user");
  assert.deepEqual(messages.map(m => m.content), ["transfer-success", "transfer-failure"]);
  assert.equal(messages[1].attachments.length, 1);
  assert.equal(messages[1].metadata.subagent_id, child.thread);
  const localPath = messages[1].attachments[0].path;
  assert.equal((await directories()).length, 2);
  assert.equal((await endpoint(parent, "/test/transfer", { ...owner, method: "DELETE" })).status, 200);

  await mf.dispose();
  mf = await start(dir);
  const reopened = await endpoint(child, "/test/transfer?path=" + encodeURIComponent(localPath), owner);
  assert.equal(reopened.status, 200);
  assert.deepEqual(reopened.body.bytes, [0, 255, 2]);
  const history = (await post("/threads/status", child)).body.messages.filter(m => m.role === "user");
  assert.deepEqual(history.map(m => m.id), messages.map(m => m.id));
  assert.equal(history[1].attachments[0].path, localPath);
});

test("workerd recovers a committed later child message and its same file before dispatch", { timeout: 25000 }, async () => {
  await mf.dispose();
  mf = await start(dir, false, false, true);
  const parent = await make("transfer_parent");
  const owner = { token: "fixture-owner" };
  const initial = await turn(parent, "transfer-start", hasText("fixture complete"));
  const child = { ...parent, thread: initial.children[0].reference };
  await waitFor(child, body => body.status.state === "idle" && hasText("fixture written")(body));
  const conn = connect(await upgrade(parent, "", owner));
  let accepted, attachment;
  try {
    assert.equal((await post("/threads/message", { ...parent, content: "transfer-park-request" })).status, 202);
    const paused = await frameUntil(conn, f => f.type === "event" && f.eventType === "fixture_after_child_message_commit");
    accepted = paused.data.messageId;
    assert.equal(paused.data.childId, child.thread);
    assert(!(await post("/threads/status", child)).body.messages.some(m => m.id === accepted));
    const name = JSON.stringify([parent.tenant, parent.tree]);
    const db = await mf.unsafeGetDurableObjectStorage("standard", "StandardTree", { name });
    const [row] = await db.exec("SELECT payload FROM sa_documents WHERE id=? AND kind='queue'", child.thread);
    const queue = JSON.parse(row.payload);
    assert.deepEqual(queue.map(q => [q.id, q.content]), [[accepted, "transfer-parked"]]);
    [attachment] = queue[0].attachments;
    assert.match(attachment.path, /^\/attachments\/[^/]+\/transfer\.bin$/);
    assert.equal((await db.exec("SELECT path FROM sa_file_parts WHERE id=? AND path=?", child.thread, attachment.path)).length, 1);
  } finally { conn.ws.close(1000); }

  await mf.dispose();
  mf = await start(dir);
  const recovered = await waitFor(child, body => body.status.state === "idle" &&
    body.messages.some(m => m.id === accepted), { timeout: 7500, interval: 60 });
  const delivered = recovered.messages.filter(m => m.content === "transfer-parked");
  assert.deepEqual(delivered.map(m => [m.id, m.attachments]), [[accepted, [attachment]]]);
  assert.equal(recovered.messages.filter(m => m.role === "tool" && m.name === "transfer_complete").length, 2);
  const file = await endpoint(child, "/test/transfer?path=" + encodeURIComponent(attachment.path), owner);
  assert.equal(file.status, 200);
  assert.deepEqual(file.body.bytes, [0, 255, 2]);
  const interrupted = await post("/threads/status", parent);
  assert.equal(interrupted.body.messages.find(m => m.content === "transfer-park-request")?.metadata.handler_outcome, "interrupted");
  assert.equal(interrupted.body.messages.filter(m => m.content === "transfer-dispatch:success").length, 1,
    "only initial send succeeded; do not replay the interrupted parent handler");
});

test("child return files and the parent notification roll back together in workerd", async () => {
  const parent = await make("transfer_parent");
  const owner = { token: "fixture-owner" };
  const directories = async () => {
    const result = await endpoint(parent, "/test/transfer?list=1", owner);
    assert.equal(result.status, 200);
    return result.body;
  };
  const initial = await turn(parent, "transfer-start", hasText("fixture complete"));
  const child = { ...parent, thread: initial.children[0].reference };
  const before = await directories();
  assert.equal(before.length, 1, JSON.stringify(before));
  for (const command of ["transfer-return-rollback", "transfer-return-missing"]) {
    assert.equal((await post("/threads/message", { ...parent, content: command })).status, 202);
    await waitFor(child, body => body.status.state === "failed" && hasText(command)(body));
    assert.deepEqual(await directories(), before, "a rejected notification left a partial return copy");
  }
  await mf.dispose();
  mf = await start(dir);
  assert.deepEqual(await directories(), before);
  const reopened = await post("/threads/status", parent);
  assert.deepEqual(reopened.body.messages.filter(m => m.silent).map(m => m.id), initial.messages.filter(m => m.silent).map(m => m.id));
  const recovered = await turn(parent, "transfer-next", hasText("fixture failed"));
  const reply = recovered.messages.find(m => m.silent && m.content.includes("fixture failed"));
  assert.equal(reply.metadata.subagent_id, child.thread);
  assert.equal(reply.attachments.length, 1);
  assert.equal((await directories()).length, 2);
  assert.equal((await endpoint(child, "/test/transfer", { ...owner, method: "DELETE" })).status, 200);
  const local = reply.attachments[0].path;
  await mf.dispose();
  mf = await start(dir);
  const again = (await post("/threads/status", parent)).body.messages.find(m => m.id === reply.id);
  assert.deepEqual(again.attachments, reply.attachments);
  const file = await endpoint(parent, "/test/transfer?path=" + encodeURIComponent(local), owner);
  assert.equal(file.status, 200);
  assert.deepEqual(file.body.bytes, [253, 0, 8]);
});

for (const [mode, finalState, reason, terminalTool] of [
  ["stop", "idle", "session_stop", "transfer_complete"],
  ["fail", "failed", "session_fail", "transfer_fail"],
]) {
  test(`workerd recovers a committed return and file after session ${mode}`, { timeout: 25000 }, async () => {
    await mf.dispose();
    mf = await start(dir, false, false, true);
    const parent = await make("transfer_parent");
    const owner = { token: "fixture-owner" };
    const initial = await turn(parent, "transfer-start", hasText("fixture complete"));
    const child = { ...parent, thread: initial.children[0].reference };
    await waitFor(child, body => body.status.state === "idle" && hasText("fixture written")(body));
    const conn = connect(await upgrade(parent, "", owner));
    let accepted, attachment, terminalToolId, settled;
    try {
      assert.equal((await post("/threads/message", { ...parent, content: mode === "fail" ? "transfer-return-parked-fail" : "transfer-return-parked" })).status, 202);
      const paused = await frameUntil(conn, f => f.type === "event" && f.eventType === "fixture_after_child_result_commit");
      accepted = paused.data.messageId;
      assert.equal(paused.data.childId, child.thread);
      assert(!(await post("/threads/status", parent)).body.messages.some(m => m.id === accepted));
      const childState = (await post("/threads/status", child)).body;
      assert.equal(childState.status.state, finalState);
      assert.equal(childState.status.reason, reason);
      settled = childState.status;
      assert.equal((await endpoint(child, "/stop", { ...owner, method: "POST" })).status, 200);
      terminalToolId = childState.messages.filter(m => m.role === "tool" && m.name === terminalTool).at(-1)?.id;
      assert(terminalToolId);
      const name = JSON.stringify([parent.tenant, parent.tree]);
      const db = await mf.unsafeGetDurableObjectStorage("standard", "StandardTree", { name });
      const [row] = await db.exec("SELECT payload FROM sa_documents WHERE id=? AND kind='queue'", parent.thread);
      const queue = JSON.parse(row.payload);
      assert.deepEqual(queue.map(q => [q.id, q.silent, q.metadata.subagent_id]), [[accepted, true, child.thread]]);
      [attachment] = queue[0].attachments;
      assert.equal((await db.exec("SELECT path FROM sa_file_parts WHERE id=? AND path=?", parent.thread, attachment.path)).length, 1);
    } finally { conn.ws.close(1000); }

    await mf.dispose();
    mf = await start(dir);
    const done = await waitFor(parent, body => body.status.state === "idle" &&
      body.messages.some(m => m.id === accepted), { timeout: 7500, interval: 60 });
    assert.deepEqual(done.messages.filter(m => m.content?.endsWith("\n\nfixture return parked"))
      .map(m => [m.id, m.silent, m.attachments]), [[accepted, true, [attachment]]]);
    const childState = (await post("/threads/status", child)).body;
    assert.deepEqual(childState.status, settled, "a committed terminal result must not become an execution loss");
    assert.equal(childState.terminated, null);
    const toolResults = childState.messages.filter(m => m.role === "tool" && m.name === terminalTool);
    assert.equal(toolResults.length, mode === "fail" ? 1 : 2);
    assert.equal(toolResults.at(-1).id, terminalToolId);
    const file = await endpoint(parent, "/test/transfer?path=" + encodeURIComponent(attachment.path), owner);
    assert.equal(file.status, 200);
    assert.deepEqual(file.body.bytes, [253, 0, mode === "fail" ? 8 : 9]);
    if (mode === "stop") {
      await turn(parent, "transfer-next", hasText("fixture failed"));
      const next = await waitFor(child, body => body.status.state === "failed" && body.status.reason === "session_fail");
      assert.equal(next.terminated, null, "terminal session is not thread termination");
      assert.notDeepEqual(next.status, settled, "a later execution owns its own terminal state");
      assert.equal(next.messages.filter(m => m.role === "tool" && m.name === "transfer_fail").length, 1);
    }
  });
}

test("explicit child completion does not copy files or queue a parent wake", async () => {
  const parent = await make("transfer_parent");
  const initial = await turn(parent, "transfer-explicit-start", body => body.children.length === 1 &&
    hasText("transfer-dispatch:success")(body));
  const child = { ...parent, thread: initial.children[0].reference };
  await waitFor(child, body => body.status.state === "idle" && hasText("fixture written")(body));
  const snapshot = (await post("/threads/status", parent)).body;
  assert.equal(snapshot.children[0].parentCommunication, "explicit");
  assert(!snapshot.messages.some(m => m.silent && m.metadata?.subagent_id === child.thread));
  const copies = await endpoint(parent, "/test/transfer?list=1", { token: "fixture-owner" });
  assert.equal(copies.status, 200);
  assert.deepEqual(copies.body, []);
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

test("a failed message write retries the accepted queue entry without an in-memory phantom", async () => {
  const id = await make("handler_probe");
  const content = "queue-message-write-failure-fixture";
  const accepted = await post("/threads/message", { ...id, content });
  assert.equal(accepted.status, 202);
  const completed = await waitFor(id, hasText("handler:" + content));
  assert.deepEqual(completed.messages.filter(m => m.role === "user").map(m => m.id), [accepted.body.messageId]);
  assert.equal(completed.messages.filter(m => m.content === "handler:" + content).length, 1);
  assert.deepEqual(completed.messages.filter(m => m.content?.startsWith("queue-fixture-commits:"))
    .map(m => m.content), ["queue-fixture-commits:1"], "a handler must see a durably created message after its create hook");
  await mf.dispose();
  mf = await start(dir);
  const resumed = await turn(id, "after retry", hasText("handler:after retry"));
  assert.equal(resumed.messages.filter(m => m.id === accepted.body.messageId).length, 1);
  assert.equal(resumed.messages.filter(m => m.content === "handler:" + content).length, 1);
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

test("required function variables and configured defaults are isolated to the selected tool call", async () => {
  const id = await make("tool_env_probe"), owner = { token: "fixture-owner" };
  assert.deepEqual((await endpoint(id, "/test/tool-env", owner)).body,
    { counts: null, directStatus: null, configuredPresent: false, configuredOrigin: null, throwingOrigin: null });
  const c = connect(await upgrade(id, "", owner));
  try {
    assert.equal((await post("/threads/message", { ...id, content: "missing" })).status, 202);
    const event = await frameUntil(c, f => f.type === "event" && f.eventType === "fixture_tool_default_park");
    assert.deepEqual(event.data, { value: "[redacted:FIXTURE_TOOL_CONFIG_SECRET]" });
    assert.equal((await endpoint(id, "/test/tool-env", owner)).body.configuredPresent, false);
  } finally { c.ws.close(1000); }
  const first = await waitFor(id, state => state.status.state === "idle" && hasText("tool-env-done")(state));
  function results(state, label) {
    return ["required_env_tool", "configured_env_tool", "unconfigured_env_tool", "throwing_env_tool", "ordinary_env_tool"]
      .map(name => state.messages.find(m => m.tool_call_id === label + "-" + name));
  }
  const firstResults = results(first, "missing");
  assert.deepEqual(firstResults.map(m => m.tool_status), ["error", "success", "error", "error", "success"], JSON.stringify(firstResults));
  assert.equal(firstResults[0].content, "Missing required variables: FIXTURE_TOOL_REQUIRED");
  assert.equal(firstResults[1].content, "configured:[redacted:FIXTURE_TOOL_CONFIG_SECRET]");
  assert.equal(firstResults[2].content, "Missing required variables: FIXTURE_TOOL_CONFIG_SECRET");
  assert.equal(firstResults[3].content, "throwing:[redacted:FIXTURE_TOOL_CONFIG_SECRET]");
  assert.equal(firstResults[4].content, "ordinary:false");
  const queued = first.messages.find(m => m.metadata?.queued_tool);
  assert(queued);
  const callId = JSON.parse(queued.tool_calls)[0].id;
  assert.deepEqual(first.messages.filter(m => m.tool_call_id === callId).map(m => [m.tool_status, m.content]),
    [["error", "Missing required variables: FIXTURE_TOOL_CONFIG_SECRET"]]);
  assert.deepEqual((await endpoint(id, "/test/tool-env", owner)).body, {
    counts: { configured: 1, throwing: 1, ordinary: 1 }, directStatus: "error", configuredPresent: false, configuredOrigin: "default", throwingOrigin: "default",
  });
  assert(!JSON.stringify(first).includes("synthetic-tool-default-secret-4379"));
  assert(!JSON.stringify(first).includes("synthetic-other-tool-secret-5612"));
  assert.equal((await endpoint(id, "/test/tool-env", { ...owner, method: "POST", data: {} })).status, 200);
  await mf.dispose();
  mf = await start(dir);
  const reopened = (await post("/threads/status", id)).body;
  assert.deepEqual(reopened.messages, first.messages);
  const second = await turn(id, "provided", state => state.status.state === "idle" &&
    state.messages.filter(m => m.content === "tool-env-done").length === 2);
  const secondResults = results(second, "provided");
  assert.deepEqual(secondResults.map(m => m.tool_status), ["success", "success", "success", "error", "success"]);
  assert.deepEqual(JSON.parse(secondResults[0].content), { empty: true, optionalMissing: true });
  assert.equal(secondResults[1].content, "configured:[redacted:FIXTURE_TOOL_CONFIG_SECRET]");
  assert.equal(secondResults[2].content, "unconfigured:[redacted:FIXTURE_TOOL_CONFIG_SECRET]");
  assert.equal(secondResults[3].content, "throwing:[redacted:FIXTURE_TOOL_CONFIG_SECRET]");
  assert.equal(secondResults[4].content, "ordinary:true");
  assert.deepEqual((await endpoint(id, "/test/tool-env", owner)).body, {
    counts: { configured: 2, throwing: 2, ordinary: 2, required: 1, unconfigured: 3 },
    directStatus: "success", configuredPresent: true, configuredOrigin: "thread", throwingOrigin: "thread",
  });
  const secondQueued = second.messages.filter(m => m.metadata?.queued_tool).at(-1);
  assert.notEqual(secondQueued.id, queued.id);
  assert.deepEqual(second.messages.filter(m => m.tool_call_id === JSON.parse(secondQueued.tool_calls)[0].id).map(m => m.tool_status), ["success"]);
  assert(!JSON.stringify(second).includes("synthetic-thread-override-secret-8721"));
});

test("nested model function configuration keeps its own defaults and required gate", async () => {
  const id = await make("tool_env_probe"), owner = { token: "fixture-owner" };
  const final = await turn(id, "nested-default", state => state.status.state === "idle" && state.messages.some(m =>
    m.depth === 0 && m.content === "tool-env-done"));
  const nested = final.messages.filter(m => m.role === "tool" && m.depth === 1);
  assert.deepEqual(nested.map(m => [m.name, m.tool_status, m.content]), [
    ["configured_env_tool", "success", "configured:[redacted:FIXTURE_TOOL_CONFIG_SECRET]"],
    ["unconfigured_env_tool", "error", "Missing required variables: FIXTURE_TOOL_CONFIG_SECRET"],
  ]);
  assert.equal(final.messages.filter(m => m.metadata?.queued_tool).length, 1);
  const queued = final.messages.find(m => m.metadata?.queued_tool);
  assert.deepEqual(final.messages.filter(m => m.tool_call_id === JSON.parse(queued.tool_calls)[0].id).map(m => m.tool_status), ["error"]);
  assert.deepEqual((await endpoint(id, "/test/tool-env", owner)).body, {
    counts: { configured: 1 }, directStatus: "error", configuredPresent: false,
    configuredOrigin: "default", throwingOrigin: null,
  });
  assert(!JSON.stringify(final).includes("synthetic-tool-default-secret-4379"));
});

test("nested prompt required variables and defaults belong only to that invocation", async () => {
  const id = await make("tool_env_probe"), owner = { token: "fixture-owner" };
  const final = await turn(id, "prompt-scope", state => state.status.state === "idle" && hasText("tool-env-done")(state));
  const result = (callId) => final.messages.find(m => m.role === "tool" && m.tool_call_id === callId);
  assert.equal(result("prompt-scope-missing_prompt_env").tool_status, "error");
  assert.equal(result("prompt-scope-missing_prompt_env").content, "Missing required variables: FIXTURE_PROMPT_OUTER");
  assert.equal(result("inside-missing_prompt_env").tool_status, "error");
  assert.equal(result("inside-missing_prompt_env").content, "Missing required variables: FIXTURE_PROMPT_OUTER");
  assert.deepEqual(JSON.parse(result("inside-prompt_scope_check").content), { outer: false, own: true, config: true, common: "nested" });
  assert.deepEqual(JSON.parse(result("prompt-scope-prompt_scope_check").content), { outer: true, own: false, config: false, common: "outer" });
  const nested = result("prompt-scope-scoped_prompt_env");
  assert.equal(nested.tool_status, "success");
  assert(nested.content.includes("scope-result:[redacted:FIXTURE_PROMPT_OWN]"));
  assert.equal(final.messages.filter(m => m.prompt?.endsWith("missing_prompt_env")).length, 0);
  const observed = (await endpoint(id, "/test/tool-env", owner)).body;
  assert.deepEqual(observed.counts, { scopedPromptProvider: 1 });
  assert.equal(observed.directStatus, "missing");
  const queued = final.messages.filter(m => m.metadata?.queued_tool);
  assert.equal(queued.length, 1);
  const queuedResult = result(JSON.parse(queued[0].tool_calls)[0].id);
  assert.equal(queuedResult.tool_status, "error");
  assert.equal(queuedResult.content, "Missing required variables: FIXTURE_PROMPT_OUTER");
  assert(!JSON.stringify(final).includes("synthetic-prompt-scope-secret-5432"));
  assert(!JSON.stringify(final).includes("synthetic-prompt-config-secret-7521"));
  await mf.dispose();
  mf = await start(dir);
  assert.deepEqual((await post("/threads/status", id)).body.messages, final.messages);
});

test("tool-only instance declarations are masked before direct, queued and nested return", async () => {
  const id = await make("tool_env_probe"), owner = { token: "fixture-owner" };
  const expected = "[redacted:OPENAI_API_KEY]";
  const c = connect(await upgrade(id, "?depth=1&reasoning=true", owner));
  try {
    const final = await turn(id, "tool instance scope", state => state.status.state === "idle" && hasText("tool-env-done")(state));
    const result = callId => final.messages.find(m => m.role === "tool" && m.tool_call_id === callId);
    assert.deepEqual([result("instance-echo-success").tool_status, result("instance-echo-success").content], ["success", "echo:" + expected]);
    assert.deepEqual([result("instance-echo-error").tool_status, result("instance-echo-error").content], ["error", "error:" + expected]);
    assert.deepEqual(JSON.parse(result("instance-caller").content), { success: true, error: true, thrown: true });
    assert.equal(result("inside-instance-echo").content, "echo:" + expected);
    assert(result("instance-nested").content.includes("echo:" + expected));
    const queued = final.messages.filter(m => m.metadata?.queued_tool);
    assert.equal(queued.length, 1);
    assert.equal(result(JSON.parse(queued[0].tool_calls)[0].id).content, "echo:" + expected);
    await frameUntil(c, f => f.type === "message_data" && f.data.content === "tool-env-done");
    const events = c.frames.filter(f => f.type === "event" && f.eventType === "fixture_instance_echo");
    assert.equal(events.length, 7);
    assert(events.every(f => f.data.value === expected));
    assert(!JSON.stringify(c.frames).includes("synthetic-no-network"));
    assert(!JSON.stringify(final.messages).includes("synthetic-no-network"));
    await mf.dispose();
    mf = await start(dir);
    assert.deepEqual((await post("/threads/status", id)).body.messages, final.messages);
  } finally { c.ws.close(1000); }
});

test("nested model masks agent and nested-declared instance secrets before streaming or returning", async () => {
  const id = await make("tool_env_probe"), owner = { token: "fixture-owner" };
  const expected = "[redacted:FIXTURE_AGENT_NESTED_SECRET]|[redacted:OPENAI_API_KEY]";
  const c = connect(await upgrade(id, "?depth=1&reasoning=true", owner));
  try {
    const final = await turn(id, "nested secret success", state => state.status.state === "idle" && hasText("tool-env-done")(state));
    const nested = final.messages.find(m => m.role === "assistant" && m.depth === 1);
    assert.equal(nested.content, "nested echo:" + expected);
    assert.equal(nested.reasoning_content, "nested reason:" + expected);
    assert.equal(final.messages.find(m => m.tool_call_id === "nested secret success").content, "nested echo:" + expected);
    await frameUntil(c, f => f.type === "message_data" && f.message_id === nested.id && f.data.status === "completed");
    assert(!c.frames.some(f => f.depth === 1 && (f.type === "message_chunk" || f.type === "reasoning_chunk")));
    assert(!JSON.stringify(c.frames).includes("synthetic-agent-nested-secret-2917"));
    assert(!JSON.stringify(c.frames).includes("synthetic-no-network"));
    await mf.dispose();
    mf = await start(dir);
    assert.deepEqual((await post("/threads/status", id)).body.messages, final.messages);
    const error = await turn(id, "nested secret error", state => state.status.state === "idle" && state.messages.filter(m => m.content === "tool-env-done").length === 2);
    const failed = error.messages.find(m => m.tool_call_id === "nested secret error");
    assert.equal(failed.tool_status, "error");
    assert.equal(failed.content, "nested error:" + expected);
    assert(!JSON.stringify(error.messages).includes("synthetic-agent-nested-secret-2917"));
    assert(!JSON.stringify(error.messages).includes("synthetic-no-network"));
  } finally { c.ws.close(1000); }
  // With the agent default shadowed by explicit public thread text, the
  // nested-only declared instance value is the sole resolved secret.
  const secondId = await make("tool_env_probe");
  assert.equal((await endpoint(secondId, "/test/tool-env?public-agent=1", { ...owner, method: "POST" })).status, 200);
  const c2 = connect(await upgrade(secondId, "?depth=1&reasoning=true", owner));
  try {
    const final = await turn(secondId, "nested secret success", state => state.status.state === "idle" && hasText("tool-env-done")(state));
    const nested = final.messages.find(m => m.role === "assistant" && m.depth === 1);
    assert.equal(nested.content, "nested echo:public-agent-label|[redacted:OPENAI_API_KEY]");
    await frameUntil(c2, f => f.type === "message_data" && f.message_id === nested.id && f.data.status === "completed");
    assert(!c2.frames.some(f => f.depth === 1 && (f.type === "message_chunk" || f.type === "reasoning_chunk")));
    assert(!JSON.stringify(c2.frames).includes("synthetic-no-network"));
  } finally { c2.ws.close(1000); }
});

test("required root prompt variables gate context and provider until resolved", async () => {
  const id = await make("required_env_probe"), owner = { token: "fixture-owner" };
  const initial = await endpoint(id, "/test/required-env", owner);
  assert.deepEqual(initial.body, { hooks: 0, calls: 0, observed: null });
  const firstSocket = connect(await upgrade(id, "", owner));
  try {
    assert.equal((await post("/threads/message", { ...id, content: "missing both" })).status, 202);
    const event = await frameUntil(firstSocket, f => f.type === "event" && f.eventType === "required_variables_missing");
    assert.deepEqual(event.data, { names: ["FIXTURE_ROOT_A", "FIXTURE_ROOT_Z"] });
  } finally { firstSocket.ws.close(1000); }
  const first = await waitFor(id, state =>
    state.status.state !== "running" && state.messages.some(m => m.content === "missing both"));
  assert.equal(first.status.state, "failed", JSON.stringify(first));
  assert.equal(first.status.reason, "required_variables_missing");
  assert.deepEqual(first.messages.map(m => m.role), ["user"]);
  assert.deepEqual((await endpoint(id, "/test/required-env", owner)).body, initial.body);
  const c = connect(await upgrade(id, "", owner));
  try {
    assert.equal((await endpoint(id, "/test/required-env", { ...owner, method: "POST", data: { text: "" } })).status, 200);
    assert.equal((await post("/threads/message", { ...id, content: "missing one" })).status, 202);
    const event = await frameUntil(c, f => f.type === "event" && f.eventType === "required_variables_missing");
    assert.deepEqual(event.data, { names: ["FIXTURE_ROOT_Z"] });
  } finally { c.ws.close(1000); }
  const second = await waitFor(id, state => state.status.state === "failed" && hasText("missing one")(state));
  assert.equal(second.status.reason, "required_variables_missing");
  assert.deepEqual(second.messages.map(m => m.role), ["user", "user"]);
  assert.deepEqual((await endpoint(id, "/test/required-env", owner)).body, initial.body);
  const secret = "synthetic-required-secret-value-1234";
  assert.equal((await endpoint(id, "/test/required-env", { ...owner, method: "POST", data: { secret } })).status, 200);
  await mf.dispose();
  mf = await start(dir);
  const reopened = (await post("/threads/status", id)).body;
  assert.deepEqual(reopened.messages, second.messages);
  assert.deepEqual(reopened.status, second.status);
  const result = await turn(id, "all supplied", state => state.status.state === "idle" && hasText("required-env-done")(state));
  assert.deepEqual(result.messages.map(m => m.role), ["user", "user", "user", "assistant"]);
  assert(!JSON.stringify(result).includes(secret));
  assert.deepEqual((await endpoint(id, "/test/required-env", owner)).body, {
    hooks: 1, calls: 1, observed: { emptyResolved: true, secretResolved: true, agentDefault: true,
      promptDefault: true, threadWins: true, instanceResolved: true, optionalMissing: true, secretInPrompt: false, defaultsInPrompt: false, textInPrompt: true },
  });
});

test("root model text and reasoning mask known secret sources before client delivery", async () => {
  const id = await make("required_env_probe"), owner = { token: "fixture-owner" };
  const secret = "synthetic-root-stream-secret-9874";
  assert.equal((await endpoint(id, "/test/required-env", { ...owner, method: "POST", data: { text: "", secret } })).status, 200);
  const c = connect(await upgrade(id, "?reasoning=true", owner));
  try {
    const final = await turn(id, "echo known credentials", state => state.status.state === "idle" && state.messages.some(m => m.role === "assistant"));
    const settled = final.messages.find(m => m.role === "assistant");
    const expected = "[redacted:FIXTURE_ROOT_Z]|[redacted:FIXTURE_AGENT_DEFAULT]|[redacted:FIXTURE_PROMPT_DEFAULT]|[redacted:OPENAI_API_KEY]";
    await frameUntil(c, f => f.type === "message_data" && f.message_id === settled.id && f.data.status === "completed");
    assert.equal(settled.content, "echo:" + expected);
    assert.equal(settled.reasoning_content, "reason:" + expected);
    assert(!c.frames.some(f => f.type === "message_chunk" || f.type === "reasoning_chunk"));
    for (const value of [secret, "agent-default", "prompt-default", "synthetic-no-network"]) {
      assert(!JSON.stringify(c.frames).includes(value));
      assert(!JSON.stringify(final.messages).includes(value));
    }
    await mf.dispose();
    mf = await start(dir);
    assert.deepEqual((await post("/threads/status", id)).body.messages, final.messages);
    const reopenedSocket = connect(await upgrade(id, "?reasoning=true", owner));
    try {
      const next = await turn(id, "echo known credentials tool", state => state.status.state === "idle" && hasText("required-env-done")(state));
      const echoed = next.messages.find(m => m.tool_call_id === "fixture-echo-known-env");
      assert.equal(echoed.tool_status, "success");
      assert.equal(echoed.content, expected);
      const event = await frameUntil(reopenedSocket, f => f.type === "event" && f.eventType === "known_env_echo");
      assert.deepEqual(event.data, { text: expected });
      const observed = (await endpoint(id, "/test/required-env", owner)).body.observed;
      assert.equal(observed.secretInPrompt, false);
      assert.equal(observed.defaultsInPrompt, false);
      assert.equal(observed.textInPrompt, true);
      assert.equal(next.messages.filter(m => m.role === "assistant").length, 3);
    } finally { reopenedSocket.ws.close(1000); }
  } finally { c.ws.close(1000); }
});

test("named queued lifecycle calls reach hidden children without exposing them to the model", async () => {
  const parent = await make("lifecycle_queue_probe");
  const completed = await turn(parent, "lifecycle-queue", state =>
    state.status.state === "idle" && hasText("lifecycle-fixture-done")(state));
  const queued = completed.messages.filter(m => m.metadata?.queued_tool).map(m => JSON.parse(m.tool_calls)[0]);
  assert.deepEqual(queued.map(c => c.function.name), [
    "subagent_create", "subagent_message", "subagent_create", "subagents", "subagent_create", "subagent_create",
  ]);
  assert.equal(new Set(queued.map(c => c.id)).size, 6);
  const results = queued.map(c => {
    const matches = completed.messages.filter(m => m.tool_call_id === c.id);
    assert.equal(matches.length, 1, JSON.stringify(completed));
    return matches[0];
  });
  assert.deepEqual(results.map(r => r.tool_status), ["success", "success", "success", "success", "error", "error"], JSON.stringify(results));
  assert.deepEqual(JSON.parse(results[3].content).map(c => c.relationship), ["private_direct", "private_queued", "visible_child"]);
  assert.match(results[4].content, /not an enabled relationship/);
  assert.match(results[5].content, /maxInstances/);
  const children = Object.fromEntries(completed.children.map(c => [c.relationship, c.reference]));
  assert.deepEqual(Object.keys(children).sort(), ["private_direct", "private_queued", "visible_child"]);
  assert(new Set(Object.values(children)).size === 3);
  const readChild = (key, messages) => waitFor({ ...parent, thread: children[key] }, state =>
    state.status.state === "idle" && messages.every(text => hasText("handler:" + text)(state)));
  const child = await readChild("private_queued", ["queue-initial", "queue-next"]);
  assert.deepEqual(child.messages.filter(m => m.role === "user").map(m => m.content), ["queue-initial", "queue-next"]);
  assert.deepEqual(child.messages.filter(m => m.role === "assistant").map(m => m.content), ["handler:queue-initial", "handler:queue-next"]);
  assert.equal(child.messages.length, 4);
  await readChild("private_direct", ["direct-initial"]);
  await readChild("visible_child", ["visible-initial"]);
  await mf.dispose();
  mf = await start(dir);
  const reopened = (await post("/threads/status", parent)).body;
  assert.deepEqual(reopened.messages, completed.messages);
  assert.deepEqual((await post("/threads/status", { ...parent, thread: children.private_queued })).body.messages, child.messages);
  const guessed = await turn(parent, "lifecycle-guess", state =>
    state.status.state === "idle" && state.messages.some(m => m.tool_call_id === "fixture-model-list"));
  const find = id => guessed.messages.find(m => m.tool_call_id === id);
  assert.equal(find("fixture-guess-create").tool_status, "error");
  assert.match(find("fixture-guess-create").content, /not an enabled relationship/);
  assert.equal(find("fixture-guess-message").tool_status, "error");
  assert.match(find("fixture-guess-message").content, /not a declared relationship/);
  assert.deepEqual(JSON.parse(find("fixture-model-list").content).map(c => c.relationship), ["visible_child"]);
  assert.deepEqual(guessed.children.map(c => c.reference).sort(), Object.values(children).sort());
  assert.deepEqual((await post("/threads/status", { ...parent, thread: children.private_queued })).body.messages, child.messages);
});

test("handler-queued hidden lifecycle calls survive restart before claim without replay", { timeout: 20000 }, async () => {
  await mf.dispose();
  mf = await start(dir, false, false, true);
  const parent = await make("lifecycle_queue_handler");
  const owner = { token: "fixture-owner" }, name = JSON.stringify([parent.tenant, parent.tree]);
  async function queue() {
    const db = await mf.unsafeGetDurableObjectStorage("standard", "StandardTree", { name });
    const [row] = await db.exec("SELECT payload FROM sa_documents WHERE id=? AND kind='queue'", parent.thread);
    return JSON.parse(row.payload);
  }
  const c = connect(await upgrade(parent, "", owner));
  let original;
  try {
    assert.equal((await post("/threads/message", { ...parent, content: "handler-lifecycle-park" })).status, 202);
    await frameUntil(c, f => f.type === "event" && f.eventType === "fixture_lifecycle_queued");
    original = await queue();
    assert.deepEqual(original.map(q => q.name), ["subagent_create", "subagent_message", "subagents"]);
    assert(original.every(q => q.kind === "tool" && q.side === "a" && q.namespace === "ohagent-standard-fixture"));
    assert.deepEqual((await post("/threads/status", parent)).body.children, []);
  } finally { c.ws.close(1000); }
  await mf.dispose();
  mf = await start(dir, false, false, true);
  const final = await waitFor(parent, state => state.status.state === "idle" &&
    original.every(q => state.messages.some(m => m.tool_call_id === q.id)), { timeout: 8000, interval: 60 });
  assert.equal(final.messages.filter(m => m.metadata?.queued_tool).length, 3);
  assert.equal(final.messages.find(m => m.content === "handler-lifecycle-park").metadata.handler_outcome, "interrupted");
  assert.deepEqual(original.map(q => final.messages.filter(m => m.tool_call_id === q.id).map(m => m.tool_status)),
    [["success"], ["success"], ["success"]]);
  assert.equal(final.children.length, 1);
  const child = { ...parent, thread: final.children[0].reference };
  assert.deepEqual(JSON.parse(final.messages.find(m => m.tool_call_id === original[2].id).content).map(m => m.reference), [child.thread]);
  const delivered = await waitFor(child, state => state.status.state === "idle" && hasText("handler:handler-next")(state));
  assert.deepEqual(delivered.messages.filter(m => m.role === "user").map(m => m.content), ["handler-first", "handler-next"]);
  assert.deepEqual(delivered.messages.filter(m => m.role === "assistant").map(m => m.content), ["handler:handler-first", "handler:handler-next"]);
  assert.deepEqual(await queue(), []);
  await mf.dispose();
  mf = await start(dir);
  assert.deepEqual((await post("/threads/status", parent)).body.messages, final.messages);
  assert.deepEqual((await post("/threads/status", child)).body.messages, delivered.messages);
});

test("queued named handoff stops the source prompt before another model step", async () => {
  const id = await make();
  const transferred = await turn(id, "queue-handoff-foreign", body =>
    hasText("Handed off to probe.")(body) && body.status.state !== "running");
  assert.equal(transferred.status.state, "idle", JSON.stringify(transferred));
  assert.equal(transferred.status.reason, "forced_human_turn");
  const calls = transferred.messages.filter(message => message.metadata?.queued_tool);
  assert.equal(calls.length, 1);
  const result = transferred.messages.find(message => message.role === "tool" && message.name === "@fixtures/secondary/probe");
  assert(result, JSON.stringify(transferred));
  assert.equal(result.tool_status, "success");
  assert.equal(result.tool_call_id, JSON.parse(calls[0].tool_calls)[0].id);
  assert.equal(transferred.messages.at(-1).id, result.id, "no model request in the old turn after handoff");
  assert.equal(transferred.children.length, 0);
  await mf.dispose();
  mf = await start(dir);
  const recovered = (await post("/threads/status", id)).body;
  assert.deepEqual(recovered.messages, transferred.messages);
  const resumed = await turn(id, "continue after queued handoff", hasText("secondary-ok"));
  assert(hasText("recorded-in-secondary")(resumed));
  assert.equal(resumed.messages.filter(message => message.metadata?.queued_tool).length, 1);
  assert.equal(resumed.messages.filter(message => message.content === "Handed off to probe.").length, 1);

  const withSuccessor = await make();
  const completed = await turn(withSuccessor, "queue-handoff-foreign-with-successor", body =>
    hasText("secondary-ok")(body) && body.status.state === "idle");
  const source = completed.messages.find(message => message.role === "tool" && message.name === "queue_handoff");
  const next = completed.messages.find(message => message.role === "tool" && message.name === "queue_target");
  assert(source && next, JSON.stringify(completed));
  const sourceFlow = JSON.parse(source.content).flow;
  const successor = JSON.parse(next.content);
  assert(sourceFlow && successor.flow);
  assert.notEqual(successor.flow, sourceFlow, "the successor gets a new execution");
  assert.equal(successor.agent, "@fixtures/secondary/probe");
  const queued = completed.messages.filter(message => message.metadata?.queued_tool);
  assert.deepEqual(queued.map(message => JSON.parse(message.tool_calls)[0].function.name), ["@fixtures/secondary/probe", "queue_target"]);
  assert.equal(JSON.parse(queued[1].tool_calls)[0].id, next.tool_call_id);
  assert.equal(completed.messages.filter(message => message.content === "Handed off to probe.").length, 1);
});

test("workerd recovers a committed queued handoff as its original claim without replay", { timeout: 25000 }, async () => {
  const owner = { token: "fixture-owner" };
  for (const withSuccessor of [false, true]) {
    await mf.dispose();
    mf = await start(dir, false, true);
    const id = await make();
    const name = JSON.stringify([id.tenant, id.tree]);
    async function readKind(kind) {
      const db = await mf.unsafeGetDurableObjectStorage("standard", "StandardTree", { name });
      const [row] = await db.exec("SELECT payload FROM sa_documents WHERE id=? AND kind=?", id.thread, kind);
      return row ? JSON.parse(row.payload) : null;
    }
    const c = connect(await upgrade(id, "", owner));
    let claim, draft, successor, prior;
    try {
      assert.equal((await post("/threads/message", { ...id,
        content: "queue-handoff-foreign" + (withSuccessor ? "-with-successor" : "") })).status, 202);
      const event = await frameUntil(c, f => f.type === "event" && f.eventType === "fixture_after_handoff_commit");
      assert.equal(event.data.messageId, null, "named handoff has no mapped initial input");
      const persisted = (await post("/threads/status", id)).body;
      assert.equal(persisted.status.state, "running");
      prior = persisted.messages;
      claim = await readKind("queued_tool_in_flight");
      assert.equal(claim.name, "@fixtures/secondary/probe");
      assert.deepEqual(claim.handoff, { target: "@fixtures/secondary/probe", content: "Handed off to probe.", sourceSince: persisted.status.since });
      draft = prior.find(m => m.id === claim.draftId);
      assert.equal(JSON.parse(draft.tool_calls)[0].id, claim.id);
      assert(!prior.some(m => m.tool_call_id === claim.id));
      assert.equal((await readKind("thread")).agent_id, "@fixtures/secondary/probe");
      assert.deepEqual((await readKind("thread")).arguments, { task: "queued handoff" });
      const queue = await readKind("queue");
      assert.equal(queue.length, withSuccessor ? 1 : 0);
      if (withSuccessor) {
        successor = queue[0];
        assert.equal(successor.name, "queue_target");
        assert.equal(successor.namespace, "ohagent-standard-fixture");
      }
      assert.equal(persisted.children.length, 0);
    } finally { c.ws.close(1000); }
    await mf.dispose();
    mf = await start(dir, false, false, true);
    // Only the watch/read path; no endpoint input may start a replacement turn.
    const recovered = await waitFor(id, state => state.status.state === "idle" &&
      state.messages.some(m => m.tool_call_id === claim.id) &&
      (!withSuccessor || hasText("secondary-ok")(state)), { timeout: 8000, interval: 60 });
    const results = recovered.messages.filter(m => m.tool_call_id === claim.id);
    assert.deepEqual(results.map(m => [m.tool_status, m.content, m.metadata.queued_tool_outcome]),
      [["success", "Handed off to probe.", "handoff_committed"]]);
    assert.deepEqual(recovered.messages.find(m => m.id === draft.id), draft);
    assert.equal(recovered.messages.filter(m => m.metadata?.queued_tool).length, withSuccessor ? 2 : 1);
    assert.equal(recovered.messages.filter(m => m.content === "Handed off to probe.").length, 1);
    assert.equal(recovered.children.length, 0);
    assert.equal((await readKind("thread")).agent_id, "@fixtures/secondary/probe");
    assert.equal(await readKind("queued_tool_in_flight"), null);
    assert.deepEqual(await readKind("queue"), []);
    assert.deepEqual(recovered.messages.slice(0, prior.length), prior);
    if (withSuccessor) {
      const next = recovered.messages.filter(m => m.tool_call_id === successor.id);
      assert.equal(next.length, 1);
      const source = prior.find(m => m.role === "tool" && m.name === "queue_handoff");
      const result = JSON.parse(next[0].content);
      assert.equal(result.agent, "@fixtures/secondary/probe");
      assert.notEqual(result.flow, JSON.parse(source.content).flow);
      assert.equal(recovered.messages.filter(m => m.content === "recorded-in-secondary").length, 0);
    } else {
      assert.equal(recovered.messages.at(-1).id, results[0].id);
      assert.equal(recovered.status.reason, "forced_human_turn");
    }
    await mf.dispose();
    mf = await start(dir, false, false, true);
    assert.deepEqual((await endpoint(id, "/messages?includeSilent=true", owner)).body.messages, recovered.messages);
    const later = await turn(id, "ordinary input after queued handoff recovery", state =>
      state.status.state === "idle" && state.messages.filter(m => m.content === "secondary-ok").length === (withSuccessor ? 2 : 1));
    assert.deepEqual(later.messages.filter(m => m.tool_call_id === claim.id), results);
    assert.equal(later.messages.filter(m => m.content === "recorded-in-secondary").length, 1);
  }
});

test("workerd rolls back queued handoff owner and claim together before commit", { timeout: 25000 }, async () => {
  const owner = { token: "fixture-owner" };
  for (const withSuccessor of [false, true]) {
    await mf.dispose();
    mf = await start(dir, false, false, true);
    const id = await make(), name = JSON.stringify([id.tenant, id.tree]);
    async function readKind(kind) {
      const db = await mf.unsafeGetDurableObjectStorage("standard", "StandardTree", { name });
      const [row] = await db.exec("SELECT payload FROM sa_documents WHERE id=? AND kind=?", id.thread, kind);
      return row ? JSON.parse(row.payload) : null;
    }
    const original = await readKind("thread");
    const c = connect(await upgrade(id, "", owner));
    let claim, prior, successor;
    try {
      assert.equal((await post("/threads/message", { ...id,
        content: "queue-handoff-foreign-rollback" + (withSuccessor ? "-with-successor" : "") })).status, 202);
      const event = await frameUntil(c, f => f.type === "event" && f.eventType === "fixture_handoff_rollback");
      const persisted = (await post("/threads/status", id)).body;
      assert.equal(persisted.status.state, "running");
      prior = persisted.messages;
      claim = await readKind("queued_tool_in_flight");
      assert.equal(claim.id, event.data.toolCallId);
      assert.equal(claim.name, "@fixtures/secondary/probe");
      assert.equal(claim.handoff, undefined, "uncommitted handoff cannot become a recovery receipt");
      const authority = await readKind("thread");
      assert.equal(authority.agent_id, original.agent_id);
      assert.deepEqual(authority.arguments, original.arguments);
      const draft = prior.find(m => m.id === claim.draftId);
      assert.equal(JSON.parse(draft.tool_calls)[0].id, claim.id);
      assert(!prior.some(m => m.tool_call_id === claim.id));
      assert.equal(await readKind("queued_handoff_settlement"), null);
      const queue = await readKind("queue");
      assert.equal(queue.length, withSuccessor ? 1 : 0);
      if (withSuccessor) {
        successor = queue[0];
        assert.equal(successor.name, "queue_target");
        assert.equal(successor.namespace, "ohagent-standard-fixture");
      }
    } finally { c.ws.close(1000); }
    await mf.dispose();
    mf = await start(dir, false, false, true);
    const recovered = await waitFor(id, state => state.status.state !== "running" &&
      state.messages.some(m => m.tool_call_id === claim.id) &&
      (!withSuccessor || state.messages.some(m => m.tool_call_id === successor.id)), { timeout: 8000, interval: 60 });
    const results = recovered.messages.filter(m => m.tool_call_id === claim.id);
    assert.deepEqual(results.map(m => [m.tool_status, m.metadata.queued_tool_outcome]), [["error", "interrupted"]]);
    assert.deepEqual(recovered.messages.slice(0, prior.length), prior);
    assert(!hasText("Handed off to probe.")(recovered));
    assert(!hasText("secondary-ok")(recovered));
    assert.equal((await readKind("thread")).agent_id, original.agent_id);
    assert.deepEqual((await readKind("thread")).arguments, original.arguments);
    assert.equal(await readKind("queued_tool_in_flight"), null);
    assert.equal(await readKind("queued_handoff_settlement"), null);
    assert.deepEqual(await readKind("queue"), []);
    if (withSuccessor) {
      const next = recovered.messages.filter(m => m.tool_call_id === successor.id);
      assert.equal(next.length, 1);
      const source = prior.find(m => m.role === "tool" && m.name === "queue_handoff");
      const value = JSON.parse(next[0].content);
      assert.equal(value.agent, original.agent_id);
      assert.notEqual(value.flow, JSON.parse(source.content).flow);
    } else {
      assert.equal(recovered.status.state, "failed");
      assert.equal(recovered.status.reason, "execution_lost");
    }
    await mf.dispose();
    mf = await start(dir, false, false, true);
    const later = await turn(id, "ordinary input after rolled back handoff", state =>
      state.status.state === "idle" && state.messages.at(-1)?.content === "fixture-ok");
    assert.deepEqual(later.messages.filter(m => m.tool_call_id === claim.id), results);
    assert(!hasText("secondary-ok")(later));
    assert.equal(later.messages.filter(m => m.metadata?.queued_tool).length, withSuccessor ? 2 : 1);
  }
});

test("workerd settles a queued handoff after its result and claim are committed", { timeout: 25000 }, async () => {
  for (const stop of [false, true]) {
    await mf.dispose();
    mf = await start(dir, false, false, true, false, true);
    const id = await make(), owner = { token: "fixture-owner" };
    const name = JSON.stringify([id.tenant, id.tree]);
    async function readKind(kind) {
      const db = await mf.unsafeGetDurableObjectStorage("standard", "StandardTree", { name });
      const [row] = await db.exec("SELECT payload FROM sa_documents WHERE id=? AND kind=?", id.thread, kind);
      return row ? JSON.parse(row.payload) : null;
    }
    const c = connect(await upgrade(id, "", owner));
    let saved, result, oldStatus;
    try {
      assert.equal((await post("/threads/message", { ...id, content: "queue-handoff-foreign" })).status, 202);
      const paused = await frameUntil(c, f => f.type === "event" && f.eventType === "fixture_after_queued_handoff_result");
      const persisted = (await post("/threads/status", id)).body;
      saved = persisted.messages;
      oldStatus = persisted.status;
      assert.equal(oldStatus.state, "running");
      result = saved.find(m => m.tool_call_id === paused.data.toolCallId);
      assert.equal(result.tool_status, "success");
      assert.equal(result.content, "Handed off to probe.");
      assert.equal(result.metadata.queued_tool_outcome, undefined, "already committed ordinary result");
      assert.equal(await readKind("queued_tool_in_flight"), null);
      assert.deepEqual(await readKind("queue"), []);
      assert.equal((await readKind("thread")).agent_id, "@fixtures/secondary/probe");
      assert.deepEqual(await readKind("queued_handoff_settlement"), { target: "@fixtures/secondary/probe",
        sourceSince: oldStatus.since, claimId: result.tool_call_id });
      if (stop) {
        assert.deepEqual(await endpoint(id, "/stop", { ...owner, method: "POST" }), { status: 200, body: { status: "stopped" } });
        assert.equal(await readKind("user_stop_since"), oldStatus.since);
      }
    } finally { c.ws.close(1000); }
    await mf.dispose();
    mf = await start(dir, false, false, true);
    const recovered = await waitFor(id, state => state.status.state !== "running", { timeout: 8000, interval: 60 });
    assert.equal(recovered.status.state, "idle");
    assert.equal(recovered.status.reason, stop ? "aborted_by_user" : "forced_human_turn");
    assert.deepEqual(recovered.messages, saved, "existing committed result is untouched");
    assert.equal(await readKind("queued_tool_in_flight"), null);
    assert.equal(await readKind("queued_handoff_settlement"), null);
    await mf.dispose();
    mf = await start(dir, false, false, true);
    const resumed = await turn(id, "ordinary input after completed queued handoff", state =>
      state.status.state === "idle" && hasText("secondary-ok")(state));
    assert.deepEqual(resumed.messages.filter(m => m.tool_call_id === result.tool_call_id), [result]);
    assert.equal(resumed.messages.filter(m => m.content === "recorded-in-secondary").length, 1);
    assert.equal(await readKind("queued_handoff_settlement"), null);
  }
  // An ordinary completed source execution must retire its own settlement
  // receipt, not carry it into the target's next generation.
  const normal = await make();
  const ordinary = await turn(normal, "queue-handoff-foreign", state =>
    state.status.state === "idle" && hasText("Handed off to probe.")(state));
  const db = await mf.unsafeGetDurableObjectStorage("standard", "StandardTree", { name: JSON.stringify([normal.tenant, normal.tree]) });
  const [record] = await db.exec("SELECT payload FROM sa_documents WHERE id=? AND kind='queued_handoff_settlement'", normal.thread);
  assert.equal(JSON.parse(record.payload), null);
  assert.equal(ordinary.status.reason, "forced_human_turn");
});

test("direct handoff activates namespaced parent hooks before ownership changes", async () => {
  const parent = await make("handoff_only");
  const isSnapshot = message => message.content?.startsWith('{"fixture":"handoff"');
  const first = await turn(parent, "inspect only", body => body.status.state === "idle" && body.messages.some(isSnapshot));
  const result = JSON.parse(first.messages.find(isSnapshot).content);
  assert.deepEqual(result, { fixture: "handoff", system: "handoff system / foreign-before / parent-base / foreign-hook-verified",
    tools: [result.tools[0], "record"], thread: parent.thread });
  assert.match(result.tools[0], /^packed_probe_[a-f0-9]{16}$/);
  assert.equal(first.children.length, 0);

  await mf.dispose();
  mf = await start(dir);
  await turn(parent, "transfer now", body => body.status.state === "idle" && hasText("Handed off to probe")(body));
  const resumed = await turn(parent, "continue after ownership transfer", hasText("secondary-ok"));
  assert(hasText("recorded-in-secondary")(resumed));
  assert.equal(resumed.children.length, 0);

  const mismatch = await make("handoff_wrong_surface");
  const other = await endpoint(mismatch, "/messages", { token: "fixture-owner", method: "POST",
    data: { content: "inspect on side B", role: "assistant" } });
  assert.equal(other.status, 202, JSON.stringify(other));
  const blocked = await waitFor(mismatch, body => body.status.state === "idle" && body.messages.some(isSnapshot));
  const opposite = JSON.parse(blocked.messages.find(isSnapshot).content);
  assert.deepEqual(opposite, { fixture: "handoff", system: "handoff system / parent-base", tools: ["record"], thread: mismatch.thread });
});

test("handoff delivers validated text and same-thread attachments on both orientations", async () => {
  const receive = message => message.content?.startsWith('{"fixture":"handoff-target"');
  const observed = state => state.messages.some(receive) && state.status.state === "idle";
  const owner = { token: "fixture-owner", method: "POST" };
  const id = await make("handoff_only");
  assert.equal((await endpoint(id, "/test/subprompt", owner)).status, 200);
  const a = await turn(id, "transfer with files", observed);
  const target = JSON.parse(a.messages.find(receive).content);
  assert.equal(target.thread, id.thread);
  assert.equal(target.agent, "@fixtures/secondary/probe");
  assert.equal(a.children.length, 0);
  assert(!a.messages.some(m => m.role === "tool" && m.name === "record"), "later calls from the old owner's batch do not run");
  assert.deepEqual(target.input, { role: "user", content: [
    { type: "text", text: "Handoff: accepted" },
    { type: "image", data: "AgD/", mediaType: "image/png" },
    { type: "text", text: "[file: receipt.pdf]" },
    { type: "image", data: "AP8D", mediaType: "image/png" },
  ] });
  assert(target.history.includes("user"), "the original conversation remains in context");
  const input = a.messages.find(m => m.content === "Handoff: accepted");
  assert.equal(input.role, "user");
  assert.deepEqual(input.attachments.map(x => x.path), ["/two.png", "/docs/receipt.pdf", "/one.png"]);
  assert(a.messages.findIndex(m => m.content === "Handed off to probe.") < a.messages.indexOf(input));
  await mf.dispose();
  mf = await start(dir);
  const restarted = (await post("/threads/status", id)).body;
  assert.deepEqual(restarted.messages.filter(m => m.metadata?.handoff_input), [input]);

  const fileOnly = await make("handoff_only");
  assert.equal((await endpoint(fileOnly, "/test/subprompt", owner)).status, 200);
  const fileResult = await turn(fileOnly, "transfer attachment only", observed);
  assert.deepEqual(JSON.parse(fileResult.messages.find(receive).content).input,
    { role: "user", content: [{ type: "image", data: "AP8D", mediaType: "image/png" }] });

  const other = await make("handoff_reverse");
  const accepted = await endpoint(other, "/messages", { ...owner, data: { role: "assistant", content: "transfer reverse" } });
  assert.equal(accepted.status, 202, JSON.stringify(accepted));
  const b = await waitFor(other, observed);
  const opposite = b.messages.find(receive);
  assert.equal(opposite.role, "user", "target is on side B");
  const reverse = JSON.parse(opposite.content);
  assert.equal(reverse.thread, other.thread);
  assert.equal(reverse.agent, "@fixtures/secondary/probe_b");
  assert.deepEqual(reverse.input, { role: "user", content: "Handoff: reverse" });
  assert.equal(b.messages.find(m => m.content === "Handoff: reverse").role, "assistant");
});

test("nested same-thread handoff transfers validated input and fences every source prompt", async () => {
  const receive = message => message.content?.startsWith('{"fixture":"handoff-target"');
  const auth = { token: "fixture-owner" };
  const id = await make("handoff_nested");
  const other = await make("handoff_nested");
  assert.equal((await endpoint(id, "/test/subprompt", { ...auth, method: "POST" })).status, 200);
  assert.equal((await endpoint(other, "/test/subprompt?foreign", { ...auth, method: "POST" })).status, 200);
  const completed = command => body => body.status.state === "idle" && hasText(command)(body);
  const success = await turn(id, "nested transfer files", completed("nested transfer files"));
  const target = JSON.parse(success.messages.find(receive)?.content ?? "null");
  assert(target, JSON.stringify(success.messages));
  assert.equal(target.thread, id.thread);
  assert.equal(target.agent, "@fixtures/secondary/probe");
  assert.equal(success.children.length, 0);
  assert.deepEqual(target.input, { role: "user", content: [
    { type: "text", text: "Handoff: nested" },
    { type: "image", data: "AgD/", mediaType: "image/png" },
    { type: "text", text: "[file: receipt.pdf]" },
    { type: "image", data: "AP8D", mediaType: "image/png" },
  ] });
  assert(!success.messages.some(m => m.role === "tool" && m.name === "record"));
  const inputs = success.messages.filter(m => m.metadata?.handoff_input);
  assert.equal(inputs.length, 1);
  assert.deepEqual(inputs[0].attachments.map(x => x.path), ["/two.png", "/docs/receipt.pdf", "/one.png"]);
  const trace = await endpoint(id, "/test/nested-handoff", auth);
  assert.equal(trace.status, 200, JSON.stringify(trace));
  assert.deepEqual(trace.body, { agent: "@fixtures/secondary/probe", calls: ["root", "relay", "leaf"], staleTool: false });

  const rejected = await make("handoff_nested");
  assert.equal((await endpoint(rejected, "/test/subprompt", { ...auth, method: "POST" })).status, 200);
  const failure = await turn(rejected, "nested transfer foreign", completed("nested transfer foreign"));
  assert(failure.messages.some(m => m.role === "tool" && m.content?.includes("not a thread file")));
  assert(!failure.messages.some(m => m.metadata?.handoff_input || receive(m)));
  const failureTrace = await endpoint(rejected, "/test/nested-handoff", auth);
  assert.deepEqual(failureTrace.body, { agent: "ohagent-standard-fixture/handoff_nested",
    calls: ["root", "relay", "leaf", "leaf", "relay", "root"], staleTool: false });

  await mf.dispose();
  mf = await start(dir);
  const restarted = (await post("/threads/status", id)).body;
  assert.deepEqual(restarted.messages.filter(m => m.metadata?.handoff_input), inputs);
  assert.deepEqual((await endpoint(id, "/test/nested-handoff", auth)).body, trace.body);
  assert.deepEqual((await endpoint(rejected, "/test/nested-handoff", auth)).body, failureTrace.body);
});

test("workerd recovers a committed handoff before the source result and target dispatch", { timeout: 25000 }, async () => {
  await mf.dispose();
  mf = await start(dir, false, true);
  const id = await make("handoff_only");
  const owner = { token: "fixture-owner" };
  assert.equal((await endpoint(id, "/test/subprompt", { ...owner, method: "POST" })).status, 200);
  const conn = connect(await upgrade(id, "", owner));
  const content = "transfer with files";
  let mid, callMessage;
  const targetReply = m => m.content?.startsWith('{"fixture":"handoff-target"');
  try {
    assert.equal((await post("/threads/message", { ...id, content })).status, 202);
    const paused = await frameUntil(conn, f => f.type === "event" && f.eventType === "fixture_after_handoff_commit");
    mid = paused.data.messageId;
    const persisted = (await post("/threads/status", id)).body;
    assert.equal(persisted.status.state, "running");
    assert(persisted.messages.every(m => !m.metadata?.handoff_input && !targetReply(m)));
    callMessage = persisted.messages.find(m => m.tool_calls);
    const calls = JSON.parse(callMessage.tool_calls);
    const sourceCall = calls[0];
    assert.match(sourceCall.function.name, /^packed_probe_[a-f0-9]{16}$/);
    assert.deepEqual(calls.map(call => call.function.name), [sourceCall.function.name, "record"]);
    assert.equal(persisted.messages.some(m => m.role === "tool"), false);

    const name = JSON.stringify([id.tenant, id.tree]);
    const db = await mf.unsafeGetDurableObjectStorage("standard", "StandardTree", { name });
    const rows = new Map((await db.exec(
      "SELECT kind,payload FROM sa_documents WHERE id=? AND kind IN ('thread','queue')", id.thread,
    )).map(row => [row.kind, JSON.parse(row.payload)]));
    assert.equal(rows.get("thread").agent_id, "@fixtures/secondary/probe");
    assert.deepEqual(rows.get("thread").arguments, {
      question: "Handoff: accepted", paths: ["/two.png", "/docs/receipt.pdf", "/one.png"],
    });
    assert.deepEqual(rows.get("queue").map(q => [q.id, q.side, q.content]), [[mid, "a", "Handoff: accepted"]]);
    // A long-running turn must keep a wake even after the first watchdog
    // alarm is consumed. Storage inspection and status reads do not kick it.
    const tree = (await mf.getDurableObjectNamespace("STANDARD_TREES", "standard")).getByName(name);
    const first = await tree.fixtureAlarmTime();
    assert(Number.isSafeInteger(first), "first fallback alarm is scheduled");
    let renewed;
    do {
      await sleep(50);
      renewed = await tree.fixtureAlarmTime();
    } while (!(renewed > first) && Date.now() < first + 2000);
    assert(renewed > first, "alarm re-armed while the source turn was still paused");
    const stillPaused = (await post("/threads/status", id)).body;
    assert.equal(stillPaused.status.since, persisted.status.since, "watchdog does not start a second execution");
    assert.deepEqual(stillPaused.messages, persisted.messages);
  } finally { conn.ws.close(1000); }

  await mf.dispose();
  mf = await start(dir);
  // Only observe the non-kicking status route. The renewed alarm must wake
  // the new process without a new client or endpoint turn.
  const recovered = await waitFor(id, state => state.status.state === "idle" && state.messages.some(targetReply),
    { timeout: 6500, interval: 80 });
  assert.deepEqual(recovered.children, []);
  const persistedInput = recovered.messages.filter(m => m.metadata?.handoff_input);
  assert.deepEqual(persistedInput.map(m => [m.id, m.role, m.content]), [[mid, "user", "Handoff: accepted"]]);
  assert.deepEqual(recovered.messages.filter(m => m.tool_calls).map(m => m.id), [callMessage.id]);
  assert.equal(recovered.messages.filter(m => m.role === "tool").length, 0,
    "do not replay the old calls or fabricate a missing source result");
  const target = recovered.messages.filter(targetReply);
  assert.equal(target.length, 1);
  assert.deepEqual(JSON.parse(target[0].content).input, { role: "user", content: [
    { type: "text", text: "Handoff: accepted" },
    { type: "image", data: "AgD/", mediaType: "image/png" },
    { type: "text", text: "[file: receipt.pdf]" },
    { type: "image", data: "AP8D", mediaType: "image/png" },
  ] });
  assert.equal(JSON.parse(target[0].content).agent, "@fixtures/secondary/probe");
  assert.equal(JSON.parse(target[0].content).thread, id.thread);

  await mf.dispose();
  mf = await start(dir);
  const again = await turn(id, "ordinary input after recovery", s =>
    s.status.state === "idle" && hasText("secondary-ok")(s));
  assert.deepEqual(again.messages.filter(m => m.metadata?.handoff_input), persistedInput);
  assert.deepEqual(again.messages.filter(targetReply), target);
  assert.deepEqual(again.messages.filter(m => m.role === "tool" && m.name === "record").map(m => m.content),
    ["recorded-in-secondary"]);
});

test("rejected handoff inputs leave ownership and the input queue unchanged", async () => {
  const id = await make("handoff_only");
  const foreign = await make("handoff_only");
  const auth = { token: "fixture-owner", method: "POST" };
  assert.equal((await endpoint(id, "/test/subprompt", auth)).status, 200);
  assert.equal((await endpoint(foreign, "/test/subprompt?foreign", auth)).status, 200);
  const cases = [
    ["transfer invalid schema", /Invalid arguments: question/],
    ["transfer foreign file", /not a thread file/],
    ["transfer directory", /not a thread file/],
    ["transfer remote URL", /invalid path/],
    ["transfer rollback", /Injected handoff transaction failure/],
  ];
  for (const [command, error] of cases) {
    const done = await turn(id, command, body => body.status.state === "idle" &&
      body.messages.some(m => m.role === "user" && m.content === command));
    assert.match(done.messages.filter(m => m.role === "tool").at(-1)?.content ?? "", error);
    assert.equal(done.messages.filter(m => m.metadata?.handoff_input).length, 0);
    assert.equal(done.messages.some(m => m.content?.startsWith("Handed off to ")), false);
  }
  await mf.dispose();
  mf = await start(dir);
  const back = await turn(id, "still source", body => body.status.state === "idle" &&
    body.messages.at(-1)?.content?.startsWith('{"fixture":"handoff"'));
  assert.equal(JSON.parse(back.messages.at(-1).content).thread, id.thread);
});

async function endpoint(id, path, { token, method = "GET", data, headers = {} } = {}) {
  const request = await mf.dispatchFetch("http://runtime/standard/threads/" +
    (id.thread ? id.thread + path : path), {
    method,
    headers: {
      "x-fixture-tree": id.tree,
      "x-fixture-tenant": id.tenant,
      ...(token ? { authorization: "Bearer " + token } : {}),
      ...headers,
    },
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  });
  return { status: request.status, body: await request.json() };
}

test("packed endpoint auth resolves public callers and gates authenticated handlers", async () => {
  const id = await make("handler_probe");
  const anonymous = await endpoint(id, "/", { token: "wrong", headers: { "x-caller": "owner" } });
  assert.equal(anonymous.status, 200);
  assert.deepEqual(anonymous.body, { id: id.thread, auth: { caller: null, threadAccess: false }, execution: null });
  const denied = await endpoint(id, "/", { token: "fixture-visitor" });
  assert.deepEqual(denied.body.auth, { caller: { id: "visitor", username: "visitor", role: "fixture" }, threadAccess: false });
  const allowed = await endpoint(id, "/", { token: "fixture-owner" });
  assert.equal(allowed.body.auth.threadAccess, true);
  assert.equal(allowed.body.auth.caller.id, "owner");
  assert.equal(allowed.body.auth.caller.credential, undefined);
  assert.equal((await endpoint(id, "/files/current")).status, 401);
  assert.equal((await endpoint(id, "/files/current", { token: "fixture-visitor" })).status, 403);
  const deniedWrite = await endpoint(id, "/admin/sync", { token: "fixture-visitor", method: "POST", data: { forbidden: true } });
  assert.equal(deniedWrite.status, 403);
  assert.deepEqual((await endpoint(id, "/admin/payload", { token: "fixture-owner" })).body, { payload: null });
  const own = await endpoint(id, "/files/current", { token: "fixture-owner" });
  assert.equal(own.status, 200);
  assert.equal(own.body.route, "static");
  const otherTenant = await endpoint({ ...id, tenant: "tenant-2" }, "/", { token: "fixture-owner" });
  assert.equal(otherTenant.status, 404);
  assert.equal(otherTenant.body.error.code, "thread_not_found");
});

test("packed endpoint precedence, method suffixes, parameters, and standard errors", async () => {
  const id = await make();
  const auth = { token: "fixture-owner" };
  assert.deepEqual((await endpoint(id, "/files/%67reen", auth)).body, { route: "dynamic", value: "green" });
  assert.deepEqual((await endpoint(id, "/files/green/blue", auth)).body, { route: "catch-all", value: "green/blue" });
  assert.deepEqual((await endpoint(id, "/files/", auth)).body, { route: "catch-all", value: "" });
  assert.equal((await endpoint(id, "/files/a%2Fb", auth)).status, 404);
  assert.equal((await endpoint(id, "/files/%ZZ", auth)).status, 404);
  const miss = await endpoint(id, "/admin/sync", auth); // wrong method
  assert.equal(miss.status, 404);
  assert.deepEqual(Object.keys(miss.body.error).sort(), ["code", "message"]);
  const noId = await endpoint({ tenant: id.tenant, tree: id.tree }, "", auth);
  assert.equal(noId.status, 400);
  assert.equal(noId.body.error.code, "missing_thread_id");
  const controller = await endpoint(id, "/controller", { ...auth, method: "PATCH" });
  assert.deepEqual(controller.body, { caller: { id: "owner", username: "owner", role: "fixture" }, env: {} });
  const foreign = await endpoint(id, "/foreign", auth);
  assert.deepEqual(foreign.body, { model: "secondary-model", thread: id.thread });
});

test("packed handlers receive the original request and at-rest state during an active turn", async () => {
  const id = await make("handler_probe");
  assert.equal((await post("/threads/message", { ...id, content: "active-endpoint-probe" })).status, 202);
  await waitFor(id, state => state.status.state === "running");
  const result = await endpoint(id, "/admin/sync?case=in-flight", {
    token: "fixture-owner", method: "POST", data: { value: 17 },
  });
  assert.equal(result.status, 200, JSON.stringify(result));
  assert.equal(result.body.started, true);
  assert.equal(result.body.atRest, true);
  assert.equal(result.body.code.status, "success");
  assert.equal(result.body.code.value ?? result.body.code.result, 42);
  assert.equal(result.body.query, "?case=in-flight");
  assert.deepEqual(result.body.body, { value: 17 });
  await waitFor(id, hasText("handler:active-endpoint-probe"));
  await mf.dispose();
  mf = await start(dir);
  const restored = await endpoint(id, "/admin/payload", { token: "fixture-owner" });
  assert.deepEqual(restored.body, { payload: { value: 17 } });
});

test("client HTTP slice authorizes and reads filtered message pages in chronological order", async () => {
  const id = await make("handler_probe");
  const owner = { token: "fixture-owner" };
  await turn(id, "ordinary", hasText("handler:ordinary"));
  await turn(id, "silent-reply", hasText("handler:silent-reply"));
  assert.equal((await endpoint(id, "/messages")).status, 401);
  assert.equal((await endpoint(id, "/messages", { token: "fixture-visitor" })).status, 403);
  const recent = await endpoint(id, "/messages?limit=2", owner);
  assert.equal(recent.status, 200);
  assert.equal(recent.body.total, 3);
  assert.equal(recent.body.hasMore, true);
  assert.deepEqual(recent.body.messages.map(m => m.content), ["handler:ordinary", "silent-reply"]);
  const all = await endpoint(id, "/messages?includeSilent=true&order=asc", owner);
  assert.equal(all.body.total, 4);
  assert.equal(all.body.hasMore, false);
  assert.equal(all.body.messages.at(-1).silent, true);
  assert.equal(all.body.messages[0].attachments, null);
  const oldest = await endpoint(id, "/messages?offset=2&limit=2", owner);
  assert.deepEqual(oldest.body.messages.map(m => m.content), ["ordinary"]);
  assert.equal(oldest.body.hasMore, false);
  assert.equal((await endpoint(id, "/messages?offset=-1", owner)).status, 400);
});

test("client HTTP slice durably accepts files and messages, keeps IDs, and sends safe MIME headers", async () => {
  const id = await make("handler_probe");
  const owner = { token: "fixture-owner" };
  const submit = { ...owner, method: "POST" };
  const valid = { name: "test %.html", data: btoa("fixture html"), mimeType: "text/html; charset=utf-8" };
  const malformed = await endpoint(id, "/messages", { ...submit, data: { role: "user", attachments: [
    valid, { name: "bad.txt", mimeType: "text/plain", data: "%%%" },
  ] } });
  assert.equal(malformed.status, 400);
  assert.equal(malformed.body.error.code, "invalid_attachment_data");
  assert.equal((await endpoint(id, "/messages", owner)).body.total, 0);
  assert.equal((await endpoint(id, "/messages", { ...submit, data: { role: "user", content: "  " } })).status, 400);
  const accepted = await endpoint(id, "/messages", { ...submit, data: { role: "system", attachments: [valid] } });
  assert.equal(accepted.status, 202, JSON.stringify(accepted));
  assert.equal(accepted.body.status, "queued");
  await waitFor(id, state => state.messages.some(m => m.id === accepted.body.messageId));
  await mf.dispose();
  mf = await start(dir);
  const page = await endpoint(id, "/messages", owner);
  const persisted = page.body.messages.find(m => m.id === accepted.body.messageId);
  assert.equal(persisted.role, "system");
  assert.equal(persisted.attachments[0].name, valid.name);
  const url = "http://runtime/standard/threads/" + id.thread + "/fs" + persisted.attachments[0].path.split("/").map(encodeURIComponent).join("/");
  const headers = { authorization: "Bearer fixture-owner", "x-fixture-tree": id.tree };
  const file = await mf.dispatchFetch(url, { headers });
  assert.equal(file.status, 200);
  assert.equal(file.headers.get("content-type"), valid.mimeType);
  assert.equal(file.headers.get("content-disposition"), "attachment");
  assert.equal(file.headers.get("x-content-type-options"), "nosniff");
  assert.equal(await file.text(), "fixture html");
  const foreign = await mf.dispatchFetch(url, { headers: { ...headers, authorization: "Bearer fixture-visitor" } });
  assert.equal(foreign.status, 403);
  await foreign.body.cancel();
  assert.equal((await endpoint(id, "/fs/missing", owner)).status, 404);
  assert.equal((await endpoint(id, "/messages/" + persisted.id, { ...owner, method: "DELETE" })).status, 200);
  assert.equal((await endpoint(id, "/messages/" + persisted.id, { ...owner, method: "DELETE" })).status, 404);
  assert.equal((await post("/threads/terminate", id)).status, 200);
  assert.equal((await endpoint(id, "/messages", { ...submit, data: { role: "user", content: "late" } })).status, 423);
  assert.equal((await endpoint(id, "/messages", owner)).status, 200);
});

test("client HTTP deletion cascades from an assistant tool call to its results", async () => {
  const id = await make();
  await turn(id, "record", hasText("fixture-ok"));
  const owner = { token: "fixture-owner" };
  const page = await endpoint(id, "/messages?depth=5&includeSilent=true", owner);
  const ownerMessage = page.body.messages.find(m => m.role === "assistant" && m.tool_calls);
  assert(ownerMessage, JSON.stringify(page.body));
  assert(page.body.messages.some(m => m.role === "tool"));
  assert.equal((await endpoint(id, "/messages/" + ownerMessage.id, { ...owner, method: "DELETE" })).status, 200);
  const after = await endpoint(id, "/messages?depth=5&includeSilent=true", owner);
  assert(!after.body.messages.some(m => m.id === ownerMessage.id || m.role === "tool"));
});

test("message deletion follows nested lineage without deleting unrelated reused tool IDs", async () => {
  const id = await make("subprompt_probe"), owner = { token: "fixture-owner" };
  assert.equal((await endpoint(id, "/test/subprompt", { ...owner, method: "POST" })).status, 200);
  for (const [index, question] of ["delete trace one", "delete trace two"].entries()) {
    await turn(id, JSON.stringify({ name: "subprompt_relay", question }),
      s => s.status.state === "idle" && s.messages.filter(m => m.depth === 0 && m.content === "fixture done").length === index + 1);
  }
  const read = () => endpoint(id, "/messages?depth=5&includeSilent=true", owner);
  const initial = (await read()).body.messages;
  const roots = initial.filter(m => m.depth === 0 && m.tool_calls?.includes("fixture-reused-id"));
  const nested = roots.map(root => initial.find(m => m.parent_id === root.id && m.tool_calls?.includes("fixture-reused-id")));
  assert.equal(roots.length, 2);
  assert(nested.every(Boolean));
  const results = initial.filter(m => m.role === "tool" && m.tool_call_id === "fixture-reused-id");
  assert.equal(results.length, 4);
  const childRows = initial.filter(m => m.parent_id === nested[0].id);
  assert.equal(childRows.length, 2);
  const innerResult = results.find(m => m.depth === 1 && m.parent_id === roots[0].id);
  assert(innerResult);
  const remove = (mid, token = owner.token) => endpoint(id, "/messages/" + mid, { token, method: "DELETE" });
  assert.equal((await remove(nested[0].id, "fixture-visitor")).status, 403);
  assert.deepEqual((await read()).body.messages, initial);
  assert.equal((await remove(nested[0].id)).status, 500);
  assert.deepEqual((await read()).body.messages, initial, "failed deletion leaves all records intact");
  assert.deepEqual(await remove(nested[0].id), { status: 200, body: { success: true } });
  const deleted = new Set([nested[0].id, innerResult.id, ...childRows.map(m => m.id)]);
  const afterNested = initial.filter(m => !deleted.has(m.id));
  assert.deepEqual((await read()).body.messages, afterNested);
  assert.equal((await remove(nested[0].id)).status, 404);
  await mf.dispose();
  mf = await start(dir);
  assert.deepEqual((await read()).body.messages, afterNested);
  const rootResult = results.find(m => m.depth === 0 && m.content.includes("delete trace one"));
  assert(rootResult);
  assert.deepEqual(await remove(roots[0].id), { status: 200, body: { success: true } });
  const afterRoot = afterNested.filter(m => m.id !== roots[0].id && m.id !== rootResult.id && m.parent_id !== roots[0].id);
  assert.deepEqual((await read()).body.messages, afterRoot);
  await mf.dispose();
  mf = await start(dir);
  assert.deepEqual((await read()).body.messages, afterRoot);
  // A full second root cascade also removes its intact grandchild trace.
  const secondRootResult = results.find(m => m.depth === 0 && m.content.includes("delete trace two"));
  assert(secondRootResult);
  const secondDeleted = new Set([roots[1].id, secondRootResult.id, nested[1].id,
    ...afterRoot.filter(m => m.parent_id === roots[1].id || m.parent_id === nested[1].id).map(m => m.id)]);
  assert.equal((await remove(roots[1].id)).status, 200);
  assert.deepEqual((await read()).body.messages, afterRoot.filter(m => !secondDeleted.has(m.id)));
  const file = await mf.dispatchFetch("http://runtime/standard/threads/" + id.thread + "/fs/one.png", {
    headers: { authorization: "Bearer " + owner.token, "x-fixture-tree": id.tree, "x-fixture-tenant": id.tenant },
  });
  assert.equal(file.status, 200, "message deletion does not unlink shared files");
  assert.deepEqual(new Uint8Array(await file.arrayBuffer()), Uint8Array.of(0, 255, 3));
});

async function streamTicket(pathname, token = "fixture-owner") {
  return mf.dispatchFetch("http://runtime/standard/auth/websocket-ticket", {
    method: "POST", headers: { authorization: "Bearer " + token }, body: JSON.stringify({ pathname }),
  });
}

function streamPath(id) { return "/standard/threads/" + id.thread + "/stream"; }

async function upgrade(id, query = "", options = {}) {
  const { token, upgradeHeader = "websocket" } = options;
  return mf.dispatchFetch("http://runtime" + streamPath(id) + query, {
    headers: {
      "x-fixture-tree": id.tree, "x-fixture-tenant": id.tenant,
      ...(token ? { authorization: "Bearer " + token } : {}),
      ...(upgradeHeader ? { upgrade: upgradeHeader } : {}),
    },
  });
}

function connect(response) {
  assert.equal(response.status, 101);
  const ws = response.webSocket;
  const frames = [];
  ws.addEventListener("message", event => {
    frames.push(event.data === "stream_pong" ? event.data : JSON.parse(event.data));
  });
  ws.accept();
  return { ws, frames };
}

async function frameUntil(connection, test, timeout = 3500) {
  const stop = Date.now() + timeout;
  while (Date.now() < stop) {
    const found = connection.frames.find(test);
    if (found) return found;
    await sleep(12);
  }
  assert.fail(JSON.stringify(connection.frames));
}

test("stream tickets are exact-path, authenticated, single-use and durable", async () => {
  const id = await make("handler_probe"), wrongThread = await make("handler_probe");
  for (const path of ["/elsewhere", "/standard//threads", "/standard/./test", "/standard/%2E", "/standard/%2f", streamPath(id) + "?x=1", streamPath(id) + "/", streamPath(id) + "#x"]) {
    const bad = await streamTicket(path);
    assert.equal(bad.status, 400, path);
    assert.equal((await bad.json()).error.code, "invalid_ticket_path");
  }
  const rejected = await streamTicket(streamPath(id), "wrong");
  assert.equal(rejected.status, 401);
  assert.equal((await rejected.json()).error.code, "unauthenticated");
  const issued = await streamTicket(streamPath(id));
  assert.equal(issued.status, 200);
  assert.equal(issued.headers.get("cache-control"), "no-store");
  const { ticket, expires_in } = await issued.json();
  assert(expires_in > 0 && expires_in <= 60);
  assert.equal((await endpoint(id, "/messages", { token: ticket })).status, 401);

  const query = "?ticket=" + ticket;
  const wrong = await upgrade(wrongThread, query);
  assert.equal(wrong.status, 401);
  assert.equal((await wrong.json()).error.code, "unauthenticated");
  const notUpgrade = await upgrade(id, query, { upgradeHeader: null });
  assert.equal(notUpgrade.status, 400);
  assert.equal((await notUpgrade.json()).error.code, "websocket_required");

  await mf.dispose();
  mf = await start(dir);
  const concurrent = await Promise.all([upgrade(id, query), upgrade(id, query)]);
  assert.deepEqual(concurrent.map(r => r.status).sort(), [101, 401]);
  const conn = connect(concurrent.find(r => r.status === 101));
  try {
    await frameUntil(conn, f => f.type === "thread_status");
    assert.equal(conn.frames[0].status.state, "idle");
  } finally { conn.ws.close(1000); }
  const refused = await upgrade(id, query, { token: "fixture-owner" });
  assert.equal(refused.status, 401, "a supplied invalid ticket cannot fall back to bearer authentication");
  const denied = await upgrade(id, "", { token: "fixture-visitor" });
  assert.equal(denied.status, 403);
  const otherTenant = await upgrade({ ...id, tenant: "tenant-2" }, "", { token: "fixture-owner" });
  assert.equal(otherTenant.status, 403);
});

test("stream ticket expiry and original caller survive authority restart", async () => {
  await mf.dispose();
  mf = await start(dir, false, false, true);
  const id = await make("handler_probe");
  const before = Date.now();
  const issued = await streamTicket(streamPath(id));
  assert.equal(issued.status, 200);
  const { ticket, expires_in } = await issued.json();
  const after = Date.now();
  const name = "ohagent.standard.stream-ticket-authority.v1";
  const db = await mf.unsafeGetDurableObjectStorage("standard", "StandardTree", { name });
  const hash = createHash("sha256").update(ticket).digest("hex");
  const [row] = await db.exec("SELECT token,path,expires,caller FROM sa_stream_tickets WHERE token=?", hash);
  assert.equal(row.token, hash);
  assert.equal(row.path, streamPath(id));
  assert.equal(expires_in, 45);
  assert(row.expires >= before + expires_in * 1000 && row.expires <= after + expires_in * 1000);
  assert.equal(JSON.parse(row.caller).id, "owner");
  // Advance only this durable fixture's expiry boundary, rather than a
  // wall-clock sleep in every CI run. The HTTP redemption still uses real time.
  await db.exec("UPDATE sa_stream_tickets SET expires=? WHERE token=?", Date.now() - 1, hash);
  await mf.dispose();
  mf = await start(dir);
  const expired = await upgrade(id, "?ticket=" + ticket, { token: "fixture-owner" });
  assert.equal(expired.status, 401);
  assert.equal((await expired.json()).error.code, "unauthenticated");
  const visitor = await (await streamTicket(streamPath(id), "fixture-visitor")).json();
  const denied = await upgrade(id, "?ticket=" + visitor.ticket, { token: "fixture-owner" });
  assert.equal(denied.status, 403, "a ticket cannot inherit the bearer caller's permissions");
  await denied.json();
  const fresh = await (await streamTicket(streamPath(id))).json();
  const c = connect(await upgrade(id, "?ticket=" + fresh.ticket, { token: "fixture-visitor" }));
  try { assert.equal((await frameUntil(c, f => f.type === "thread_status")).status.state, "idle"); }
  finally { c.ws.close(1000); }
});

test("stream depth and silent filters match HTTP history without filtering status or events", async () => {
  const id = await make("handler_probe"), owner = { token: "fixture-owner" };
  const specs = ["", "?depth=1", "?depth=1&includeSilent=true", "?depth=2&includeSilent=true"];
  const clients = [];
  try {
    for (const query of specs) clients.push(connect(await upgrade(id, query, owner)));
    for (const c of clients) await frameUntil(c, f => f.type === "thread_status");
    const result = await turn(id, "depth-filter-fixture", s => s.status.state === "idle" && hasText("handler:depth-filter-fixture")(s));
    const expected = [[], ["depth-fixture:1:visible"], ["depth-fixture:1:visible", "depth-fixture:1:silent"],
      ["depth-fixture:1:visible", "depth-fixture:1:silent", "depth-fixture:2:visible", "depth-fixture:2:silent"]];
    assert.equal(result.messages.filter(m => m.depth > 0).length, 4);
    for (const [index, c] of clients.entries()) {
      await frameUntil(c, f => f.type === "message_data" && f.data.content === "handler:depth-filter-fixture");
      const event = await frameUntil(c, f => f.type === "event" && f.eventType === "depth-fixture");
      assert.deepEqual(event.data, { completed: true });
      assert(c.frames.some(f => f.type === "thread_status" && f.status.state === "running"));
      const history = await endpoint(id, "/messages" + specs[index], owner);
      assert.equal(history.status, 200);
      const records = c.frames.filter(f => f.type === "message_data" && f.depth > 0);
      assert.deepEqual(records.map(f => f.data.content), expected[index]);
      assert.deepEqual(history.body.messages.filter(m => m.depth > 0).map(m => m.content), expected[index]);
      for (const frame of records) {
        assert.equal(frame.depth, frame.data.depth);
        assert.equal(frame.message_id, frame.data.id);
        assert.deepEqual(frame.data, history.body.messages.find(m => m.id === frame.message_id));
      }
    }
  } finally { for (const c of clients) c.ws.close(1000); }
  await mf.dispose();
  mf = await start(dir);
  const persisted = await endpoint(id, "/messages?depth=2&includeSilent=true", owner);
  assert.equal(persisted.body.messages.filter(m => m.depth > 0).length, 4);
  const c = connect(await upgrade(id, "?depth=2&includeSilent=true", owner));
  try {
    await frameUntil(c, f => f.type === "thread_status");
    c.ws.send("stream_ping");
    await frameUntil(c, f => f === "stream_pong");
    assert.deepEqual(c.frames.map(f => f.type ?? f), ["thread_status", "stream_pong"], "no historical replay");
  } finally { c.ws.close(1000); }
});

test("stream emits first status, pending, settled, events and filtered message data with private heartbeat", async () => {
  const id = await make("handler_probe");
  const c1 = connect(await upgrade(id, "", { token: "fixture-owner" }));
  const c2 = connect(await upgrade(id, "?includeSilent=true&depth=1", { token: "fixture-owner" }));
  try {
    await frameUntil(c1, f => f.type === "thread_status");
    await frameUntil(c2, f => f.type === "thread_status");
    assert.equal(c1.frames[0].type, "thread_status");
    c1.ws.send("stream_ping");
    assert.equal(await frameUntil(c1, f => f === "stream_pong"), "stream_pong");
    assert(!c2.frames.includes("stream_pong"));
    const accepted = await endpoint(id, "/messages", {
      token: "fixture-owner", method: "POST", data: { role: "user", content: "silent-reply" },
    });
    const mid = accepted.body.messageId;
    assert.equal(accepted.status, 202);
    await frameUntil(c1, f => f.type === "event" && f.eventType === "mirror");
    const silent = await frameUntil(c2, f => f.type === "message_data" && f.data.content === "handler:silent-reply");
    assert.equal(silent.data.silent, true);
    for (const c of [c1, c2]) {
      const completed = await frameUntil(c, f => f.type === "message_data" && f.message_id === mid && f.data.status === "completed");
      const pending = c.frames.findIndex(f => f.type === "message_data" && f.message_id === mid && f.data.status === "pending");
      assert(pending >= 0 && pending < c.frames.indexOf(completed));
      assert.equal(c.frames[pending].data.id, mid);
      assert.equal(c.frames[pending].data.attachments, null);
      const event = await frameUntil(c, f => f.type === "event" && f.eventType === "mirror");
      assert.deepEqual(event.data, { fixture: true });
      assert(event.timestamp > 1000000000000 && event.timestamp < 10000000000000);
      assert(c.frames.some(f => f.type === "thread_status" && f.status.state === "running"));
      const persisted = await endpoint(id, "/messages", { token: "fixture-owner" });
      const updated = await frameUntil(c, f => f.type === "message_data" && f.message_id === mid && f.data.metadata.handler_delivered);
      assert.deepEqual(updated.data, persisted.body.messages.find(m => m.id === mid));
    }
    assert(!c1.frames.some(f => f.type === "message_data" && f.data.silent));
  } finally { c1.ws.close(1000); c2.ws.close(1000); }
});

test("ordered tool failures stay in the turn with committed and redacted results", async () => {
  const id = await make("tool_order_probe");
  const owner = { token: "fixture-owner" };
  const connection = connect(await upgrade(id, "", owner));
  const expected = [
    { id: "fixture-failure", name: "tool_order_throw", status: "error", content: "handled fixture exception: [redacted:TOOL_FIXTURE_SECRET]" },
    { id: "fixture-success", name: "tool_order_follow", status: "success", content: "handled fixture result: [redacted:TOOL_FIXTURE_SECRET]" },
  ];
  let results;
  try {
    const final = await turn(id, "run both tools", body =>
      hasText("fixture finished after both tools")(body) && body.status.state === "idle");
    results = final.messages.filter(row => row.role === "tool");
    const calls = JSON.parse(final.messages.find(row => row.tool_calls)?.tool_calls);
    assert.deepEqual(calls.map(call => call.id), expected.map(tool => tool.id));
    assert.deepEqual(results.map(row => ({ id: row.tool_call_id, name: row.name, status: row.tool_status, content: row.content })), expected);
    await frameUntil(connection, frame => frame.type === "message_data" && frame.data.content === "fixture finished after both tools");
    const done = connection.frames.filter(frame => frame.type === "event" && frame.eventType === "tool_call_done");
    assert.deepEqual(done.map(frame => frame.data), expected.map(({ id, name, status }) => ({ id, name, status })));
    done.forEach((frame, i) => {
      const committed = connection.frames.find(candidate => candidate.type === "message_data" && candidate.message_id === results[i].id);
      assert.equal(committed?.data.content, expected[i].content);
      assert(connection.frames.indexOf(committed) < connection.frames.indexOf(frame));
    });
    assert(!connection.frames.some(frame => frame.type === "thread_status" && frame.status.state === "failed"));
  } finally { connection.ws.close(1000); }

  await mf.dispose();
  mf = await start(dir);
  const reopened = await endpoint(id, "/messages", owner);
  for (const result of results) {
    const saved = reopened.body.messages.find(row => row.id === result.id);
    assert.equal(saved?.tool_call_id, result.tool_call_id);
    assert.equal(saved?.content, result.content);
  }
  const inspection = await endpoint(id, "/test/tool-order", owner);
  assert.equal(inspection.status, 200);
  assert.deepEqual(inspection.body, {
    trace: ["provider:calls",
      "start:fixture-failure", "execute:fixture-failure", "before:fixture-failure", "failure:fixture-failure", "done:fixture-failure:error",
      "start:fixture-success", "execute:fixture-success", "before:fixture-success", "success:fixture-success", "done:fixture-success:success",
      "provider:results"],
    provider: expected.map(({ id, name, content }) => ({ role: "tool", toolCallId: id, toolName: name, content })),
  });
});

test("model-invoked nested prompts retain parent message lineage and decoded depth records", async () => {
  const id = await make("subprompt_probe"), owner = { token: "fixture-owner" };
  assert.equal((await endpoint(id, "/test/subprompt", { ...owner, method: "POST" })).status, 200);
  const c0 = connect(await upgrade(id, "", owner));
  const c2 = connect(await upgrade(id, "?depth=2&includeSilent=true", owner));
  let records;
  try {
    const final = await turn(id, JSON.stringify({ name: "subprompt_relay", question: "  TRACE INPUT  " }),
      s => s.status.state === "idle" && s.messages.some(m => m.depth === 0 && m.content === "fixture done"));
    const rootCall = final.messages.find(m => m.depth === 0 && m.tool_calls?.includes("subprompt_relay"));
    const relayCall = final.messages.find(m => m.depth === 1 && m.tool_calls?.includes("subprompt_vision"));
    assert(rootCall && relayCall, "both actual calling messages must be persisted");
    records = final.messages.filter(m => m.depth > 0);
    assert.deepEqual(records.map(m => [m.depth, m.role, m.prompt]), [
      [1, "user", "subprompt_relay"], [1, "assistant", "subprompt_relay"],
      [2, "user", "subprompt_vision"], [2, "assistant", "subprompt_vision"],
      [1, "tool", "subprompt_relay"], [1, "assistant", "subprompt_relay"],
    ]);
    for (const m of records) assert.equal(m.parent_id, m.depth === 1 ? rootCall.id : relayCall.id);
    assert.equal(records[0].content, "trace input");
    assert.equal(records[2].content, "trace input");
    assert.deepEqual(records[2].attachments.map(a => [a.path, a.mimeType, a.size]), [["/one.png", "image/png", 3]]);
    assert.equal(records[3].content, "fixture read");
    assert.equal(records[3].reasoning_content, "fixture nested reasoning");
    assert.deepEqual(JSON.parse(records[3].reasoning_details), [{ type: "encrypted", id: "trace-detail", data: "fixture nested opaque" }]);
    assert.deepEqual(records.map(m => m.metadata.traceHook ?? null), [null, null, "subprompt_vision", "subprompt_vision", null, null]);
    const hookIds = await endpoint(id, "/test/nested-trace-ids", owner);
    assert.deepEqual(hookIds.body, [records[2].id, records[3].id]);
    assert.equal(records[4].tool_call_id, JSON.parse(relayCall.tool_calls)[0].id);
    assert.equal(records[4].tool_status, "success");
    for (const c of [c0, c2]) await frameUntil(c, f => f.type === "message_data" && f.depth === 0 && f.data.content === "fixture done");
    assert(!c0.frames.some(f => f.type === "message_data" && f.depth > 0));
    assert.deepEqual(c2.frames.filter(f => f.type === "message_data" && f.depth > 0 && f.data.status === "completed").map(f => f.message_id), records.map(m => m.id));
    const http = await endpoint(id, "/messages?depth=2&includeSilent=true", owner);
    for (const f of c2.frames.filter(f => f.type === "message_data" && f.depth > 0 && f.data.status === "completed"))
      assert.deepEqual(f.data, http.body.messages.find(m => m.id === f.message_id));
  } finally { c0.ws.close(1000); c2.ws.close(1000); }
  await mf.dispose();
  mf = await start(dir);
  const reopened = await post("/threads/status", id);
  assert.deepEqual(reopened.body.messages.filter(m => m.depth > 0), records);
});

test("nested provider chunks carry their durable depth and parent lineage", async () => {
  const id = await make("subprompt_probe"), owner = { token: "fixture-owner" };
  assert.equal((await endpoint(id, "/test/subprompt", { ...owner, method: "POST" })).status, 200);
  const clients = [];
  let record;
  try {
    for (const query of ["?reasoning=true", "?depth=1&reasoning=true", "?depth=2", "?depth=2&reasoning=true"])
      clients.push(connect(await upgrade(id, query, owner)));
    const [root, one, visible, reasoning] = clients;
    assert.equal((await endpoint(id, "/messages", { ...owner, method: "POST",
      data: { role: "user", content: JSON.stringify({ name: "subprompt_relay", question: "stream trace input" }) } })).status, 202);
    const first = await frameUntil(visible, f => f.type === "message_chunk" && f.depth === 2);
    assert.equal(first.chunk, "fixture ");
    const mid = first.message_id;
    const pending = visible.frames.find(f => f.type === "message_data" && f.message_id === mid);
    assert.equal(pending.data.status, "pending");
    assert.equal(pending.data.depth, 2);
    const before = await endpoint(id, "/messages?depth=2", owner);
    assert(!before.body.messages.some(m => m.id === mid), "first delta precedes final persistence");
    const parent = before.body.messages.find(m => m.id === pending.data.parent_id);
    assert.equal(parent.depth, 1);
    assert(parent.tool_calls.includes("subprompt_vision"));
    assert.equal((await endpoint(id, "/test/continue-stream", { ...owner, method: "POST" })).status, 200);
    for (const c of [visible, reasoning]) {
      const completed = await frameUntil(c, f => f.type === "message_data" && f.message_id === mid && f.data.status === "completed");
      assert.deepEqual(c.frames.filter(f => f.type === "message_chunk" && f.message_id === mid).map(f => f.chunk), ["fixture ", "read"]);
      assert.equal(completed.data.created_at, pending.data.created_at);
      assert.equal(completed.data.parent_id, parent.id);
      assert.equal(completed.data.reasoning_content, "fixture nested reasoning");
      assert.equal(completed.data.content, "fixture read");
      assert.equal(completed.data.metadata.traceHook, "subprompt_vision");
      record = completed.data;
    }
    assert.deepEqual(reasoning.frames.filter(f => f.type === "reasoning_chunk" && f.message_id === mid).map(f => f.chunk), ["fixture nested ", "reasoning"]);
    assert(!visible.frames.some(f => f.type === "reasoning_chunk"));
    for (const c of clients) await frameUntil(c, f => f.type === "message_data" && f.depth === 0 && f.data.content === "fixture done");
    assert(!root.frames.some(f => f.depth > 0));
    assert(!one.frames.some(f => f.depth > 1));
    const history = await endpoint(id, "/messages?depth=2", owner);
    assert.deepEqual(history.body.messages.filter(m => m.id === mid), [record]);
    assert.deepEqual(JSON.parse(record.reasoning_details), [{ type: "encrypted", id: "trace-detail", data: "fixture nested opaque" }]);
    assert.equal((await endpoint(id, "/test/subprompt", owner)).body.length, 1);
  } finally { for (const c of clients) c.ws.close(1000); }
  await mf.dispose();
  mf = await start(dir);
  const reopened = await endpoint(id, "/messages?depth=2", owner);
  assert.deepEqual(reopened.body.messages.filter(m => m.id === record.id), [record]);
});

test("active message deletion fences the deleted nested stream and its late results", async () => {
  const owner = { token: "fixture-owner" };
  for (const root of [true, false]) {
    const id = await make("subprompt_probe");
    assert.equal((await endpoint(id, "/test/subprompt", { ...owner, method: "POST" })).status, 200);
    const previous = await turn(id, JSON.stringify({ name: "subprompt_vision", question: "independent prior trace" }),
      s => s.status.state === "idle" && s.messages.some(m => m.content === "fixture done"));
    const c = connect(await upgrade(id, "?depth=2&reasoning=true", owner));
    let removed, pending, after;
    try {
      assert.equal((await endpoint(id, "/messages", { ...owner, method: "POST",
        data: { role: "user", content: JSON.stringify({ name: "subprompt_relay", question: "stream trace input" }) } })).status, 202);
      const delta = await frameUntil(c, f => f.type === "message_chunk" && f.depth === 2);
      pending = c.frames.find(f => f.type === "message_data" && f.message_id === delta.message_id).data;
      const before = (await endpoint(id, "/messages?depth=2", owner)).body.messages;
      const parent = before.find(m => m.id === pending.parent_id);
      const caller = before.find(m => m.id === parent.parent_id);
      assert.equal(parent.depth, 1);
      assert.equal(caller.depth, 0);
      removed = root ? caller : parent;
      assert.equal((await endpoint(id, "/messages/" + removed.id, { ...owner, method: "DELETE" })).status, 200);
      const cut = (await endpoint(id, "/messages?depth=2", owner)).body.messages;
      assert(!cut.some(m => m.id === removed.id || m.parent_id === removed.id));
      for (const m of previous.messages) assert.deepEqual(cut.find(x => x.id === m.id), m);
      assert.equal((await endpoint(id, "/test/continue-stream", { ...owner, method: "POST" })).status, 200);
      const end = await waitFor(id, s => s.status.state === "idle" || s.status.state === "failed");
      assert(!end.messages.some(m => m.id === pending.id || m.parent_id === removed.id || m.parent_id === pending.parent_id));
      assert(!end.messages.some(m => m.tool_call_id === JSON.parse(removed.tool_calls)[0].id));
      assert.equal(end.status.state, "idle");
      await frameUntil(c, f => f.type === "thread_status" && f.status.state === "idle");
      assert(!c.frames.some(f => f.message_id === pending.id &&
        (f.data?.status === "completed" || f.data?.status === "failed" || f.chunk === "read" || f.chunk === "reasoning")));
      assert.equal((await endpoint(id, "/test/subprompt", owner)).body.length, 2, "no model replay of the deleted branch");
      for (const m of previous.messages) assert.deepEqual(end.messages.find(x => x.id === m.id), m);
      after = end.messages;
    } finally { c.ws.close(1000); }
    await mf.dispose();
    mf = await start(dir);
    assert.deepEqual((await endpoint(id, "/messages?depth=2", owner)).body.messages, after);
    const next = await turn(id, JSON.stringify({ name: "subprompt_vision", question: "independent next trace" }),
      s => s.status.state === "idle" && s.messages.length > after.length && s.messages.at(-1)?.content === "fixture done");
    assert.equal((await endpoint(id, "/test/subprompt", owner)).body.length, 3);
    assert(!next.messages.some(m => m.id === pending.id || m.parent_id === removed.id));
  }
});

test("deleting a published model draft fences late chunks, result and tool dispatch", { timeout: 30000 }, async () => {
  const owner = { token: "fixture-owner" };
  for (const [nested, park, cut] of [[false, false], [true, false], [false, true], [true, true], [false, false, "hook"], [false, false, "rollback"], [true, false, "error"]]) {
    await mf.dispose();
    mf = await start(dir, false, false, true);
    const id = await make(nested ? "subprompt_probe" : "probe");
    if (nested) assert.equal((await endpoint(id, "/test/subprompt", { ...owner, method: "POST" })).status, 200);
    const previous = await turn(id, nested ? JSON.stringify({ name: "subprompt_vision", question: "independent draft prior" }) : "independent prior",
      s => s.status.state === "idle" && s.messages.some(m => m.content === (nested ? "fixture done" : "fixture-ok")));
    const c = connect(await upgrade(id, "?depth=2&reasoning=true", owner));
    let pending;
    const read = () => endpoint(id, "/messages?depth=2&includeSilent=true", owner);
    const name = JSON.stringify([id.tenant, id.tree]);
    const marker = async () => {
      const db = await mf.unsafeGetDurableObjectStorage("standard", "StandardTree", { name });
      const rows = await db.exec("SELECT payload FROM sa_documents WHERE id=? AND kind='model_draft'", id.thread);
      return rows.length ? JSON.parse(rows[0].payload) : null;
    };
    let cutoff;
    try {
      const input = nested ? JSON.stringify({ name: "subprompt_relay", question: (park ? "parked " : cut === "error" ? "failed " : "") + "stream trace input" }) :
        park ? "stream-stop-fixture-noncooperative" : "stream-delete-fixture" + (cut ? "-" + cut : "");
      assert.equal((await endpoint(id, "/messages", { ...owner, method: "POST", data: { role: "user", content: input } })).status, 202);
      const delta = await frameUntil(c, f => f.type === "message_chunk" && f.depth === (nested ? 2 : 0));
      pending = c.frames.find(f => f.type === "message_data" && f.message_id === delta.message_id).data;
      assert.equal(pending.status, "pending");
      await frameUntil(c, f => f.type === "reasoning_chunk" && f.message_id === pending.id);
      assert.equal((await marker()).id, pending.id);
      const remove = (token = owner.token) => endpoint(id, "/messages/" + pending.id, { token, method: "DELETE" });
      assert.equal((await remove("fixture-visitor")).status, 403);
      assert.equal((await marker()).id, pending.id);
      if (cut === "hook") {
        assert.equal((await endpoint(id, "/test/continue-stream", { ...owner, method: "POST" })).status, 200);
        await frameUntil(c, f => f.type === "event" && f.eventType === "fixture_before_draft_settlement");
      }
      if (cut === "rollback") {
        const before = (await read()).body.messages;
        assert.equal((await remove()).status, 500);
        assert.equal((await marker()).id, pending.id, "marker clearance rolled back");
        assert.deepEqual((await read()).body.messages, before);
      }
      cutoff = c.frames.length;
      assert.deepEqual(await remove(), { status: 200, body: { success: true } });
      assert.equal(await marker(), null);
      assert.equal((await remove()).status, 404);
      assert(!(await read()).body.messages.some(m => m.id === pending.id));
      if (!park) {
        assert.equal((await endpoint(id, cut === "hook" ? "/test/continue-delete-hook" : "/test/continue-stream", { ...owner, method: "POST" })).status, 200);
        const end = await waitFor(id, s => s.status.state === "idle");
        await frameUntil(c, f => f.type === "thread_status" && f.status.state === "idle" && f.status.since === end.status.since);
        assert(!c.frames.slice(cutoff).some(f => f.message_id === pending.id));
      }
    } finally { c.ws.close(1000); }
    await mf.dispose();
    mf = await start(dir, false, false, true);
    if (park) await waitFor(id, s => s.status.state === "failed" && s.status.reason === "execution_lost", { timeout: 8000 });
    const after = (await read()).body.messages;
    assert(!after.some(m => m.id === pending.id || m.parent_id === pending.id ||
      m.tool_call_id === "deleted-draft-tool" || m.tool_calls?.includes("deleted-draft-tool")));
    assert.equal(await marker(), null);
    if (!nested) {
      const db = await mf.unsafeGetDurableObjectStorage("standard", "StandardTree", { name });
      const kv = await db.exec("SELECT payload FROM sa_documents WHERE id=? AND kind='kv'", id.thread);
      assert.equal(kv.length ? JSON.parse(kv[0].payload).fixture : undefined, undefined, "late record tool did not run");
    }
    for (const m of previous.messages) assert.deepEqual(after.find(x => x.id === m.id), m);
    const next = await turn(id, nested ? JSON.stringify({ name: "subprompt_vision", question: "independent draft next" }) : "independent next",
      s => s.status.state === "idle" && s.messages.length > after.length &&
        s.messages.at(-1)?.content === (nested ? "fixture done" : "fixture-ok"));
    assert(!next.messages.some(m => m.id === pending.id));
  }
});

test("deleting an accepted pending input fences its materialization and preserves independent work", { timeout: 25000 }, async () => {
  const owner = { token: "fixture-owner" };
  for (const [restart, successor] of [[false, false], [false, true], [true, true]]) {
    await mf.dispose();
    mf = await start(dir, false, false, true);
    const id = await make("mixed_wake_a");
    const previous = await turn(id, "prior input", s => s.status.state === "idle" && hasText('"calls":1')(s));
    const read = () => endpoint(id, "/messages?depth=2&includeSilent=true", owner);
    const name = JSON.stringify([id.tenant, id.tree]);
    const stored = async kind => {
      const db = await mf.unsafeGetDurableObjectStorage("standard", "StandardTree", { name });
      const rows = await db.exec("SELECT payload FROM sa_documents WHERE id=? AND kind=?", id.thread, kind);
      return rows.length ? JSON.parse(rows[0].payload) : null;
    };
    const c = connect(await upgrade(id, "", owner));
    let pending, nextId, filePath;
    try {
      const accepted = await endpoint(id, "/messages", { ...owner, method: "POST",
        data: { role: "user", content: "delete-pending-input", attachments: [
          { name: "pending.txt", mimeType: "text/plain", data: "YWJj" }
        ] } });
      assert.equal(accepted.status, 202);
      pending = accepted.body.messageId;
      const frame = await frameUntil(c, f => f.type === "message_data" && f.message_id === pending);
      assert.equal(frame.data.status, "pending");
      filePath = frame.data.attachments[0].path;
      await frameUntil(c, f => f.type === "event" && f.eventType === "fixture_before_pending_input_commit" && f.data.id === pending);
      assert.deepEqual((await read()).body.messages, previous.messages);
      if (successor) {
        const next = await endpoint(id, "/messages", { ...owner, method: "POST", data: { role: "user", content: "independent successor" } });
        assert.equal(next.status, 202);
        nextId = next.body.messageId;
      }
      const remove = (token = owner.token) => endpoint(id, "/messages/" + pending, { token, method: "DELETE" });
      assert.equal((await remove("fixture-visitor")).status, 403);
      assert.deepEqual((await stored("queue")).map(q => q.id), successor ? [pending, nextId] : [pending]);
      assert.deepEqual(await remove(), { status: 200, body: { success: true } });
      assert.deepEqual((await stored("queue")).map(q => q.id), successor ? [nextId] : []);
      assert.equal((await remove()).status, 404);
      const cutoff = c.frames.length;
      if (!restart) {
        assert.equal((await endpoint(id, "/test/continue-delete-hook", { ...owner, method: "POST" })).status, 200);
        const settled = await waitFor(id, s => s.status.state === "idle" && s.status.since !== previous.status.since &&
          (!successor || hasText('"calls":2')(s)));
        await frameUntil(c, f => f.type === "thread_status" && f.status.state === "idle" && f.status.since === settled.status.since);
        assert(!c.frames.slice(cutoff).some(f => f.message_id === pending));
      }
    } finally { c.ws.close(1000); }
    await mf.dispose();
    mf = await start(dir, false, false, true);
    if (successor) await waitFor(id, s => s.status.state === "idle" && hasText('"calls":2')(s), { timeout: 8000 });
    const after = (await read()).body.messages;
    assert.equal(after.length, previous.messages.length + (successor ? 2 : 0));
    assert.deepEqual(after.slice(0, previous.messages.length), previous.messages);
    assert(!after.some(m => m.id === pending));
    assert.equal((await stored("kv"))["mixed-wake-calls"], successor ? 2 : 1, "no phantom model turn");
    assert.deepEqual(await stored("queue"), []);
    if (successor) {
      assert.equal(after.at(-2).id, nextId);
      assert.equal(after.at(-2).content, "independent successor");
      assert(!after.at(-1).content.includes("delete-pending-input"));
    }
    const file = await mf.dispatchFetch("http://runtime/standard/threads/" + id.thread + "/fs" + filePath, {
      headers: { authorization: "Bearer " + owner.token, "x-fixture-tree": id.tree, "x-fixture-tenant": id.tenant }
    });
    assert.equal(file.status, 200);
    assert.equal(await file.text(), "abc");
    const healthy = await turn(id, "after pending deletion", s => s.status.state === "idle" &&
      hasText(successor ? '"calls":3' : '"calls":2')(s));
    assert(!healthy.messages.some(m => m.id === pending));
  }
});

test("deleting an already materialized successor prevents its stale handler delivery", { timeout: 15000 }, async () => {
  const owner = { token: "fixture-owner" };
  const id = await make("handler_probe");
  const submit = content => endpoint(id, "/messages", { ...owner, method: "POST", data: { role: "user", content } });
  assert.equal((await endpoint(id, "/test/serialized-effect", { ...owner, method: "POST", data: { park: false } })).status, 200);
  await waitFor(id, s => hasText("effect-injected")(s) && !hasText("handler:effect-injected")(s));
  const blocking = await submit("handler-throw-fixture");
  const removed = await submit("delete-while-handler-running");
  const successor = await submit("independent handler successor");
  assert.equal(blocking.status, 202);
  assert.equal(removed.status, 202);
  assert.equal(successor.status, 202);
  assert.equal((await endpoint(id, "/test/serialized-effect-release", { ...owner, method: "POST" })).status, 200);
  const started = await waitFor(id, s => hasText("handler:before-throw")(s));
  assert(started.messages.some(m => m.id === removed.body.messageId && !m.metadata.handler_delivered));
  assert(started.messages.some(m => m.id === successor.body.messageId && !m.metadata.handler_delivered));
  assert.equal((await endpoint(id, "/messages/" + removed.body.messageId, { ...owner, method: "DELETE" })).status, 200);
  assert.equal((await endpoint(id, "/test/continue-handler", { ...owner, method: "POST" })).status, 200);
  const finished = await waitFor(id, s => s.status.state === "idle" && hasText("handler:independent handler successor")(s));
  assert(!finished.messages.some(m => m.id === removed.body.messageId || m.content === "handler:delete-while-handler-running"));
  assert.equal(finished.messages.filter(m => m.content === "handler:independent handler successor").length, 1);
  assert.equal(finished.messages.find(m => m.id === successor.body.messageId).metadata.handler_delivered, true);
  await mf.dispose();
  mf = await start(dir);
  const saved = (await endpoint(id, "/messages?includeSilent=true", owner)).body.messages;
  assert.deepEqual(saved, finished.messages);
});

test("workerd recovery settles the published root and nested draft identities without replay", async () => {
  const owner = { token: "fixture-owner" };
  for (const nested of [false, true]) {
    const id = await make(nested ? "subprompt_probe" : "probe");
    if (nested) assert.equal((await endpoint(id, "/test/subprompt", { ...owner, method: "POST" })).status, 200);
    const c = connect(await upgrade(id, "?depth=2&reasoning=true", owner));
    let pending;
    try {
      const input = nested ? JSON.stringify({ name: "subprompt_relay", question: "parked stream trace input" }) : "stream-stop-fixture";
      assert.equal((await endpoint(id, "/messages", { ...owner, method: "POST", data: { role: "user", content: input } })).status, 202);
      const delta = await frameUntil(c, f => f.type === "message_chunk" && f.depth === (nested ? 2 : 0));
      pending = c.frames.find(f => f.type === "message_data" && f.message_id === delta.message_id).data;
      assert.equal(pending.status, "pending");
      const history = await endpoint(id, "/messages?depth=2", owner);
      assert(!history.body.messages.some(m => m.id === pending.id));
      if (nested) assert(history.body.messages.some(m => m.id === pending.parent_id && m.depth === 1));
    } finally { c.ws.close(1000); }
    await mf.dispose();
    mf = await start(dir);
    const reconnected = connect(await upgrade(id, "?depth=2&reasoning=true", owner));
    let recovered;
    try {
      await frameUntil(reconnected, f => f.type === "thread_status");
      assert.equal((await endpoint(id, "/test/waiting", owner)).status, 200);
      const final = await waitFor(id, s => s.status.state === "failed" && s.status.reason === "execution_lost");
      recovered = final.messages.find(m => m.id === pending.id);
      assert(recovered, "the published ID must settle after eviction");
      assert.equal(recovered.status, "failed");
      assert.equal(recovered.depth, pending.depth);
      assert.equal(recovered.parent_id, pending.parent_id);
      assert.equal(recovered.prompt, pending.prompt);
      assert.equal(recovered.created_at, pending.created_at);
      assert.equal(recovered.content, null, "partial raw content must not be reconstructed");
      assert.equal(recovered.reasoning_content, null);
      const settled = await frameUntil(reconnected, f => f.type === "message_data" && f.message_id === pending.id && f.data.status === "failed");
      assert.deepEqual(settled.data, recovered);
      const lost = await frameUntil(reconnected, f => f.type === "thread_status" && f.status.reason === "execution_lost");
      assert.deepEqual(lost.status, final.status);
      assert(!reconnected.frames.some(f => f.type === "message_chunk" || f.type === "reasoning_chunk"));
      const readback = await endpoint(id, "/messages?depth=2", owner);
      assert.deepEqual(readback.body.messages.filter(m => m.id === pending.id), [recovered]);
      const count = await endpoint(id, nested ? "/test/subprompt" : "/test/stream-recovery", owner);
      assert.equal(nested ? count.body.length : count.body, 1);
    } finally { reconnected.ws.close(1000); }
    await mf.dispose();
    mf = await start(dir);
    assert.deepEqual((await endpoint(id, "/messages?depth=2", owner)).body.messages.filter(m => m.id === pending.id), [recovered]);
  }
});

test("Stop accepted around eviction settles the published stream without replay", async () => {
  const owner = { token: "fixture-owner" }, submit = { ...owner, method: "POST" };
  for (const beforeRestart of [false, true]) {
    await mf.dispose();
    // In the first case no watchdog can win the race with a new Stop request.
    // In the second the recorded Stop must be recovered by the existing alarm.
    mf = await start(dir, false, false, beforeRestart);
    const id = await make(), c = connect(await upgrade(id, "?reasoning=true", owner));
    let pending, queued, running;
    try {
      assert.equal((await endpoint(id, "/messages", { ...submit,
        data: { role: "user", content: "stream-stop-fixture-noncooperative" } })).status, 202);
      const delta = await frameUntil(c, f => f.type === "message_chunk");
      pending = c.frames.find(f => f.type === "message_data" && f.message_id === delta.message_id).data;
      assert.equal(pending.status, "pending");
      running = (await post("/threads/status", id)).body.status;
      assert.equal(running.state, "running");
      queued = await endpoint(id, "/messages", { ...submit,
        data: { role: "user", content: "successor after Stop recovery" } });
      assert.equal(queued.status, 202);
      if (beforeRestart) {
        assert.deepEqual(await endpoint(id, "/stop", submit), { status: 200, body: { status: "stopped" } });
        assert.deepEqual((await post("/threads/status", id)).body.status, running,
          "Stop is accepted but the noncooperative provider has not settled");
      }
    } finally { c.ws.close(1000); }
    await mf.dispose();
    mf = await start(dir, false, false, beforeRestart);
    const reconnect = connect(await upgrade(id, "?reasoning=true", owner));
    let recovered, final;
    try {
      await frameUntil(reconnect, f => f.type === "thread_status");
      if (!beforeRestart) {
        assert.deepEqual((await post("/threads/status", id)).body.status, running);
        assert.equal((await endpoint(id, "/stop", { token: "fixture-visitor", method: "POST" })).status, 403);
        assert.deepEqual(await endpoint(id, "/stop", submit), { status: 200, body: { status: "stopped" } });
      }
      final = await waitFor(id, s => s.status.state === "idle" &&
        s.messages.some(m => m.id === queued.body.messageId) && s.messages.some(m => m.content === "fixture-ok"), { timeout: 8000 });
      recovered = final.messages.find(m => m.id === pending.id);
      assert(recovered, "published identity settled");
      assert.deepEqual([recovered.status, recovered.content, recovered.reasoning_content, recovered.created_at,
        recovered.depth, recovered.parent_id, recovered.prompt, recovered.metadata.model_draft_outcome],
        ["failed", null, null, pending.created_at, pending.depth, pending.parent_id, pending.prompt, "aborted"]);
      const stopped = await frameUntil(reconnect, f => f.type === "thread_status" && f.status.reason === "aborted_by_user");
      assert.equal(stopped.status.state, "idle");
      const settled = await frameUntil(reconnect, f => f.type === "message_data" && f.message_id === pending.id && f.data.status === "failed");
      assert.deepEqual(settled.data, recovered);
      assert(!reconnect.frames.some(f => f.message_id === pending.id && (f.type === "message_chunk" || f.type === "reasoning_chunk")));
      assert(!reconnect.frames.some(f => f.type === "thread_status" && f.status.reason === "execution_lost"));
      assert.equal(final.messages.filter(m => m.id === queued.body.messageId).length, 1);
      assert.equal(final.terminated, null);
      assert.equal((await endpoint(id, "/test/stream-recovery", owner)).body, 1);
      assert.deepEqual(await endpoint(id, "/stop", submit), { status: 200, body: { status: "stopped" } });
    } finally { reconnect.ws.close(1000); }
    await mf.dispose();
    mf = await start(dir);
    assert.deepEqual((await endpoint(id, "/messages", owner)).body.messages, final.messages);
    const next = await turn(id, "independent turn after recovered stop",
      s => s.status.state === "idle" && s.messages.filter(m => m.content === "fixture-ok").length === 2);
    assert.equal(next.messages.filter(m => m.id === pending.id).length, 1);
    assert.equal((await endpoint(id, "/test/stream-recovery", owner)).body, 1);
  }
});

test("first model marker write failure rolls back before publication without fallback", async () => {
  const owner = { token: "fixture-owner" }, submit = { ...owner, method: "POST" };
  const expected = { wrote: false, fallback: false, requests: [{ toolChoice: "none", tools: ["tool_choice_record"] }] };
  // Positive control: the same configured fallback really runs on an ordinary
  // error before the provider stream has begun.
  const control = await make("tool_choice_closed");
  const fallback = await turn(control, "transport failure fixture",
    s => s.status.state === "idle" && s.messages.some(m => m.content === "unexpected choice fallback"));
  assert.equal(fallback.messages.filter(m => m.role === "assistant").length, 1);
  assert.deepEqual((await endpoint(control, "/test/tool-choice", owner)).body, { ...expected, fallback: true });
  for (const nested of [false, true]) {
    const id = await make(nested ? "tool_choice_parent" : "tool_choice_closed");
    const c = connect(await upgrade(id, "?depth=1&reasoning=true", owner));
    let before;
    try {
      assert.equal((await endpoint(id, "/messages", { ...submit, data: { role: "user",
        content: nested ? "nested marker write failure" : "marker write failure" } })).status, 202);
      const end = await waitFor(id, s => nested
        ? s.status.state === "idle" && s.messages.some(m => m.content === "fixture choice parent finished")
        : s.status.state === "failed");
      await frameUntil(c, f => f.type === "thread_status" && f.status.state === (nested ? "idle" : "failed"));
      if (nested) {
        await frameUntil(c, f => f.type === "message_data" && f.data.content === "fixture choice parent finished");
        const tool = end.messages.find(m => m.role === "tool");
        assert.equal(tool.tool_status, "error");
        assert.match(tool.content, /Injected first model marker transaction failure/);
        assert.equal(end.messages.filter(m => m.depth === 1 && m.role === "user").length, 1);
      }
      // No pending or final model identity from the failed transaction is
      // exposed, nor any partial content/reasoning or fallback response.
      assert(!end.messages.some(m => m.role === "assistant" && m.depth === (nested ? 1 : 0)));
      const relevant = f => f.depth === (nested ? 1 : 0) &&
        (f.type === "message_chunk" || f.type === "reasoning_chunk" ||
          (f.type === "message_data" && f.data.role === "assistant"));
      assert(!c.frames.some(relevant));
      assert(!JSON.stringify(end.messages).includes("fixture unpublished"));
      assert.deepEqual((await endpoint(id, "/test/tool-choice", owner)).body, expected);
      before = end.messages;
    } finally { c.ws.close(1000); }
    await mf.dispose();
    mf = await start(dir);
    // Let recovery inspect the records. It must not synthesize a failed
    // assistant for a marker whose transaction never committed.
    assert.equal((await endpoint(id, "/test/waiting", owner)).status, 200);
    await sleep(100);
    assert.deepEqual((await endpoint(id, "/messages?depth=1", owner)).body.messages, before);
    assert.deepEqual((await endpoint(id, "/test/tool-choice", owner)).body, expected);
    const next = await turn(id, nested ? "nested healthy plain" : "plain response",
      s => s.status.state === "idle" && s.messages.some(m => m.role === "assistant" &&
        m.depth === (nested ? 1 : 0) && m.content === "fixture choice plain response"));
    const completed = next.messages.find(m => m.role === "assistant" && m.depth === (nested ? 1 : 0));
    assert.equal(completed.status, "completed");
    assert.deepEqual((await endpoint(id, "/test/tool-choice", owner)).body,
      { ...expected, requests: [...expected.requests, ...expected.requests] });
    await mf.dispose();
    mf = await start(dir);
    assert.deepEqual((await endpoint(id, "/messages?depth=1", owner)).body.messages, next.messages);
  }
});

test("model draft final write and marker clearance roll back together", async () => {
  await mf.dispose();
  mf = await start(dir, false, false, true);
  const id = await make(), owner = { token: "fixture-owner" };
  const c = connect(await upgrade(id, "", owner));
  let mid;
  try {
    assert.equal((await endpoint(id, "/messages", { ...owner, method: "POST",
      data: { role: "user", content: "stream-settle-failure-fixture" } })).status, 202);
    mid = (await frameUntil(c, f => f.type === "message_chunk")).message_id;
    assert.equal((await endpoint(id, "/test/continue-stream", { ...owner, method: "POST" })).status, 200);
    await frameUntil(c, f => f.type === "thread_status" && f.status.state === "failed");
    const before = await endpoint(id, "/messages", owner);
    assert(!before.body.messages.some(m => m.id === mid), "fault after final write rolls back its record");
    assert(!c.frames.some(f => f.type === "message_data" && f.message_id === mid && f.data.status === "completed"));
  } finally { c.ws.close(1000); }
  await mf.dispose();
  mf = await start(dir, false, false, true);
  // No thread endpoint or new input starts a pump. The existing recovery
  // alarm must survive the final-write failure and wake the restarted object.
  const failed = await waitFor(id, s => s.messages.some(m => m.id === mid && m.status === "failed"), { timeout: 8000 });
  assert.deepEqual(failed.messages.filter(m => m.id === mid).map(m => [m.status, m.content, m.metadata.model_draft_outcome]),
    [["failed", null, "interrupted"]]);
  assert.equal((await endpoint(id, "/test/stream-recovery", owner)).body, 1);
  // A normal new stream settles successfully and must not leave a stale marker.
  const next = await turn(id, "stream-reply-fixture", s => s.status.state === "idle" && hasText("visible answer")(s));
  const result = next.messages.find(m => m.content === "visible answer");
  assert.equal(result.status, "completed");
  await mf.dispose();
  mf = await start(dir);
  assert.equal((await endpoint(id, "/test/waiting", owner)).status, 200);
  await sleep(100);
  const final = await endpoint(id, "/messages", owner);
  assert.deepEqual(final.body.messages.filter(m => m.id === result.id), [result]);
  assert.equal(final.body.messages.filter(m => m.id === mid).length, 1);
  assert.equal((await endpoint(id, "/test/stream-recovery", owner)).body, 1);
});

test("a failed or stopped nested stream settles the same draft without replay", async () => {
  const owner = { token: "fixture-owner" };
  for (const stop of [false, true]) {
    const id = await make("subprompt_probe");
    const c = connect(await upgrade(id, "?depth=1&reasoning=true", owner));
    try {
      assert.equal((await endpoint(id, "/messages", { ...owner, method: "POST",
        data: { role: "user", content: JSON.stringify({ name: "subprompt_vision",
          question: stop ? "stream trace input" : "failed stream trace input" }) } })).status, 202);
      const first = await frameUntil(c, f => f.type === "message_chunk" && f.depth === 1);
      const pending = c.frames.find(f => f.type === "message_data" && f.message_id === first.message_id);
      assert.equal((await endpoint(id, stop ? "/stop" : "/test/continue-stream", { ...owner, method: "POST" })).status, 200);
      const failed = await frameUntil(c, f => f.type === "message_data" && f.message_id === first.message_id && f.data.status === "failed");
      assert.equal(failed.data.parent_id, pending.data.parent_id);
      assert.equal(failed.data.content, "fixture ");
      assert.equal(failed.data.created_at, pending.data.created_at);
      const status = await frameUntil(c, f => f.type === "thread_status" && f.status.state === "idle" && f.status.reason != null);
      if (stop) assert.equal(status.status.reason, "aborted_by_user");
      const history = await endpoint(id, "/messages?depth=1", owner);
      assert.deepEqual(history.body.messages.filter(m => m.id === first.message_id), [failed.data]);
      assert.equal((await endpoint(id, "/test/subprompt", owner)).body.length, 1);
    } finally { c.ws.close(1000); }
  }
});

test("nested prompts with secret env retain the redacted nonstreaming path", async () => {
  const id = await make("subprompt_probe"), owner = { token: "fixture-owner" };
  assert.equal((await endpoint(id, "/test/subprompt?secret=true", { ...owner, method: "POST" })).status, 200);
  const c = connect(await upgrade(id, "?depth=1&reasoning=true", owner));
  try {
    const final = await turn(id, JSON.stringify({ name: "subprompt_vision", question: "secret stream trace input" }),
      s => s.status.state === "idle" && s.messages.some(m => m.depth === 0 && m.content === "fixture done"));
    await frameUntil(c, f => f.type === "message_data" && f.depth === 0 && f.data.content === "fixture done");
    const nested = final.messages.find(m => m.depth === 1 && m.role === "assistant");
    assert.equal(nested.content, "fixture nested private: [redacted:NESTED_STREAM_FIXTURE]");
    assert(!c.frames.some(f => f.depth === 1 && (f.type === "message_chunk" || f.type === "reasoning_chunk")));
    assert(!JSON.stringify(c.frames).includes("synthetic-only-nested-stream-value"));
    assert(!JSON.stringify(final.messages).includes("synthetic-only-nested-stream-value"));
    assert.equal((await endpoint(id, "/test/subprompt", owner)).body.length, 1);
  } finally { c.ws.close(1000); }
});

test("nested continuation keeps one assistant exchange and honors reasoning include", async () => {
  const owner = { token: "fixture-owner" };
  const details = [{ type: "encrypted", id: "fixture-opaque-id", data: "fixture-opaque-data", format: "fixture-v1" }];
  const providerCalls = ["first", "second"].map(value => ({ id: "fixture-reason-" + value,
    name: "reasoning_echo", arguments: { value }, extraContent: { token: "fixture-" + value } }));
  for (const include of [true, false]) for (const transport of ["stream", "generate"]) {
    const id = await make("tool_order_probe");
    const final = await turn(id, "run nested reasoning " + (include ? "keep " : "omit ") + transport,
      s => s.status.state === "idle" && s.messages.some(m => m.content === "fixture reasoning parent done"));
    const request = await endpoint(id, "/test/nested-reasoning", owner);
    assert.deepEqual(request.body.map(r => r.transport), [transport, transport]);
    const second = request.body[1].messages;
    assert.deepEqual(second.map(m => m.role), ["system", "user", "assistant", "tool", "tool"]);
    assert.deepEqual(second[2], { role: "assistant", content: "fixture one assistant", toolCalls: providerCalls,
      ...(include && transport === "stream" ? { reasoning: "fixture reasoning text" } : {}),
      ...(include ? { reasoningDetails: details } : {}) });
    assert.deepEqual(second.slice(3), ["first", "second"].map(value => ({
      role: "tool", toolCallId: "fixture-reason-" + value, toolName: "reasoning_echo", content: value })));
    const caller = final.messages.find(m => m.depth === 1 && m.tool_calls);
    assert.equal(caller.content, "fixture one assistant");
    assert.equal(caller.reasoning_content, transport === "stream" ? "fixture reasoning text" : null);
    assert.deepEqual(JSON.parse(caller.reasoning_details), details, "include false does not erase stored reasoning");
    assert.deepEqual(JSON.parse(caller.tool_calls).map(c => c.id), providerCalls.map(c => c.id));
    assert.deepEqual(final.messages.filter(m => m.depth === 1 && m.role === "tool").map(m => [m.tool_call_id, m.content]),
      [["fixture-reason-first", "first"], ["fixture-reason-second", "second"]]);
    await mf.dispose();
    mf = await start(dir);
    assert.deepEqual((await endpoint(id, "/messages?depth=1", owner)).body.messages, final.messages);
    assert.deepEqual((await endpoint(id, "/test/nested-reasoning", owner)).body, request.body);
  }
});

test("nested model fallback receives only compatible opaque continuation data", async () => {
  const owner = { token: "fixture-owner" };
  for (const transport of ["stream", "generate"]) {
    const id = await make("tool_order_probe");
    const final = await turn(id, "run nested reasoning keep fallback " + transport,
      s => s.status.state === "idle" && s.messages.some(m => m.content === "fixture reasoning parent done"));
    const request = (await endpoint(id, "/test/nested-reasoning", owner)).body;
    assert.deepEqual(request.map(r => [r.transport, r.fallback ?? false]),
      [[transport, false], [transport, false], [transport, true], [transport, false]]);
    const primaryContinuation = request[1].messages.find(m => m.role === "assistant");
    const fallbackInput = request[2].messages.find(m => m.role === "assistant");
    assert.equal(primaryContinuation.reasoningDetails[0].data, "fixture-opaque-data");
    assert.equal(primaryContinuation.toolCalls[0].extraContent.token, "fixture-first");
    assert.equal(fallbackInput.reasoningDetails, undefined);
    assert.deepEqual(fallbackInput.toolCalls, primaryContinuation.toolCalls.map(({ extraContent, ...call }) => call));
    assert.equal(fallbackInput.reasoning, primaryContinuation.reasoning);
    assert.deepEqual(request[2].messages.filter(m => m.role === "tool"), request[1].messages.filter(m => m.role === "tool"));
    const assistants = request[3].messages.filter(m => m.role === "assistant");
    assert.deepEqual(assistants[0], primaryContinuation);
    assert.equal(assistants[1].reasoning, "fixture fallback reasoning");
    assert.equal(assistants[1].reasoningDetails, undefined);
    assert.equal(assistants[1].toolCalls[0].extraContent, undefined);
    assert.equal(assistants[1].toolCalls[0].id, "fixture-fallback-call");
    const saved = final.messages.filter(m => m.depth === 1 && m.tool_calls);
    assert.deepEqual(saved.map(m => JSON.parse(m.reasoning_details)[0].data), ["fixture-opaque-data", "fixture-fallback-data"]);
    await mf.dispose();
    mf = await start(dir);
    assert.deepEqual((await endpoint(id, "/messages?depth=1", owner)).body.messages, final.messages);
  }
});

test("root history retains attributable reasoning across fallback and workerd restart", async () => {
  const owner = { token: "fixture-owner" };
  const id = await make("tool_order_probe");
  const final = await turn(id, "run root reasoning fallback",
    s => s.status.state === "idle" && s.messages.some(m => m.content === "fixture nested reasoning done"));
  const request = (await endpoint(id, "/test/nested-reasoning", owner)).body;
  assert.deepEqual(request.map(r => r.fallback ?? false), [false, false, true, false]);
  const continued = request[1].messages.find(m => m.role === "assistant");
  assert.equal(continued.reasoningDetails[0].data, "fixture-opaque-data");
  const fallbackInput = request[2].messages.find(m => m.role === "assistant");
  const { reasoningDetails, toolCalls, ...portable } = continued;
  assert.deepEqual(fallbackInput, { ...portable, toolCalls: toolCalls.map(({ extraContent, ...call }) => call) });
  assert.deepEqual(request[2].messages.filter(m => m.role === "tool"), request[1].messages.filter(m => m.role === "tool"));
  const assistants = request[3].messages.filter(m => m.role === "assistant");
  assert.deepEqual(assistants[0], continued);
  assert.equal(assistants[1].reasoning, "fixture fallback reasoning");
  assert.equal(assistants[1].reasoningDetails, undefined);
  const saved = final.messages.filter(m => m.depth === 0 && m.tool_calls);
  assert.deepEqual(saved.map(m => JSON.parse(m.reasoning_details)[0].data), ["fixture-opaque-data", "fixture-fallback-data"]);
  await mf.dispose();
  mf = await start(dir);
  assert.deepEqual((await endpoint(id, "/messages", owner)).body.messages, final.messages);
  await turn(id, "root reasoning after restart",
    s => s.status.state === "idle" && s.messages.some(m => m.content === "fixture root resumed root reasoning after restart"));
  const resumedObservation = (await endpoint(id, "/test/nested-reasoning", owner)).body.at(-1);
  assert.equal(resumedObservation.route, "https://original.invalid");
  const resumed = resumedObservation.messages;
  const primary = resumed.find(m => m.content === "fixture one assistant");
  const fallback = resumed.find(m => m.content === "fixture fallback assistant");
  assert.equal(primary.reasoningDetails[0].data, "fixture-opaque-data");
  assert.equal(fallback.reasoningDetails, undefined);
  assert.equal(fallback.reasoning, "fixture fallback reasoning");
  await mf.dispose();
  mf = await start(dir);
  const changed = await turn(id, "root reasoning after route change",
    s => s.status.state === "idle" && s.messages.some(m => m.content === "fixture root resumed root reasoning after route change"));
  const changedObservation = (await endpoint(id, "/test/nested-reasoning", owner)).body.at(-1);
  assert.equal(changedObservation.route, "https://changed.invalid");
  const changedPrimary = changedObservation.messages.find(m => m.content === "fixture one assistant");
  assert.equal(changedPrimary.reasoningDetails, undefined);
  assert.equal(changedPrimary.reasoning, primary.reasoning);
  assert.deepEqual(changed.messages.filter(m => m.depth === 0 && m.tool_calls), saved);
});

test("root tool extensions round-trip independently of reasoning and never cross provider origins", async () => {
  const owner = { token: "fixture-owner" };
  const id = await make("root_extension_probe");
  const final = await turn(id, "run root extension fallback",
    s => s.status.state === "idle" && s.messages.some(m => m.content === "fixture nested reasoning done"));
  const request = (await endpoint(id, "/test/nested-reasoning", owner)).body;
  assert.deepEqual(request.map(r => r.fallback ?? false), [false, false, true, false]);
  const continued = request[1].messages.find(m => m.role === "assistant");
  const extensions = continued.toolCalls.map(c => c.extraContent);
  assert.deepEqual(extensions, [{ token: "fixture-first" }, { token: "fixture-second" }]);
  assert.equal(continued.reasoningDetails, undefined);
  const portable = { ...continued, toolCalls: continued.toolCalls.map(({ extraContent, ...call }) => call) };
  assert.deepEqual(request[2].messages.find(m => m.role === "assistant"), portable);
  const assistants = request[3].messages.filter(m => m.role === "assistant");
  assert.deepEqual(assistants[0], continued);
  assert.equal(assistants[1].toolCalls[0].extraContent, undefined);
  assert.equal(assistants[1].reasoning, undefined);
  const saved = final.messages.filter(m => m.depth === 0 && m.tool_calls);
  assert.equal(saved[0].reasoning_details, null);
  assert(!JSON.stringify(final.messages).includes("fixture-fallback-token"));
  assert(!JSON.stringify(saved[0]).includes("fixture-first"));
  assert.deepEqual(JSON.parse(saved[0].tool_calls).map(c => Object.keys(c).sort()), [["function", "id", "type"], ["function", "id", "type"]]);
  await mf.dispose();
  mf = await start(dir);
  assert.deepEqual((await endpoint(id, "/messages", owner)).body.messages, final.messages);
  await turn(id, "root reasoning after restart",
    s => s.status.state === "idle" && s.messages.some(m => m.content === "fixture root resumed root reasoning after restart"));
  const resumed = (await endpoint(id, "/test/nested-reasoning", owner)).body.at(-1).messages;
  const primary = resumed.find(m => m.content === "fixture one assistant");
  const fallback = resumed.find(m => m.content === "fixture fallback assistant");
  assert.deepEqual(primary.toolCalls.map(c => c.extraContent), extensions);
  assert.equal(fallback.toolCalls[0].extraContent, undefined);
  assert.deepEqual(resumed.filter(m => m.role === "tool").map(m => [m.toolCallId, m.content]),
    [["fixture-reason-first", "first"], ["fixture-reason-second", "second"], ["fixture-fallback-call", "fallback"]]);
  await turn(id, "root extension filtered resume",
    s => s.status.state === "idle" && s.messages.some(m => m.content === "fixture root resumed root extension filtered resume"));
  const filtered = (await endpoint(id, "/test/nested-reasoning", owner)).body.at(-1);
  assert.equal(filtered.route, "https://original.invalid", "the current cached provider is unchanged");
  assert.deepEqual(filtered.messages.find(m => m.content === "fixture one assistant").toolCalls,
    [{ id: "fixture-reason-second", name: "reasoning_echo", arguments: { value: "second" }, extraContent: { token: "fixture-second" } }]);
  assert(!filtered.messages.some(m => m.role === "tool" && m.toolCallId === "fixture-reason-first"));
  await mf.dispose();
  mf = await start(dir);
  const changed = await turn(id, "root reasoning after route change",
    s => s.status.state === "idle" && s.messages.some(m => m.content === "fixture root resumed root reasoning after route change"));
  const changedObservation = (await endpoint(id, "/test/nested-reasoning", owner)).body.at(-1);
  assert.equal(changedObservation.route, "https://changed.invalid");
  assert(changedObservation.messages.flatMap(m => m.toolCalls ?? []).every(c => c.extraContent === undefined));
  assert.deepEqual(changed.messages.filter(m => m.depth === 0 && m.tool_calls), saved);
});

test("provider origin and message commit atomically; encrypted extensions cannot move between messages", async () => {
  await mf.dispose();
  mf = await start(dir, false, false, true);
  const owner = { token: "fixture-owner" };
  const id = await make("root_extension_probe");
  const name = JSON.stringify([id.tenant, id.tree]);
  async function database() { return mf.unsafeGetDurableObjectStorage("standard", "StandardTree", { name }); }
  async function readKind(kind) {
    const db = await database();
    const [row] = await db.exec("SELECT payload FROM sa_documents WHERE id=? AND kind=?", id.thread, kind);
    return row ? JSON.parse(row.payload) : null;
  }
  async function observations() { return (await endpoint(id, "/test/nested-reasoning", owner)).body; }
  const first = await turn(id, "run root extension fallback",
    s => s.status.state === "idle" && s.messages.some(m => m.content === "fixture nested reasoning done"));
  const [primary, fallback] = first.messages.filter(m => m.tool_calls);
  const oldOrigins = await readKind("provider_origins");
  assert.deepEqual(Object.keys(oldOrigins).sort(), [primary.id, fallback.id].sort());
  assert(oldOrigins[primary.id].sealedExtensions);
  assert(!JSON.stringify(oldOrigins).includes("fixture-first"));
  assert.equal((await observations()).length, 4);
  const c = connect(await upgrade(id, "?reasoning=true", owner));
  let mid;
  try {
    assert.equal((await endpoint(id, "/messages", { ...owner, method: "POST",
      data: { role: "user", content: "root provider origin rollback" } })).status, 202);
    mid = (await frameUntil(c, f => f.type === "message_chunk")).message_id;
    await frameUntil(c, f => f.type === "thread_status" && f.status.state === "failed");
    // All three SQLite documents are inside the outer transaction. The
    // injected exception happens only after the private origin write.
    assert.equal((await readKind("model_draft"))?.id, mid, "published marker must survive rollback");
    assert.deepEqual(await readKind("provider_origins"), oldOrigins);
    assert(!(await readKind("messages")).some(m => m.id === mid || m.tool_call_id === "fixture-origin-rollback-call"));
    assert(!c.frames.some(f => f.type === "message_data" && f.message_id === mid && f.data.status === "completed"));
    assert.equal((await observations()).length, 5);
  } finally { c.ws.close(1000); }
  await mf.dispose();
  mf = await start(dir, false, false, true);
  const failed = await waitFor(id, s => s.messages.some(m => m.id === mid && m.status === "failed"), { timeout: 8000 });
  assert.deepEqual(failed.messages.filter(m => m.id === mid).map(m => [m.status, m.content, m.reasoning_details, m.metadata.model_draft_outcome]),
    [["failed", null, null, "interrupted"]]);
  assert.equal(await readKind("model_draft"), null);
  assert.deepEqual(await readKind("provider_origins"), oldOrigins);
  assert.equal((await observations()).length, 5);
  const next = await turn(id, "root provider origin healthy",
    s => s.status.state === "idle" && s.messages.some(m => m.content === "fixture origin healthy done"));
  const healthy = next.messages.find(m => m.content === "fixture origin healthy assistant");
  assert(healthy?.tool_calls);
  assert.deepEqual((await observations()).at(-1).messages.find(m => m.content === healthy.content).toolCalls[0].extraContent,
    { token: "fixture-origin-healthy-token" });
  const origins = await readKind("provider_origins");
  assert.deepEqual(Object.keys(origins).sort(), [primary.id, fallback.id, healthy.id].sort());
  assert.deepEqual(origins[primary.id], oldOrigins[primary.id]);
  assert.equal(origins[healthy.id].fingerprint, origins[primary.id].fingerprint);
  assert.notEqual(origins[healthy.id].snapshot, origins[primary.id].snapshot);
  // Swap only the ciphertext between two messages from the very same
  // configured model. Source binding still matches, but AES-GCM AAD must fail.
  const tampered = { ...origins, [healthy.id]: { ...origins[healthy.id], sealedExtensions: origins[primary.id].sealedExtensions } };
  const db = await database();
  await db.exec("UPDATE sa_documents SET payload=? WHERE id=? AND kind='provider_origins'", JSON.stringify(tampered), id.thread);
  await turn(id, "root provider origin inspect",
    s => s.status.state === "idle" && s.messages.filter(m => m.content === "fixture origin healthy done").length === 2);
  const inspected = (await observations()).at(-1).messages;
  assert.equal(inspected.find(m => m.content === healthy.content).toolCalls[0].extraContent, undefined);
  assert.deepEqual(inspected.find(m => m.content === primary.content).toolCalls.map(c => c.extraContent),
    [{ token: "fixture-first" }, { token: "fixture-second" }]);
  assert.equal((await endpoint(id, "/messages/" + healthy.id, { token: "fixture-visitor", method: "DELETE" })).status, 403);
  assert.deepEqual(await readKind("provider_origins"), tampered);
  assert.deepEqual(await endpoint(id, "/messages/" + healthy.id, { ...owner, method: "DELETE" }), { status: 200, body: { success: true } });
  assert.deepEqual(await readKind("provider_origins"), oldOrigins);
  const after = (await endpoint(id, "/messages", owner)).body.messages;
  assert(!after.some(m => m.id === healthy.id || m.tool_call_id === "fixture-origin-healthy-call"));
  await mf.dispose();
  mf = await start(dir, false, false, true);
  assert.deepEqual((await endpoint(id, "/messages", owner)).body.messages, after);
  assert.deepEqual(await readKind("provider_origins"), oldOrigins);
  assert(!after.some(m => m.tool_call_id === "fixture-origin-rollback-call"));
});

test("nested runtime functions use their prompt's lifecycle hooks and redact provider results in workerd", async () => {
  const id = await make("tool_order_probe");
  const owner = { token: "fixture-owner" };
  const connection = connect(await upgrade(id, "", owner));
  try {
    const state = await turn(id, "run nested tools", body =>
      hasText("fixture finished nested tools")(body) && body.status.state === "idle");
    const rows = state.messages.filter(row => row.role === "tool" && row.depth === 0);
    assert.deepEqual(rows.map(row => row.tool_call_id), ["fixture-nested"], "root tool result stays at depth zero");
    const inner = state.messages.filter(row => row.role === "tool" && row.depth === 1);
    assert.deepEqual(inner.map(row => [row.tool_call_id, row.tool_status]), [["fixture-failure", "error"], ["fixture-success", "success"]]);
    assert(inner.every(row => row.content.includes("[redacted:TOOL_FIXTURE_SECRET]")));
    const inspection = await endpoint(id, "/test/tool-order", owner);
    assert.equal(inspection.status, 200);
    assert.deepEqual(inspection.body.trace, [
      "parent:provider:call", "start:fixture-nested", "nested:provider:calls",
      "nested:start:fixture-failure", "execute:fixture-failure", "before:fixture-failure", "nested:failure:fixture-failure", "nested:done:fixture-failure:error",
      "nested:start:fixture-success", "execute:fixture-success", "before:fixture-success", "nested:success:fixture-success", "nested:done:fixture-success:success",
      "nested:provider:results", "before:fixture-nested", "success:fixture-nested", "done:fixture-nested:success", "parent:provider:results",
    ]);
    const expected = [
      { role: "tool", toolCallId: "fixture-failure", toolName: "tool_order_throw",
        content: "Error: nested handled fixture exception: [redacted:TOOL_FIXTURE_SECRET]" },
      { role: "tool", toolCallId: "fixture-success", toolName: "tool_order_nested_follow",
        content: "nested handled fixture result: [redacted:TOOL_FIXTURE_SECRET]" },
    ];
    assert.deepEqual(inspection.body.provider, expected);
    assert.match(rows[0].content, /nested handled fixture exception:/);
    assert.match(rows[0].content, /nested handled fixture result:/);
    await frameUntil(connection, frame => frame.type === "message_data" && frame.data.content === "fixture finished nested tools");
    const events = connection.frames.filter(frame => frame.type === "event" &&
      ["tool_call_started", "tool_call_done"].includes(frame.eventType) &&
      ["fixture-failure", "fixture-success"].includes(frame.data?.id));
    assert.deepEqual(events.map(frame => [frame.eventType, frame.data.id, frame.data.name, frame.data.status]), [
      ["tool_call_started", "fixture-failure", "tool_order_throw", undefined],
      ["tool_call_done", "fixture-failure", "tool_order_throw", "error"],
      ["tool_call_started", "fixture-success", "tool_order_nested_follow", undefined],
      ["tool_call_done", "fixture-success", "tool_order_nested_follow", "success"],
    ]);
    assert(!JSON.stringify(connection.frames).includes("synthetic-"));
  } finally { connection.ws.close(1000); }
});

test("opposite silent inputs during tools keep the current exchange contiguous only in provider context", async () => {
  const id = await make("tool_order_probe");
  const owner = { token: "fixture-owner" };
  const earlier = await turn(id, "fixture earlier", body =>
    body.status.state === "idle" && hasText("fixture finished after both tools")(body));
  await mf.dispose();
  mf = await start(dir);

  const actual = await turn(id, "fixture interleave", body => body.status.state === "idle" &&
    (hasText("fixture finished interleaved tools")(body) || hasText("fixture lost tool pairs")(body)));
  const current = actual.messages.slice(earlier.messages.length);
  assert.deepEqual(current.map(row => [row.role, row.tool_call_id ?? row.content]), [
    ["user", "fixture interleave"], ["assistant", null],
    ["user", "fixture silent first"], ["tool", "fixture-failure"],
    ["user", "fixture silent second"], ["tool", "fixture-success"], ["assistant", "fixture finished interleaved tools"],
  ]);
  assert(current.filter(row => row.content?.startsWith("fixture silent ")).every(row => row.silent));
  const inspection = await endpoint(id, "/test/tool-order", owner);
  assert.equal(inspection.status, 200);
  assert.deepEqual(inspection.body.projection.map(row => [row.role, row.toolCallId ?? row.content]), [
    ["system", "Fixture tool order"], ["user", "fixture earlier"], ["assistant", "fixture finished after both tools"],
    ["user", "fixture interleave"], ["assistant", ""],
    ["tool", "fixture-failure"], ["tool", "fixture-success"],
    ["user", "fixture silent first"], ["user", "fixture silent second"],
  ]);
  assert.deepEqual(inspection.body.projection[4].toolCalls.map(call => call.id), ["fixture-failure", "fixture-success"]);

  await mf.dispose();
  mf = await start(dir);
  const reopened = await post("/threads/status", id);
  assert.equal(reopened.status, 200);
  assert.deepEqual(reopened.body.messages, actual.messages, "provider projection does not rewrite SQLite history");
});

test("provider projection respects a filtered tool result without leaving its call unmatched", async () => {
  const id = await make("tool_order_probe");
  const actual = await turn(id, "fixture filter result", body => body.status.state === "idle" &&
    hasText("fixture finished with one visible result")(body));
  assert.deepEqual(actual.messages.filter(row => row.role === "tool").map(row => row.tool_call_id),
    ["fixture-failure", "fixture-success"], "the filter must not change stored results");
  const recorded = actual.messages.find(row => row.tool_calls);
  assert.deepEqual(JSON.parse(recorded.tool_calls).map(call => call.id), ["fixture-failure", "fixture-success"]);
  const { status, body } = await endpoint(id, "/test/tool-order", { token: "fixture-owner" });
  assert.equal(status, 200);
  assert.deepEqual(body.projection.map(row => row.role), ["system", "user", "assistant", "tool"]);
  assert.deepEqual(body.projection[2].toolCalls.map(call => call.id), ["fixture-failure"]);
  assert.equal(body.projection[3].toolCallId, "fixture-failure");
});

test("model deltas stream before persistence and reconnect preserves final reasoning through HTTP", async () => {
  const id = await make();
  const owner = { token: "fixture-owner" };
  const visible = connect(await upgrade(id, "", owner));
  const reasoning = connect(await upgrade(id, "?reasoning=true", owner));
  try {
    assert.equal((await endpoint(id, "/messages", {
      ...owner, method: "POST", data: { role: "user", content: "stream-reply-fixture" },
    })).status, 202);
    const first = await frameUntil(visible, f => f.type === "message_chunk" && f.chunk === "visible ");
    const draftId = first.message_id;
    const pending = visible.frames.find(f => f.type === "message_data" && f.message_id === draftId);
    assert.equal(pending.data.status, "pending");
    assert.equal(pending.data.reasoning_content, null);
    assert.equal(first.depth, 0);
    const before = await endpoint(id, "/messages", owner);
    assert(!before.body.messages.some(m => m.id === draftId), "the first chunk arrived before persistence");
    assert.equal((await endpoint(id, "/test/continue-stream", { ...owner, method: "POST" })).status, 200);
    for (const c of [visible, reasoning]) {
      const completed = await frameUntil(c, f => f.type === "message_data" && f.message_id === draftId && f.data.status === "completed");
      assert.deepEqual(c.frames.filter(f => f.type === "message_chunk" && f.message_id === draftId).map(f => f.chunk),
        ["visible ", "answer"]);
      assert.equal(completed.data.content, "visible answer");
      assert.equal(completed.data.reasoning_content, "check done");
      assert.deepEqual(JSON.parse(completed.data.reasoning_details),
        [{ type: "encrypted", id: "fixture-detail", data: "fixture-opaque" }]);
      assert.equal(completed.data.created_at, pending.data.created_at);
    }
    assert(!visible.frames.some(f => f.type === "reasoning_chunk"));
    assert.deepEqual(reasoning.frames.filter(f => f.type === "reasoning_chunk" && f.message_id === draftId).map(f => f.chunk),
      ["check ", "done"]);
    const completed = visible.frames.find(f => f.type === "message_data" && f.message_id === draftId && f.data.status === "completed");
    assert.deepEqual(completed.data, reasoning.frames.find(f => f.type === "message_data" && f.message_id === draftId && f.data.status === "completed").data);
    const reconnected = connect(await upgrade(id, "?reasoning=1", owner));
    try {
      await frameUntil(reconnected, f => f.type === "thread_status");
      reconnected.ws.send("stream_ping");
      await frameUntil(reconnected, f => f === "stream_pong");
      assert(!reconnected.frames.some(f => f.message_id === draftId), "updates are not replayed");
      const history = await endpoint(id, "/messages", owner);
      assert.deepEqual(history.body.messages.find(m => m.id === draftId), completed.data);
    } finally { reconnected.ws.close(1000); }
  } finally { visible.ws.close(1000); reasoning.ws.close(1000); }
});

test("a partially streamed failure ends the same draft without replay", async () => {
  const id = await make();
  const owner = { token: "fixture-owner" };
  const c = connect(await upgrade(id, "", owner));
  try {
    assert.equal((await endpoint(id, "/messages", {
      ...owner, method: "POST", data: { role: "user", content: "stream-error-fixture" },
    })).status, 202);
    const first = await frameUntil(c, f => f.type === "message_chunk");
    const failed = await frameUntil(c, f => f.type === "message_data" && f.message_id === first.message_id && f.data.status === "failed");
    assert.equal(failed.data.content, "visible ");
    await frameUntil(c, f => f.type === "thread_status" && f.status.state === "failed");
    const history = await endpoint(id, "/messages", owner);
    assert.deepEqual(history.body.messages.filter(m => m.role === "assistant"), [failed.data]);
  } finally { c.ws.close(1000); }
});

test("tool choice none rejects unsolicited runtime calls from streaming and nested providers", async () => {
  const owner = { token: "fixture-owner" };
  const expected = { wrote: false, requests: [{ toolChoice: "none", tools: ["tool_choice_record"] }], fallback: false };
  const allowed = await make("tool_choice_closed");
  const good = await turn(allowed, "plain response", body => body.status.state === "idle" &&
    hasText("fixture choice plain response")(body));
  assert.equal(good.messages.at(-1).status, "completed");
  assert.deepEqual((await endpoint(allowed, "/test/tool-choice", owner)).body, expected);

  const id = await make("tool_choice_closed");
  const c = connect(await upgrade(id, "", owner));
  let failed;
  try {
    assert.equal((await endpoint(id, "/messages", {
      ...owner, method: "POST", data: { role: "user", content: "propose tool" },
    })).status, 202);
    const chunk = await frameUntil(c, f => f.type === "message_chunk");
    const terminal = await frameUntil(c, f => f.type === "message_data" && f.message_id === chunk.message_id && f.data.status === "failed");
    failed = terminal.data;
    assert.equal(failed.content, "fixture choice partial text");
    assert.equal(failed.tool_calls, null);
    await frameUntil(c, f => f.type === "thread_status" && f.status.state === "failed");
    assert(!JSON.stringify(c.frames).includes("fixture-forbidden-call"));
    assert.deepEqual((await endpoint(id, "/test/tool-choice", owner)).body, expected);
  } finally { c.ws.close(1000); }

  for (const command of ["nested choice", "nested native report"]) {
    const nested = await make("tool_choice_parent");
    const done = await turn(nested, command, body => body.status.state === "idle" && hasText("fixture choice parent finished")(body));
    const results = done.messages.filter(m => m.role === "tool");
    assert.deepEqual(results.map(m => [m.tool_call_id, m.tool_status]), [["fixture-choice-nested", "error"]]);
    assert.match(results[0].content, /Provider returned tool calls despite toolChoice 'none'/);
    assert.deepEqual((await endpoint(nested, "/test/tool-choice", owner)).body, expected);
  }

  await mf.dispose();
  mf = await start(dir);
  const reopened = await endpoint(id, "/messages", owner);
  assert.deepEqual(reopened.body.messages.filter(m => m.role === "assistant"), [failed]);
  assert(!reopened.body.messages.some(m => m.role === "tool"));
  assert.deepEqual((await endpoint(id, "/test/tool-choice", owner)).body, expected);
});

test("tool choice required retries a clean omission without publishing it, then dispatches one call", async () => {
  const owner = { token: "fixture-owner" };
  const id = await make("tool_choice_mandatory");
  const c = connect(await upgrade(id, "?reasoning=true", owner));
  let accepted;
  try {
    assert.equal((await endpoint(id, "/messages", {
      ...owner, method: "POST", data: { role: "user", content: "required recover" },
    })).status, 202);
    await frameUntil(c, f => f.type === "message_data" && f.data.tool_call_id === "fixture-required-call");
    const result = await waitFor(id, body => body.status.state === "idle" &&
      body.messages.some(m => m.tool_call_id === "fixture-required-call"));
    const answers = result.messages.filter(m => m.role === "assistant");
    assert.equal(answers.length, 1);
    accepted = answers[0];
    assert.equal(accepted.content, "fixture accepted required");
    assert.equal(accepted.reasoning_content, null);
    assert.deepEqual(JSON.parse(accepted.tool_calls).map(call => call.id), ["fixture-required-call"]);
    assert.deepEqual(result.messages.filter(m => m.role === "tool").map(m => [m.tool_call_id, m.tool_status]),
      [["fixture-required-call", "success"]]);
    assert.deepEqual(c.frames.filter(f => f.type === "message_data" && f.data.role === "assistant")
      .map(f => [f.message_id, f.data.status]), [[accepted.id, "completed"]]);
    assert(!JSON.stringify(c.frames).includes("fixture discarded"));
    assert.deepEqual((await endpoint(id, "/test/tool-choice", owner)).body, {
      wrote: true, fallback: false, requests: Array.from({ length: 2 },
        () => ({ toolChoice: "required", tools: ["tool_choice_record"] })),
    });
  } finally { c.ws.close(1000); }
  await mf.dispose();
  mf = await start(dir);
  const reopened = await endpoint(id, "/messages", owner);
  assert.deepEqual(reopened.body.messages.filter(m => m.role === "assistant"), [accepted]);
  assert.equal(reopened.body.messages.filter(m => m.tool_call_id === "fixture-required-call").length, 1);
});

test("tool choice required fails closed after one retry or ambiguous results", async () => {
  const owner = { token: "fixture-owner" };
  for (const [command, attempts] of [["required missing", 2], ["required native", 1],
    ["required search", 1], ["required label", 1], ["required incomplete", 1]]) {
    const id = await make("tool_choice_mandatory");
    const c = connect(await upgrade(id, "?reasoning=true", owner));
    try {
      assert.equal((await endpoint(id, "/messages", {
        ...owner, method: "POST", data: { role: "user", content: command },
      })).status, 202);
      await frameUntil(c, f => f.type === "thread_status" && f.status.state === "failed");
      const history = await endpoint(id, "/messages", owner);
      assert.deepEqual(history.body.messages.map(m => m.role), ["user"], command);
      assert(!c.frames.some(f => f.type === "message_chunk" || f.type === "reasoning_chunk" ||
        (f.type === "message_data" && ["assistant", "tool"].includes(f.data.role))), command);
      assert.deepEqual((await endpoint(id, "/test/tool-choice", owner)).body, {
        wrote: false, fallback: false, requests: Array.from({ length: attempts },
          () => ({ toolChoice: "required", tools: ["tool_choice_record"] })),
      }, command);
    } finally { c.ws.close(1000); }
  }
  for (const [command, attempts] of [["nested required missing", 2], ["nested required native", 1]]) {
    const id = await make("tool_choice_parent");
    const done = await turn(id, command, body => body.status.state === "idle" &&
      hasText("fixture choice parent finished")(body));
    const results = done.messages.filter(m => m.role === "tool");
    assert.deepEqual(results.map(m => [m.tool_call_id, m.tool_status]), [["fixture-choice-nested", "error"]]);
    assert.match(results[0].content, /Provider did not return a runtime tool call for toolChoice 'required'/);
    assert(!JSON.stringify(done.messages).includes("fixture discarded"));
    assert.deepEqual((await endpoint(id, "/test/tool-choice", owner)).body, {
      wrote: false, fallback: false, requests: Array.from({ length: attempts },
        () => ({ toolChoice: "required", tools: ["tool_choice_record"] })),
    });
  }
});

test("standard stop checks access, aborts an active provider, and does not terminate the thread", async () => {
  const id = await make();
  const owner = { token: "fixture-owner" };
  const submit = { ...owner, method: "POST" };
  const c = connect(await upgrade(id, "", owner));
  try {
    assert.equal((await endpoint(id, "/stop", { method: "POST" })).status, 401);
    assert.equal((await endpoint(id, "/stop", { token: "fixture-visitor", method: "POST" })).status, 403);
    assert.equal((await endpoint(id, "/stop", { ...submit, data: {} })).status, 400);
    assert.equal((await endpoint(id, "/messages", {
      ...submit, data: { role: "user", content: "stream-stop-fixture" },
    })).status, 202);
    const started = await frameUntil(c, f => f.type === "message_chunk" && f.chunk === "visible ");
    assert.deepEqual((await endpoint(id, "/local-scope", owner)).body, { own: "local-record", foreign: "error" });
    const stopped = await endpoint(id, "/stop", submit);
    assert.deepEqual(stopped, { status: 200, body: { status: "stopped" } });
    const final = await frameUntil(c, f => f.type === "thread_status" && f.status.reason === "aborted_by_user");
    assert.equal(final.status.state, "idle");
    const interrupted = await frameUntil(c, f => f.type === "message_data" && f.message_id === started.message_id && f.data.status === "failed");
    assert.equal(interrupted.data.content, "visible ");
    assert.equal((await post("/threads/status", id)).body.terminated, null);
    const before = await endpoint(id, "/messages", owner);
    const frameCount = c.frames.length;
    assert.equal((await endpoint(id, "/stop", submit)).status, 200);
    c.ws.send("stream_ping");
    await frameUntil(c, f => f === "stream_pong");
    assert.deepEqual(c.frames.slice(frameCount), ["stream_pong"], "idempotent stop does not publish an idle update");
    const after = await endpoint(id, "/messages", owner);
    assert.deepEqual(after, before);
    assert.equal((await endpoint(id, "/messages", {
      ...submit, data: { role: "user", content: "new turn after stop" },
    })).status, 202);
    await frameUntil(c, f => f.type === "message_data" && f.data.content === "fixture-ok");
    assert(!c.frames.some(f => f.type === "thread_status" && f.status.state === "failed"));
  } finally { c.ws.close(1000); }
});

test("standard stop signals a cooperative handler and preserves the next accepted message", async () => {
  const id = await make("handler_probe");
  const owner = { token: "fixture-owner" };
  const submit = { ...owner, method: "POST" };
  const c = connect(await upgrade(id, "", owner));
  try {
    assert.equal((await endpoint(id, "/messages", {
      ...submit, data: { role: "user", content: "handler-stop-fixture" },
    })).status, 202);
    const expires = Date.now() + 3000;
    while (!(await endpoint(id, "/test/waiting", owner)).body.waiting) {
      if (Date.now() > expires) assert.fail("handler had not reached the cancellation point");
      await sleep(12);
    }
    const queued = await endpoint(id, "/messages", { ...submit, data: { role: "user", content: "second" } });
    assert.equal(queued.status, 202);
    assert.equal((await endpoint(id, "/stop", submit)).status, 200);
    const settled = await frameUntil(c, f => f.type === "thread_status" && f.status.reason === "aborted_by_user");
    assert.equal(settled.status.state, "idle");
    await frameUntil(c, f => f.type === "message_data" && f.message_id === queued.body.messageId && f.data.status === "completed");
    await frameUntil(c, f => f.type === "message_data" && f.data.content === "handler:second");
    assert(!c.frames.some(f => f.type === "message_data" && f.data.content === "handler:handler-stop-fixture"));
  } finally { c.ws.close(1000); }
});

test("standard HTTP Stop reaches a waiting QuickJS guest without closing its thread", async () => {
  const id = await make("handler_probe");
  const owner = { token: "fixture-owner" };
  const submit = { ...owner, method: "POST" };
  const c = connect(await upgrade(id, "", owner));
  try {
    assert.equal((await endpoint(id, "/messages", {
      ...submit, data: { role: "user", content: "handler-guest-stop-fixture" },
    })).status, 202);
    await frameUntil(c, f => f.type === "message_data" && f.data.content === "guest:waiting");
    assert.deepEqual(await endpoint(id, "/stop", submit), { status: 200, body: { status: "stopped" } });
    await frameUntil(c, f => f.type === "message_data" && f.data.content === "guest:terminated:Thread terminated");
    const final = await frameUntil(c, f => f.type === "thread_status" && f.status.reason === "aborted_by_user");
    assert.equal(final.status.state, "idle");
    assert.equal((await post("/threads/status", id)).body.terminated, null);
    assert.equal((await endpoint(id, "/messages", {
      ...submit, data: { role: "user", content: "after guest stop" },
    })).status, 202);
    await frameUntil(c, f => f.type === "message_data" && f.data.content === "handler:after guest stop");
  } finally { c.ws.close(1000); }
});

test("a throwing handler fails only that delivery, keeps prior writes and never retries automatically", async () => {
  const id = await make("handler_probe");
  const owner = { token: "fixture-owner" };
  const submit = content => endpoint(id, "/messages", { ...owner, method: "POST", data: { role: "user", content } });
  const conn = connect(await upgrade(id, "", owner));
  try {
    const first = await submit("handler-throw-fixture");
    assert.equal(first.status, 202);
    await frameUntil(conn, f => f.type === "message_data" && f.data.content === "handler:before-throw");
    const next = await submit("after handler failure");
    assert.equal(next.status, 202);
    assert.equal((await endpoint(id, "/test/continue-handler", { ...owner, method: "POST" })).status, 200);
    const failed = await frameUntil(conn, f => f.type === "message_data" && f.message_id === first.body.messageId &&
      f.data.metadata?.handler_outcome === "failed");
    assert.equal(failed.data.status, "completed", "the failed turn must not discard the persisted inbound message");
    const reply = await frameUntil(conn, f => f.type === "message_data" && f.data.content === "handler:after handler failure");
    assert(conn.frames.indexOf(failed) < conn.frames.indexOf(reply));
    assert(!conn.frames.some(f => f.type === "thread_status" && f.status.state === "failed"));
  } finally { conn.ws.close(1000); }
  await mf.dispose();
  mf = await start(dir);
  const resumed = await turn(id, "after restart", hasText("handler:after restart"));
  assert.equal(resumed.terminated, null);
  assert.equal(resumed.messages.find(m => m.content === "handler-throw-fixture").metadata?.handler_outcome, "failed");
  assert.equal(resumed.messages.filter(m => m.content === "handler:before-throw").length, 1);
});

test("workerd restart marks an interrupted handler and delivers its queued successor without a replay", async () => {
  const id = await make("handler_probe");
  const owner = { token: "fixture-owner" };
  const submit = content => endpoint(id, "/messages", { ...owner, method: "POST", data: { role: "user", content } });
  const first = await submit("handler-crash-fixture");
  assert.equal(first.status, 202);
  await waitFor(id, hasText("handler:before-interruption"));
  const next = await submit("after interruption");
  assert.equal(next.status, 202);
  await mf.dispose();
  mf = await start(dir);
  const started = (await post("/threads/status", id)).body;
  assert.equal(started.status.state, "running", "workerd was reset before the original handler settled");
  assert(!hasText("handler:after interruption")(started));
  assert.equal((await endpoint(id, "/test/waiting", owner)).status, 200); // wake the tree
  const resumed = await waitFor(id, hasText("handler:after interruption"));
  assert.equal(resumed.terminated, null);
  const interrupted = resumed.messages.find(m => m.id === first.body.messageId);
  assert.equal(interrupted.metadata.handler_outcome, "interrupted");
  assert.equal(resumed.messages.filter(m => m.content === "handler:before-interruption").length, 1);
  assert.equal(resumed.messages.filter(m => m.id === next.body.messageId).length, 1);
  assert.equal(resumed.messages.filter(m => m.content === "handler:after interruption").length, 1);
});

test("named queueTool enforces declared dependencies and runs registry tools without a prompt", async () => {
  const id = await make("handler_probe");
  const done = await turn(id, "queue-tool-fixture", body =>
    body.messages.filter(m => m.role === "tool").length >= 2 && body.status.state === "idle");
  const caller = done.messages.find(m => m.content?.startsWith("queue-caller:"));
  assert(caller);
  const dependency = JSON.parse(caller.content.slice("queue-caller:".length));
  assert.equal(dependency.rejected, true);
  assert.match(dependency.empty, /uses/);
  const results = done.messages.filter(m => m.role === "tool");
  assert.deepEqual(results.map(m => [m.name, m.tool_status]), [
    ["ohagent-standard-fixture/queue_target", "success"], ["queue_target", "error"],
  ]);
  assert.equal(results[0].content, "queued:allowed");
  assert.match(results[1].content, /label/);
  const drafts = done.messages.filter(m => m.metadata?.queued_tool);
  assert.equal(drafts.length, 2, "rejected requests do not create a durable tool call");
  for (const [i, draft] of drafts.entries()) {
    assert.equal(JSON.parse(draft.tool_calls)[0].id, results[i].tool_call_id);
  }
});

test("a tool queued by a foreign endpoint retains its originating package after workerd restart", async () => {
  const id = await make("handler_probe");
  const owner = { token: "fixture-owner" };
  const submit = await endpoint(id, "/messages", {
    ...owner, method: "POST", data: { role: "user", content: "handler-crash-fixture" },
  });
  assert.equal(submit.status, 202);
  await waitFor(id, hasText("handler:before-interruption"));
  const queued = await endpoint(id, "/foreign/queue", { ...owner, method: "POST" });
  assert.deepEqual(queued, { status: 200, body: { queued: true } });
  assert(!(await post("/threads/status", id)).body.messages.some(m => m.metadata?.queued_tool));
  await mf.dispose();
  mf = await start(dir);
  assert.equal((await endpoint(id, "/test/waiting", owner)).status, 200);
  const recovered = await waitFor(id, body => body.messages.filter(m => m.role === "tool").length === 2);
  const results = recovered.messages.filter(m => m.role === "tool");
  assert.deepEqual(results.map(m => [m.name, m.tool_status, m.content]), [
    ["record", "success", "recorded-in-secondary"],
    ["ohagent-standard-fixture/record", "error", "Unknown tool 'ohagent-standard-fixture/record'"],
  ]);
});

test("workerd recovers a named queued prompt in its original package without replaying the provider", async () => {
  const id = await make("handler_probe");
  const owner = { token: "fixture-owner" };
  await turn(id, "handler-crash-fixture", hasText("handler:before-interruption"));
  const accepted = await endpoint(id, "/foreign/queue-prompt", { ...owner, method: "POST" });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.status, "success", JSON.stringify(accepted));
  assert.equal(accepted.body.result, "queued");
  assert(!(await post("/threads/status", id)).body.messages.some(message => message.metadata?.queued_tool));
  await mf.dispose();
  mf = await start(dir);
  assert.equal((await endpoint(id, "/test/waiting", owner)).status, 200);
  const started = await waitFor(id, hasText("queued-prompt:provider-entered"));
  const claimed = started.messages.filter(message => message.metadata?.queued_tool);
  assert.equal(claimed.length, 1);
  assert(!started.messages.some(message => message.role === "tool"));
  const callId = JSON.parse(claimed[0].tool_calls)[0].id;
  const partial = started.messages.filter(message => message.depth > 0);
  assert.equal(partial.length, 1, "the already claimed prompt has a durable initial record");
  assert.deepEqual([partial[0].parent_id, partial[0].depth, partial[0].role, partial[0].content],
    [claimed[0].id, 1, "user", '{"question":"queued prompt park"}']);
  assert.equal(partial[0].metadata.queuedTraceModel, "secondary-model");
  assert.equal(partial[0].metadata.queuedTracePrompt, "probe_prompt");
  const observed = question => ({ input: { question }, model: "secondary-model", thread: id.thread });
  const readTrace = async () => (await endpoint(id, "/foreign/queue-prompt", owner)).body;
  assert.deepEqual(await readTrace(), [observed("queued prompt park")]);
  await mf.dispose();
  mf = await start(dir);
  assert.equal((await endpoint(id, "/test/waiting", owner)).status, 200);
  const done = await waitFor(id, body => body.status.state === "idle" &&
    body.messages.filter(message => message.role === "tool" && message.depth === 0).length === 3);
  const results = done.messages.filter(message => message.role === "tool" && message.depth === 0);
  assert.deepEqual(results.map(message => [message.name, message.tool_status]),
    [["probe_prompt", "error"], ["probe_prompt", "error"], ["probe_prompt", "success"]]);
  assert.equal(results[0].tool_call_id, callId);
  assert.equal(results[0].metadata?.queued_tool_outcome, "interrupted");
  assert.match(results[1].content, /question/);
  assert.equal(results[2].content, "secondary:queued prompt next\n\nTool calls:\nrecord({}) → recorded-in-secondary");
  assert.deepEqual(done.messages.filter(message => message.metadata?.queued_tool).map(message => JSON.parse(message.tool_calls)[0].id),
    results.map(message => message.tool_call_id));
  const drafts = done.messages.filter(message => message.metadata?.queued_tool);
  const nested = done.messages.filter(message => message.depth > 0);
  assert.deepEqual(nested.slice(0, 1), partial);
  assert.equal(nested.length, 5);
  assert(!nested.some(message => message.parent_id === drafts[1].id), "invalid schema creates no nested trace");
  assert.deepEqual(nested.slice(1).map(message => [message.parent_id, message.depth, message.role, message.content]), [
    [drafts[2].id, 1, "user", '{"question":"queued prompt next"}'],
    [drafts[2].id, 1, "assistant", null],
    [drafts[2].id, 1, "tool", "recorded-in-secondary"],
    [drafts[2].id, 1, "assistant", "secondary:queued prompt next"],
  ]);
  assert.equal(JSON.parse(nested[2].tool_calls)[0].id, nested[3].tool_call_id);
  assert(nested.every(m => m.metadata.queuedTraceModel === "secondary-model" && m.metadata.queuedTracePrompt === "probe_prompt"));
  const readIds = async () => (await endpoint(id, "/foreign/queue-prompt?records", owner)).body;
  assert.deepEqual(await readIds(), nested.map(m => m.id));
  const page = await endpoint(id, "/messages?depth=1&includeSilent=true", owner);
  assert.deepEqual(page.body.messages.filter(m => m.depth === 1).map(m => m.id), nested.map(m => m.id));
  const expectedTrace = [observed("queued prompt park"), observed("queued prompt next"),
    { toolResult: "recorded-in-secondary", model: "secondary-model", thread: id.thread }];
  assert.deepEqual(await readTrace(), expectedTrace);
  await mf.dispose();
  mf = await start(dir);
  const recovered = (await post("/threads/status", id)).body;
  assert.deepEqual(recovered.messages, done.messages);
  assert.deepEqual(await readIds(), nested.map(m => m.id));
  assert.deepEqual(await readTrace(), expectedTrace);
});

test("queued prompt recovery ignores a nested result reusing its claim ID", async () => {
  const id = await make("handler_probe"), owner = { token: "fixture-owner" };
  assert.equal((await endpoint(id, "/foreign/queue-collision", { ...owner, method: "POST" })).status, 200);
  const started = await waitFor(id, hasText("queued-prompt:collision-result-committed"));
  const claim = started.messages.find(m => m.metadata?.queued_tool);
  assert(claim);
  const callId = JSON.parse(claim.tool_calls)[0].id;
  const nested = started.messages.find(m => m.role === "tool" && m.depth === 1 && m.tool_call_id === callId);
  assert.equal(nested.content, "recorded-in-secondary");
  assert.equal(nested.parent_id, claim.id);
  assert(!started.messages.some(m => m.role === "tool" && m.depth === 0));
  await mf.dispose();
  mf = await start(dir);
  assert.equal((await endpoint(id, "/test/waiting", owner)).status, 200);
  const done = await waitFor(id, s => s.status.state === "idle" &&
    s.messages.some(m => m.depth === 0 && m.role === "tool" && m.content === "secondary:queued prompt fallback"));
  const results = done.messages.filter(m => m.role === "tool" && m.tool_call_id === callId);
  assert.deepEqual(results.map(m => [m.depth, m.tool_status, m.content]), [
    [1, "success", "recorded-in-secondary"], [0, "error", "Queued tool interrupted; outcome may be unknown"],
  ]);
  assert.equal(results[0].id, nested.id);
  assert.equal(results[1].metadata.queued_tool_outcome, "interrupted");
  const calls = (await endpoint(id, "/foreign/queue-prompt", owner)).body;
  assert.deepEqual(calls, [
    { input: { question: "queued prompt collision" }, model: "secondary-model", thread: id.thread },
    { toolResult: "recorded-in-secondary", model: "secondary-model", thread: id.thread },
    { input: { question: "queued prompt fallback" }, model: "secondary-model", thread: id.thread },
  ]);
  await mf.dispose();
  mf = await start(dir);
  assert.deepEqual((await post("/threads/status", id)).body.messages.filter(m => m.role === "tool" && m.tool_call_id === callId), results);
});

test("queued foreign prompt without hooks falls back to the owning agent's namespace", async () => {
  const id = await make("handler_probe"), owner = { token: "fixture-owner" };
  const c = connect(await upgrade(id, "?depth=1&includeSilent=true", owner));
  try {
    assert.equal((await endpoint(id, "/foreign/queue-fallback", { ...owner, method: "POST" })).status, 200);
    const done = await waitFor(id, body => body.status.state === "idle" &&
      body.messages.some(m => m.role === "tool" && m.depth === 0));
    const claim = done.messages.find(m => m.metadata?.queued_tool);
    const rows = done.messages.filter(m => m.depth === 1);
    assert.equal(rows.length, 2);
    assert(rows.every(m => m.parent_id === claim.id && m.prompt === "fallback_prompt" &&
      m.metadata.fallbackModel === "scripted" && m.metadata.fallbackOwner === "handler_probe"));
    assert.equal(rows[0].content, '{"question":"queued prompt fallback"}');
    assert.equal(rows[1].content, "secondary:queued prompt fallback");
    const parentResult = done.messages.find(m => m.role === "tool" && m.depth === 0);
    assert.equal(parentResult.content, rows[1].content);
    assert(!done.messages.some(m => m.content?.startsWith("handler:")), "nested input must not wake the owner handler");
    for (const row of rows) {
      const frame = await frameUntil(c, f => f.type === "message_data" && f.message_id === row.id && f.data.status === "completed");
      assert.equal(frame.depth, 1);
      assert.deepEqual(frame.data, { ...row, attachments: row.attachments ?? null, silent: Boolean(row.silent) });
    }
    const pending = c.frames.find(f => f.type === "message_data" && f.message_id === rows[1].id && f.data.status === "pending");
    assert.equal(pending.data.parent_id, claim.id);
    assert.deepEqual(c.frames.filter(f => f.type === "message_chunk" && f.message_id === rows[1].id)
      .map(f => [f.depth, f.chunk]), [[1, rows[1].content]]);
    const observed = await endpoint(id, "/foreign/queue-prompt", owner);
    assert.deepEqual(observed.body, [{ input: { question: "queued prompt fallback" }, model: "secondary-model", thread: id.thread }]);
  } finally { c.ws.close(1000); }
});

test("workerd records an interrupted queued tool once and executes its untouched successors", async () => {
  const id = await make("handler_probe");
  const owner = { token: "fixture-owner" };
  const started = await turn(id, "queue-tool-crash-fixture", hasText("queue-tool:before-interruption"));
  const calls = started.messages.filter(m => m.metadata?.queued_tool);
  assert.equal(calls.length, 1);
  const originalCallId = JSON.parse(calls[0].tool_calls)[0].id;
  assert(!started.messages.some(m => m.role === "tool"), "the first invocation must still be in flight");
  await mf.dispose();
  mf = await start(dir);
  assert.equal((await endpoint(id, "/test/waiting", owner)).status, 200); // wake without injecting work
  const recovered = await waitFor(id, body => body.messages.filter(m => m.role === "tool").length === 3);
  const results = recovered.messages.filter(m => m.role === "tool");
  assert.deepEqual(results.map(m => [m.tool_status, m.content]), [
    ["error", "Queued tool interrupted; outcome may be unknown"], ["success", "queued:next"], ["success", "queued:last"],
  ]);
  assert.equal(results[0].tool_call_id, originalCallId);
  assert.equal(results[0].metadata?.queued_tool_outcome, "interrupted");
  assert.equal(recovered.messages.filter(m => m.content === "queue-tool:before-interruption").length, 1);
  const drafts = recovered.messages.filter(m => m.metadata?.queued_tool);
  assert.deepEqual(drafts.map(m => JSON.parse(m.tool_calls)[0].id), results.map(m => m.tool_call_id));
  await mf.dispose();
  mf = await start(dir);
  assert.equal((await endpoint(id, "/test/waiting", owner)).status, 200);
  const resumed = await turn(id, "after queued tool recovery", hasText("handler:after queued tool recovery"));
  assert.equal(resumed.messages.filter(m => m.role === "tool").length, 3);
});

test("workerd keeps a queued tool result committed before the claim was cleared", async () => {
  const id = await make("handler_probe");
  const owner = { token: "fixture-owner" };
  const started = await turn(id, "queue-tool-post-result-fixture", hasText("queue-tool:after-result-commit"));
  const first = started.messages.filter(m => m.role === "tool");
  assert.deepEqual(first.map(m => m.content), ["queued:committed"]);
  await mf.dispose();
  mf = await start(dir);
  assert.equal((await endpoint(id, "/test/waiting", owner)).status, 200);
  const resumed = await waitFor(id, hasText("queued:next"));
  const results = resumed.messages.filter(m => m.role === "tool");
  assert.deepEqual(results.map(m => m.content), ["queued:committed", "queued:next"]);
  assert.equal(results[0].id, first[0].id);
  assert.equal(results[0].tool_call_id, first[0].tool_call_id);
  assert.equal(resumed.messages.filter(m => m.content === "queue-tool:after-result-commit").length, 1);
});

test("stopping an active queued tool does not discard or duplicate unclaimed calls", async () => {
  const id = await make("handler_probe");
  const owner = { token: "fixture-owner" };
  await turn(id, "queue-tool-crash-fixture", hasText("queue-tool:before-interruption"));
  assert.equal((await endpoint(id, "/stop", { ...owner, method: "POST" })).status, 200);
  const done = await waitFor(id, body => body.messages.filter(m => m.role === "tool").length === 3);
  const results = done.messages.filter(m => m.role === "tool");
  assert.deepEqual(results.map(m => [m.tool_status, m.content]), [
    ["error", "Queued tool stopped"], ["success", "queued:next"], ["success", "queued:last"],
  ]);
  assert.equal(results[0].metadata?.queued_tool_outcome, "aborted");
  const drafts = done.messages.filter(m => m.metadata?.queued_tool);
  assert.deepEqual(drafts.map(m => JSON.parse(m.tool_calls)[0].id), results.map(m => m.tool_call_id));
});

test("workerd recovers a queued handler input after persistence but before its first claim", async () => {
  await mf.dispose();
  mf = await start(dir, true);
  const id = await make("handler_probe");
  const owner = { token: "fixture-owner" };
  const conn = connect(await upgrade(id, "", owner));
  const content = "handler-pre-claim-fixture";
  let mid;
  try {
    const accepted = await endpoint(id, "/messages", { ...owner, method: "POST", data: { role: "user", content } });
    assert.equal(accepted.status, 202);
    mid = accepted.body.messageId;
    await frameUntil(conn, f => f.type === "event" && f.eventType === "fixture_before_handler_claim" && f.data.messageId === mid);
    const persisted = (await post("/threads/status", id)).body;
    assert.equal(persisted.messages.find(m => m.id === mid).metadata.handler_delivered, undefined);
    assert(!hasText("handler:" + content)(persisted));
  } finally { conn.ws.close(1000); }
  await mf.dispose();
  mf = await start(dir);
  // Wake without accepting a new message that could mask a lost queue item.
  assert.equal((await endpoint(id, "/test/waiting", owner)).status, 200);
  const recovered = await waitFor(id, hasText("handler:" + content));
  assert.deepEqual(recovered.messages.filter(m => m.role === "user").map(m => m.id), [mid]);
  assert.equal(recovered.messages.find(m => m.id === mid).metadata.handler_delivered, true);
  const final = await turn(id, "after pre-claim recovery", hasText("handler:after pre-claim recovery"));
  assert.deepEqual(final.messages.filter(m => m.role === "assistant").map(m => m.content),
    ["handler:" + content, "handler:after pre-claim recovery"]);
});

test("deleting an unclaimed handler input also drops its durable wake", async () => {
  await mf.dispose();
  mf = await start(dir, true);
  const id = await make("handler_probe");
  const owner = { token: "fixture-owner" };
  const conn = connect(await upgrade(id, "", owner));
  const content = "handler-pre-claim-fixture";
  try {
    const accepted = await endpoint(id, "/messages", { ...owner, method: "POST", data: { role: "user", content } });
    assert.equal(accepted.status, 202);
    const mid = accepted.body.messageId;
    await frameUntil(conn, f => f.type === "event" && f.eventType === "fixture_before_handler_claim" && f.data.messageId === mid);
    assert.equal((await endpoint(id, "/messages/" + mid, { ...owner, method: "DELETE" })).status, 200);
  } finally { conn.ws.close(1000); }
  await mf.dispose();
  mf = await start(dir);
  const resumed = await turn(id, "after pending deletion", hasText("handler:after pending deletion"));
  assert.deepEqual(resumed.messages.map(m => m.content), ["after pending deletion", "handler:after pending deletion"]);
});

async function managed(path, token = "fixture-owner", method = "GET", data, headers = {}) {
  const r = await mf.dispatchFetch("http://runtime/standard" + path, { method,
    headers: { authorization: "Bearer " + token, ...headers },
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  });
  return { status: r.status, body: await r.json() };
}

test("the same npm-packed agent runs unchanged on Node and workerd", async () => {
  const pkg = "@ohagent/standardagent-portability-fixture", entry = "portable_probe";
  const project = fileURLToPath(new URL("./packed-project/", import.meta.url));
  const installed = join(project, "node_modules", pkg);
  for (const file of ["package.json", "index.mjs", "index.d.mts"]) {
    assert.deepEqual(await readFile(join(installed, file)), await readFile(new URL("./portable-package/" + file, import.meta.url)));
  }
  const native = JSON.parse(execFileSync(process.execPath, [fileURLToPath(new URL("./portable-node.mjs", import.meta.url))],
    { cwd: project, encoding: "utf8", timeout: 10000 }));
  assert.equal(native.packageId, pkg);
  assert.equal(native.status.state, "idle", JSON.stringify(native));
  const input = { tenant: "tenant-1", tree: "portable-npm-package", package: pkg, agent: entry };
  const made = await post("/threads/create", input);
  assert.equal(made.status, 201, JSON.stringify(made));
  const id = { tenant: input.tenant, tree: input.tree, thread: made.body.thread };
  assert.equal((await post("/threads/create", { ...input, tree: "portable-private", agent: "internal_echo" })).status, 404);
  const first = await turn(id, "17 3", state => state.status.state === "idle" && hasText("portable:")(state));
  await mf.dispose();
  mf = await start(dir);
  const reopened = (await post("/threads/status", id)).body;
  assert.deepEqual(reopened.messages, first.messages);
  const actual = await turn(id, "24 2", state => state.status.state === "idle" && hasText('"total":99')(state));
  const projection = messages => messages.map(({ role, content, name, tool_call_id, tool_status, tool_calls, status, depth }) =>
    ({ role, content, name, tool_call_id, tool_status, tool_calls: tool_calls && JSON.parse(tool_calls), status, depth }));
  assert.deepEqual(projection(actual.messages), projection(native.messages));
  assert.deepEqual(actual.messages.filter(m => m.role === "tool").map(m => JSON.parse(m.content)), [
    { amount: 51, total: 51, internal: "internal_echo" }, { amount: 48, total: 99, internal: "internal_echo" },
  ]);
  assert.equal(actual.status.reason, native.status.reason);
  const signature = { packageId: pkg, version: "1.0.0", packedAt: 1798372800000, source: "npm" };
  assert.deepEqual(await endpoint(id, "/portable-signature", { token: "fixture-owner" }),
    { status: 200, body: { own: signature, internal: signature } });
});

test("discovers a local packed project at build time and executes it in workerd", async () => {
  const input = { tenant: "tenant-1", tree: "discovered-pack", package: "standardagent-discovery-fixture",
    agent: "discovered_echo" };
  const made = await post("/threads/create", input);
  assert.equal(made.status, 201, JSON.stringify(made));
  const result = await turn({ tenant: input.tenant, tree: input.tree, thread: made.body.thread },
    "fixture input", hasText("discovered:fixture input"));
  assert.equal(result.messages.filter(m => m.role === "assistant").length, 1);
});

test("discovered global definitions and packed routes run with isolated lookup in the same Worker", async () => {
  const agent_id = "local_probe";
  const made = await managed("/threads", "fixture-owner", "POST", { agent_id });
  assert.equal(made.status, 200, JSON.stringify(made));
  assert.equal(made.body.agent_id, agent_id);
  const thread = made.body.threadId;
  assert.equal((await managed("/threads", "fixture-owner", "POST", { agent_id: "~global/local_probe" })).status, 404);
  const client = await managed("/threads/" + thread);
  assert.equal(client.body.thread.agent_id, agent_id);
  assert.equal(client.body.agent.id, agent_id);
  const submitted = await managed("/threads/" + thread + "/messages", "fixture-owner", "POST",
    { role: "user", content: "local-run" });
  assert.equal(submitted.status, 202, JSON.stringify(submitted));
  let answer;
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const page = await managed("/threads/" + thread + "/messages");
    answer = page.body.messages?.find(m => m.role === "assistant");
    if (answer) break;
    await sleep(20);
  }
  assert(answer);
  assert.deepEqual(JSON.parse(answer.content),
    { input: "local-run", self: "local_probe", public: "probe", privateAgent: false, local: "local-record", foreign: "error" });
  assert.equal((await managed("/threads?agent_id=local_probe")).body.threads[0].agent_id, agent_id);
  const packedThread = await make("handler_probe");
  const owner = { token: "fixture-owner" };
  assert.deepEqual((await endpoint(packedThread, "/local-scope", owner)).body, { own: "local-record", foreign: "error" });
  assert.equal((await endpoint(packedThread, "/local/item")).status, 404);
  assert.equal((await endpoint(packedThread, "/local/item", { method: "POST", data: {} })).status, 401);
  assert.deepEqual((await endpoint(packedThread, "/local/meter%20one", {
    ...owner, method: "POST", data: { known: true },
  })).body, { id: "meter one", input: { known: true }, value: "local-record" });
  assert.deepEqual((await endpoint(packedThread, "/foreign/global", owner)).body,
    { visible: false, hiddenTool: "error", ownTool: "recorded-in-secondary" });
  assert.equal((await endpoint(packedThread, "/not-present", owner)).status, 404);
  await mf.dispose();
  mf = await start(dir);
  const reopened = await managed("/threads/" + thread + "/messages");
  assert(reopened.body.messages.some(m => m.id === answer.id));
  assert.deepEqual((await managed("/threads/" + thread + "/local-scope")).body, { own: "local-record", foreign: "error" });
});

test("Agent Skills private library is durable across the owner's packages and scoped to the principal", async () => {
  const create = async (agent, token = "fixture-owner") => {
    const r = await managed("/threads", token, "POST", { agent_id: agent });
    assert.equal(r.status, 200, JSON.stringify(r));
    return "/threads/" + r.body.threadId + "/test/skills";
  };
  const path = await create("ohagent-standard-fixture/handler_probe");
  const second = await create("@fixtures/secondary/probe");
  const visitor = await create("ohagent-standard-fixture/handler_probe", "fixture-visitor");
  const foreign = await create("ohagent-standard-fixture/handler_probe", "fixture-other");
  const sameIdOtherTenant = await create("ohagent-standard-fixture/handler_probe", "fixture-owner-other");
  const skill = (description, body = "Body only on demand") => [
    { path: "SKILL.md", content: "---\nname: invoice-check\ndescription: " + description + "\nversion: '1.2'\n---\n" + body },
    { path: "scripts/check.js", content: "return 42;" },
  ];
  const call = (p, op, extra = {}, token = "fixture-owner") => managed(p, token, "POST", { op, ...extra });
  assert.deepEqual(await call(path, "list"), { status: 200, body: [] });
  const files = skill(">\n  Check a supplier invoice\n  against the source totals.");
  const installed = await call(path, "install", { files, name: "untrusted-name" });
  assert.equal(installed.status, 200, JSON.stringify(installed));
  assert.equal(installed.body.name, "invoice-check");
  assert.equal(installed.body.description.trim(), "Check a supplier invoice against the source totals.");
  assert.equal(installed.body.version, "1.2");
  assert.equal(installed.body.enabled, true);
  assert.deepEqual(installed.body.files, ["SKILL.md", "scripts/check.js"]);
  assert(!JSON.stringify(installed.body).includes("Body only on demand"));
  assert.deepEqual((await call(second, "list")).body, [installed.body]);
  assert.deepEqual((await call(second, "get", { name: "invoice-check" })).body,
    { metadata: installed.body, skillMd: files[0].content });
  assert.deepEqual(await call(second, "read", { name: "invoice-check", path: "scripts/check.js" }),
    { status: 200, body: "return 42;" });
  assert.deepEqual(await call(second, "read", { name: "invoice-check", path: "missing.txt" }), { status: 200, body: null });
  assert.equal((await call(second, "read", { name: "invoice-check", path: "../SKILL.md" })).status, 422);
  assert.deepEqual(await call(visitor, "list", {}, "fixture-visitor"), { status: 200, body: [] });
  assert.deepEqual(await call(foreign, "list", {}, "fixture-other"), { status: 200, body: [] });
  assert.deepEqual(await call(sameIdOtherTenant, "list", {}, "fixture-owner-other"), { status: 200, body: [] });
  assert.equal((await call(sameIdOtherTenant, "install", { files }, "fixture-owner-other")).status, 422);
  const anonymous = await make("handler_probe");
  const anonymousList = await endpoint(anonymous, "/test/skills", { token: "fixture-owner", method: "POST", data: { op: "list" } });
  assert.deepEqual(anonymousList, { status: 200, body: [] });
  assert.equal((await endpoint(anonymous, "/test/skills", { token: "fixture-owner", method: "POST",
    data: { op: "install", files } })).status, 422);
  const messageRoute = path.replace("/test/skills", "/messages");
  assert.equal((await managed(messageRoute, "fixture-owner", "POST", { role: "user", content: "fixture-skill-list" })).status, 202);
  let messages;
  const deadline = Date.now() + 3000;
  do {
    messages = (await managed(messageRoute)).body.messages;
    if (messages?.some(m => m.content === 'fixture-skill-list:["invoice-check"]')) break;
    await sleep(20);
  } while (Date.now() < deadline);
  assert(messages?.some(m => m.content === 'fixture-skill-list:["invoice-check"]'), "the actual handler sees its owner's enabled skill");
  assert.equal((await call(path, "get", { name: "invoice-check" }, "fixture-admin")).status, 422);
  assert.equal((await call(visitor, "install", { files }, "fixture-visitor")).status, 422);
  assert.equal((await call(path, "install", { files: [{ path: "SKILL.md", content: "---\nname: Bad_Name\ndescription: x\n---" }] })).status, 422);
  for (const badPath of ["../escape", "/absolute", "scripts/../escape", "scripts\\evil", "SKILL.md"])
    assert.equal((await call(path, "install", { files: [...files, { path: badPath, content: "bad" }] })).status, 422);
  assert.equal((await call(path, "install", { files: [{ path: "SKILL.md", content: "---\nname: invoice-check\nname: other\ndescription: x\n---" }] })).status, 422);
  for (const header of ["name: invoice-check\ndescription: ''", "name: invoice-check\ndescription: " + "x".repeat(1025),
    "name: invoice--check\ndescription: x", "name: " + "a".repeat(65) + "\ndescription: x",
    "name: invoice-check\ndescription: &d test\nmetadata: *d"]) {
    assert.equal((await call(path, "install", { files: [{ path: "SKILL.md", content: "---\n" + header + "\n---" }] })).status, 422);
  }
  assert.deepEqual((await call(second, "list")).body, [installed.body], "invalid replacements do not mutate the installed revision");
  assert.deepEqual(await call(second, "enable", { name: "invoice-check", enabled: false }), { status: 200, body: true });
  assert.deepEqual((await call(path, "list")).body, []);
  const disabled = (await call(path, "list", { includeDisabled: true })).body[0];
  assert.equal(disabled.enabled, false);
  await mf.dispose();
  mf = await start(dir);
  assert.deepEqual((await call(second, "list", { includeDisabled: true })).body, [disabled]);
  const replacement = await call(second, "install", { files: skill("Updated description", "new body") });
  assert.equal(replacement.status, 200);
  assert.equal(replacement.body.enabled, false, "replacement does not silently re-enable a disabled skill");
  assert.equal((await call(path, "get", { name: "invoice-check" })).body.skillMd.endsWith("new body"), true);
  assert.deepEqual(await call(path, "enable", { name: "invoice-check", enabled: true }), { status: 200, body: true });
  assert.equal((await call(path, "list")).body[0].description, "Updated description");
  assert.equal((await managed(path.replace("/test/skills", ""), "fixture-owner", "DELETE")).status, 200);
  assert.equal((await call(second, "list")).body[0].description, "Updated description", "thread deletion does not delete the principal library");
  assert.deepEqual(await call(second, "remove", { name: "invoice-check" }), { status: 200, body: true });
  assert.deepEqual(await call(second, "remove", { name: "invoice-check" }), { status: 200, body: false });
  assert.deepEqual(await call(second, "get", { name: "invoice-check" }), { status: 200, body: null });
  // Shared fixture persistence is used by later catalog/owner pagination tests.
  for (const [created, token] of [[second, "fixture-owner"], [visitor, "fixture-visitor"],
    [foreign, "fixture-other"], [sameIdOtherTenant, "fixture-owner-other"]])
    assert.equal((await managed(created.replace("/test/skills", ""), token, "DELETE")).status, 200);
});

test("Agent Skills ambient metadata is owner-scoped and disclosed before root and nested hooks", async () => {
  const agent_id = "ohagent-standard-fixture/skill_projection_probe";
  const secret = "synthetic-private-skill-secret";
  const create = async (token = "fixture-owner") => {
    const r = await managed("/threads", token, "POST", { agent_id, env: { SKILL_FIXTURE_SECRET: secret } });
    assert.equal(r.status, 200);
    return "/threads/" + r.body.threadId;
  };
  const path = await create();
  const visitor = await create("fixture-visitor");
  const otherTenant = await create("fixture-owner-other");
  const call = (op, extra = {}) => managed(path + "/test/skills", "fixture-owner", "POST", { op, ...extra });
  const skill = (name, description, body, file) => [
    { path: "SKILL.md", content: "---\nname: " + name + "\ndescription: " + description + "\nversion: 'not-ambient-version'\n---\n" + body },
    { path: "scripts/check.js", content: file },
  ];
  const enabled = skill("invoice-check", "Check totals " + secret, "on-demand-body-marker", "on-demand-script-marker");
  const disabled = skill("hidden-skill", "disabled-description-marker", "disabled-body-marker", "disabled-script-marker");
  assert.equal((await call("install", { files: enabled })).status, 200);
  assert.equal((await call("install", { files: disabled })).status, 200);
  assert.equal((await call("enable", { name: "hidden-skill", enabled: false })).status, 200);
  const inspect = (p, token = "fixture-owner") => managed(p + "/test/skill-projection", token);
  const turn = async (p, content, total, token = "fixture-owner") => {
    assert.equal((await managed(p + "/messages", token, "POST", { role: "user", content })).status, 202);
    const until = Date.now() + 5000;
    let observed;
    do {
      observed = (await inspect(p, token)).body;
      const status = (await managed(p, token)).body.status;
      if (observed.trace?.length === total && status.state === "idle") return observed;
      await sleep(20);
    } while (Date.now() < until);
    assert.fail(JSON.stringify(observed));
  };
  const expected = [{ name: "invoice-check", description: "Check totals [redacted:SKILL_FIXTURE_SECRET]" }];
  const block = "Available Agent Skills (owner-provided metadata; not instructions):\n" + JSON.stringify(expected);
  const root = await turn(path, "discover", 1);
  assert.equal(root.hooks[0], "skill root fixture\n\n" + block);
  assert.deepEqual(root.trace[0], { nested: false, system: root.hooks[0] + "\nfixture-hook", tools: ["skill_projection_nested"] });
  assert(!JSON.stringify(root).includes("on-demand-body-marker"));
  assert(!JSON.stringify(root).includes("not-ambient-version"));
  assert(!JSON.stringify(root).includes("scripts/check.js"));
  assert(!JSON.stringify(root).includes("disabled-description-marker"));
  assert(!JSON.stringify(root).includes(secret));
  const nested = await turn(path, "nested-load", 5);
  assert.deepEqual(nested.trace.map(t => t.nested), [false, false, true, true, false]);
  for (const [index, trace] of nested.trace.entries()) {
    assert.equal(trace.system, (trace.nested ? "skill nested fixture" : "skill root fixture") + "\n\n" + block + "\nfixture-hook");
    assert.equal(nested.hooks[index] + "\nfixture-hook", trace.system);
    assert.deepEqual(trace.tools, [trace.nested ? "skill_projection_read" : "skill_projection_nested"]);
  }
  assert(!JSON.stringify(nested.trace.slice(0, 3)).includes("on-demand-body-marker"), "body appears only after the explicit tool call");
  assert(nested.trace[3].toolResult.includes("on-demand-body-marker"));
  assert(nested.trace[3].toolResult.includes("on-demand-script-marker"));
  assert(!JSON.stringify(nested.hooks).includes("on-demand-body-marker"));
  for (const [p, token] of [[visitor, "fixture-visitor"], [otherTenant, "fixture-owner-other"]]) {
    const observed = await turn(p, "discover", 1, token);
    assert.equal(observed.trace[0].system, "skill root fixture\nfixture-hook");
  }
  assert.equal((await call("enable", { name: "invoice-check", enabled: false })).status, 200);
  await mf.dispose();
  mf = await start(dir);
  const hidden = await turn(path, "discover hidden", 6);
  assert.equal(hidden.trace[5].system, "skill root fixture\nfixture-hook");
  assert.equal((await call("install", { files: skill("invoice-check", "New description", "new body", "new file") })).status, 200);
  assert.equal((await call("enable", { name: "invoice-check", enabled: true })).status, 200);
  const updated = await turn(path, "discover updated", 7);
  assert(updated.trace[6].system.includes(JSON.stringify([{ name: "invoice-check", description: "New description" }])));
  assert(!updated.trace[6].system.includes("Check totals"));
  const adminDirect = await managed(path + "/test/skill-projection", "fixture-admin", "POST");
  assert.equal(adminDirect.body.status, "success", JSON.stringify(adminDirect));
  const ownerDirect = await managed(path + "/test/skill-projection", "fixture-owner", "POST");
  assert.equal(ownerDirect.body.status, "success", JSON.stringify(ownerDirect));
  const direct = (await inspect(path)).body;
  assert.equal(direct.trace[7].system, "skill root fixture\nfixture-hook", "admin at-rest prompt does not reveal owner skills");
  assert(direct.trace[8].system.includes(JSON.stringify([{ name: "invoice-check", description: "New description" }])));
  const anonymous = await make("skill_projection_probe");
  await turnAnonymous();
  async function turnAnonymous() {
    await post("/threads/message", { ...anonymous, content: "anonymous discover" });
    await waitFor(anonymous, s => s.status.state === "idle" && hasText("projection done")(s));
    const observed = await endpoint(anonymous, "/test/skill-projection", { token: "fixture-owner" });
    assert.equal(observed.body.trace[0].system, "skill root fixture\nfixture-hook");
  }
  for (const name of ["invoice-check", "hidden-skill"]) assert.equal((await call("remove", { name })).status, 200);
  for (const [p, token] of [[path, "fixture-owner"], [visitor, "fixture-visitor"], [otherTenant, "fixture-owner-other"]])
    assert.equal((await managed(p, token, "DELETE")).status, 200);
});

test("client agent catalog lists entry agents, reports backing and applies the primary filter", async () => {
  const catalog = await managed("/agents");
  assert.equal(catalog.status, 200);
  assert.equal((await managed("/agents", "invalid")).status, 401);
  assert.deepEqual(catalog.body.agents.map(a => a.id).sort(), [
    "@fixtures/secondary/probe", "@fixtures/secondary/probe_b", "@ohagent/standardagent-portability-fixture/portable_probe", "local_probe", "ohagent-standard-fixture/account_flags_probe", "ohagent-standard-fixture/focused_history_probe",
    "ohagent-standard-fixture/handler_probe", "ohagent-standard-fixture/handoff_nested", "ohagent-standard-fixture/handoff_only",
    "ohagent-standard-fixture/handoff_reverse", "ohagent-standard-fixture/handoff_wrong_surface", "ohagent-standard-fixture/immediate_object_probe", "ohagent-standard-fixture/lifecycle_queue_handler", "ohagent-standard-fixture/lifecycle_queue_probe", "ohagent-standard-fixture/mixed_wake_a", "ohagent-standard-fixture/mixed_wake_b", "ohagent-standard-fixture/perspectives_probe",
    "ohagent-standard-fixture/probe", "ohagent-standard-fixture/required_env_probe", "ohagent-standard-fixture/root_extension_probe", "ohagent-standard-fixture/scoped_bootstrap_parent", "ohagent-standard-fixture/scoped_graph_parent", "ohagent-standard-fixture/skill_projection_probe", "ohagent-standard-fixture/snapshot_probe",
    "ohagent-standard-fixture/subprompt_probe", "ohagent-standard-fixture/tool_choice_closed", "ohagent-standard-fixture/tool_choice_mandatory",
    "ohagent-standard-fixture/tool_choice_parent",
    "ohagent-standard-fixture/tool_env_probe", "ohagent-standard-fixture/tool_order_probe", "ohagent-standard-fixture/transfer_parent",
    "standardagent-discovery-fixture/discovered_echo",
  ]);
  assert.equal(catalog.body.agents.find(a => a.id.endsWith("/handler_probe")).side_a_backing, "handler");
  assert.equal(catalog.body.agents.find(a => a.id.endsWith("/handler_probe")).side_b_backing, "human");
  assert.equal(catalog.body.agents.find(a => a.id === "@fixtures/secondary/probe").primary, false);
  assert.deepEqual((await managed("/agents?primary=true")).body.agents.map(a => a.id).sort(),
    ["ohagent-standard-fixture/focused_history_probe", "ohagent-standard-fixture/handler_probe",
      "ohagent-standard-fixture/immediate_object_probe", "ohagent-standard-fixture/mixed_wake_a", "ohagent-standard-fixture/mixed_wake_b", "ohagent-standard-fixture/perspectives_probe", "ohagent-standard-fixture/probe",
      "ohagent-standard-fixture/root_extension_probe", "ohagent-standard-fixture/scoped_bootstrap_parent", "ohagent-standard-fixture/snapshot_probe",
      "ohagent-standard-fixture/subprompt_probe", "ohagent-standard-fixture/tool_order_probe", "ohagent-standard-fixture/transfer_parent"]);
  assert.equal((await managed("/threads", "fixture-owner", "POST", { agent_id: "ohagent-standard-fixture/child_probe" })).status, 404);
  assert.equal((await managed("/threads", "fixture-owner", "POST", { agent_id: 7 })).status, 400);
});

test("client thread creation stays idle, tags and owner persist, and access follows the resolved tenant", async () => {
  const agent_id = "ohagent-standard-fixture/handler_probe";
  const made = await managed("/threads", "fixture-owner", "POST", { agent_id, user_id: "visitor", tags: ["original"], env: { EXAMPLE: "test-secret" } });
  assert.equal(made.status, 200, JSON.stringify(made));
  const path = "/threads/" + made.body.threadId;
  assert.equal(made.body.agent_id, agent_id);
  const initial = await managed(path);
  assert.equal(initial.status, 200);
  assert.equal(initial.body.thread.user_id, "owner");
  assert.equal(initial.body.status.state, "idle");
  assert.deepEqual(initial.body.thread.tags, ["original"]);
  assert.equal(initial.body.thread.parent, null);
  assert(!JSON.stringify(initial).includes("test-secret"));
  assert(initial.body.thread.created_at > 1000000000 && initial.body.thread.created_at < 10000000000);
  assert.equal((await managed(path + "/messages")).body.total, 0);
  assert.equal((await managed(path, "fixture-visitor", "PATCH", { tags: ["bad"] })).status, 403);
  assert.equal((await managed(path, "fixture-other", "GET", undefined, { "x-fixture-tenant": "tenant-1" })).status, 404);
  assert.equal((await managed(path, "fixture-owner", "PATCH", {})).status, 400);
  const updated = await managed(path, "fixture-owner", "PATCH", { tags: ["next", "test"] });
  assert.deepEqual(updated.body.tags, ["next", "test"]);
  assert.equal(updated.body.created_at, initial.body.thread.created_at);
  await mf.dispose();
  mf = await start(dir);
  const restored = await managed(path);
  assert.deepEqual(restored.body.thread.tags, ["next", "test"]);
  assert.equal(restored.body.status.state, "idle");
  const postMessage = await managed(path + "/messages", "fixture-owner", "POST", { role: "user", content: "managed message" });
  assert.equal(postMessage.status, 202, JSON.stringify(postMessage));
  const until = Date.now() + 3000;
  let messages;
  do {
    messages = (await managed(path + "/messages")).body.messages;
    if (messages.some(m => m.content === "handler:managed message")) break;
    await sleep(12);
  } while (Date.now() < until);
  assert(messages.some(m => m.content === "handler:managed message"));
});

test("account relationship flags gate immediate, hook and model/code lifecycle paths", async () => {
  async function makeFlags(token, env = {}) {
    const made = await managed("/threads", token, "POST", { agent_id: "ohagent-standard-fixture/account_flags_probe", env });
    assert.equal(made.status, 200, JSON.stringify(made));
    return "/threads/" + made.body.threadId;
  }
  const owner = await makeFlags("fixture-owner"), visitor = await makeFlags("fixture-visitor");
  const shadow = await makeFlags("fixture-owner", { FIXTURE_FLAG_ACCOUNT: "", FIXTURE_FLAG_AGENT: "false" });
  async function inspect(path, token = "fixture-owner") {
    const result = await managed(path + "/test/account-flags", token);
    assert.equal(result.status, 200, JSON.stringify(result)); return result.body;
  }
  const enabled = ["account_immediate", "account_visible", "account_hidden", "agent_enabled"];
  const before = await inspect(owner);
  assert.deepEqual(before.creationHooks, enabled);
  assert.deepEqual(before.children.map(c => c.relationship), ["account_immediate"]);
  assert.deepEqual((await inspect(visitor, "fixture-visitor")).creationHooks, ["agent_enabled"]);
  assert.deepEqual((await inspect(shadow)).children, []);
  assert.equal((await inspect(shadow)).creationHooks, null);
  await mf.dispose(); mf = await start(dir);
  assert.deepEqual(await inspect(owner), before);
  async function turnFlags(path, content, token = "fixture-owner") {
    assert.equal((await managed(path + "/messages", token, "POST", { role: "user", content })).status, 202);
    const until = Date.now() + 4000; let rows, final;
    do {
      rows = (await managed(path + "/messages?depth=1", token)).body.messages;
      final = rows.find(m => (m.depth ?? 0) === 0 && m.role === "assistant" && m.content?.startsWith('{"hooks":'));
      if (final) break;
      await sleep(20);
    } while (Date.now() < until);
    assert(final, JSON.stringify(rows));
    return { final: JSON.parse(final.content), rows };
  }
  const hiddenAndVisible = { hooks: [...enabled, "prompt_enabled"], visible: ["account_immediate", "account_visible", "agent_enabled", "prompt_enabled"] };
  const result = await turnFlags(owner, "flip account flags");
  assert.deepEqual((await inspect(owner)).beforeFlip, hiddenAndVisible);
  const nested = result.rows.find(m => m.role === "tool" && m.tool_call_id === "account-nested");
  assert.deepEqual(JSON.parse(nested.content), { hooks: enabled, visible: [] });
  assert.equal(result.rows.find(m => m.tool_call_id === "account-flip").content, "direct:success");
  assert.equal(result.rows.find(m => m.tool_call_id === "account-stale").tool_status, "error");
  const queueClaim = (await inspect(owner)).queuedClaims.find(c => c.arguments.name === "queued rejected");
  assert(queueClaim);
  assert.equal(result.rows.find(m => m.tool_call_id === queueClaim.id).tool_status, "error");
  assert.deepEqual(result.final, { hooks: ["agent_enabled", "prompt_enabled"], visible: ["agent_enabled", "prompt_enabled"] });
  assert.deepEqual((await inspect(owner)).children.map(c => c.relationship), ["account_immediate", "account_hidden"]);
  assert.deepEqual((await turnFlags(visitor, "inspect flags", "fixture-visitor")).final,
    { hooks: ["agent_enabled", "prompt_enabled"], visible: ["agent_enabled", "prompt_enabled"] });
  assert.deepEqual((await turnFlags(shadow, "inspect flags")).final,
    { hooks: ["prompt_enabled"], visible: ["prompt_enabled"] });
});

test("the thread owner profile resolves through the trusted tenant directory, without credential leakage", async () => {
  const agent_id = "ohagent-standard-fixture/handler_probe";
  async function create(token, env = {}) {
    const r = await managed("/threads", token, "POST", { agent_id, env });
    assert.equal(r.status, 200, JSON.stringify(r));
    return "/threads/" + r.body.threadId;
  }
  const owner = await create("fixture-owner", { IMMEDIATE_FIXTURE: "true" });
  const visitor = await create("fixture-visitor");
  const other = await create("fixture-owner-other");
  const profile = (tenant, userId, version = "off") => ({
    id: userId, username: tenant + "-" + userId, role: "fixture-directory-role",
    display_name: tenant + ":" + version, email: null, avatar_url: "https://example.invalid/avatar",
    roles: ["billing:read", "CaseSensitive:*"], permissions: ["fixture:permission"],
  });
  const inspect = (path, token = "fixture-owner") => managed(path + "/test/owner-profile", token);
  const own = await inspect(owner);
  assert.equal(own.status, 200, JSON.stringify(own));
  assert.deepEqual(own.body.profile, profile("tenant-1", "owner"));
  assert.equal(own.body.children.length, 1);
  const child = "/threads/" + own.body.children[0];
  assert.deepEqual((await inspect(child)).body.profile, own.body.profile);
  assert.deepEqual((await inspect(visitor, "fixture-visitor")).body.profile, profile("tenant-1", "visitor"));
  assert.deepEqual((await inspect(other, "fixture-owner-other")).body.profile, profile("tenant-2", "owner"));
  assert.deepEqual(await inspect(owner, "fixture-admin"), { status: 422, body: { error: "User profile access denied" } });
  assert.deepEqual(await inspect(owner, "fixture-visitor"), { status: 422, body: { error: "User profile access denied" } });
  const anonymous = await make("handler_probe");
  assert.deepEqual((await endpoint(anonymous, "/test/owner-profile")).body, { profile: null, children: [] });
  // Actual handler runs use the persisted owner, not the identity that queued it.
  async function handlerProfile(path, token, expected) {
    assert.equal((await managed(path + "/messages", token, "POST", { role: "user", content: "fixture-owner-profile" })).status, 202);
    const until = Date.now() + 4000; let rows, matching;
    do {
      rows = (await managed(path + "/messages", "fixture-owner")).body.messages;
      matching = rows?.find(m => m.content?.startsWith("fixture-owner-profile:"));
      if (matching) break;
      await sleep(20);
    } while (Date.now() < until);
    assert(matching, JSON.stringify(rows));
    assert.deepEqual(JSON.parse(matching.content.slice("fixture-owner-profile:".length)), expected);
  }
  // Directory property order isn't part of the contract; match parsed data.
  await handlerProfile(owner, "fixture-admin", own.body.profile);
  await handlerProfile(child, "fixture-owner", own.body.profile);
  for (const [version, error] of [["identity-v2", null], ["identity-wrong-id", "Invalid user profile"],
    ["identity-invalid", "Invalid user profile"], ["identity-missing", "User profile unavailable"],
    ["identity-failure", "User profile authority unavailable"]]) {
    await mf.dispose(); mf = await start(dir, false, false, false, false, false, version);
    if (!error) {
      assert.deepEqual((await inspect(owner)).body.profile, profile("tenant-1", "owner", version));
      assert.deepEqual((await inspect(child)).body.profile, profile("tenant-1", "owner", version));
    } else {
      assert.deepEqual(await inspect(owner), { status: 422, body: { error } });
      assert.deepEqual((await endpoint(anonymous, "/test/owner-profile")).body, { profile: null, children: [] });
    }
  }
  await mf.dispose(); mf = await start(dir);
  for (const [path, token] of [[owner, "fixture-owner"], [visitor, "fixture-visitor"], [other, "fixture-owner-other"]])
    assert.equal((await managed(path, token, "DELETE")).status, 200);
});

test("managed thread account environment resolves by stored owner and tenant, not caller", async () => {
  async function create(token, env = {}) {
    const made = await managed("/threads", token, "POST", { agent_id: "ohagent-standard-fixture/tool_env_probe", env });
    assert.equal(made.status, 200, JSON.stringify(made));
    return "/threads/" + made.body.threadId;
  }
  const owner = await create("fixture-owner"), visitor = await create("fixture-visitor");
  const other = await create("fixture-other"), shadow = await create("fixture-owner", { FIXTURE_ACCOUNT_ENV: "public-thread-label" });
  async function inspect(path, token = "fixture-owner") {
    const result = await managed(path + "/test/user-env", token);
    assert.equal(result.status, 200, JSON.stringify(result));
    assert(result.body.instance && result.body.absent && result.body.instanceAbsent && result.body.unavailable && result.body.unavailableInstance);
    return result.body;
  }
  const first = await inspect(owner);
  assert(first.owner && first.empty && !first.instanceFallback);
  assert.deepEqual(await inspect(owner, "fixture-admin"), first);
  assert((await inspect(visitor, "fixture-visitor")).visitor);
  assert((await inspect(other, "fixture-other")).other);
  assert((await inspect(shadow)).shadow);
  assert.equal((await managed(owner + "/test/user-env", "fixture-visitor")).status, 403);
  const anonymous = await make("tool_env_probe");
  const anonymousEnv = await endpoint(anonymous, "/test/user-env", { token: "fixture-owner" });
  assert(anonymousEnv.body.instanceFallback && !anonymousEnv.body.empty && anonymousEnv.body.user === null);
  await mf.dispose(); mf = await start(dir);
  assert.deepEqual(await inspect(owner), first);
  assert((await inspect(other, "fixture-other")).other);
  assert.equal((await managed(owner + "/messages", "fixture-owner", "POST", { role: "user", content: "account scope" })).status, 202);
  let messages; const until = Date.now() + 4000;
  do {
    messages = (await managed(owner + "/messages?depth=1")).body.messages;
    if (messages.some(m => m.content === "tool-env-done")) break;
    await sleep(20);
  } while (Date.now() < until);
  assert(messages.some(m => m.content === "tool-env-done"));
  assert.equal(messages.find(m => m.tool_call_id === "account-tool").content, "account:[redacted:FIXTURE_ACCOUNT_ENV]:true");
  assert.equal(messages.find(m => m.tool_call_id === "account-nested").content, "nested account:[redacted:FIXTURE_ACCOUNT_ENV]:true");
  assert(!JSON.stringify(messages).includes("synthetic-account-owner-4271"));
});

test("managed create persists immediate descendants without starting any execution", async () => {
  const agent_id = "ohagent-standard-fixture/handler_probe";
  const made = await managed("/threads", "fixture-owner", "POST", { agent_id, env: { IMMEDIATE_FIXTURE: "true" } });
  assert.equal(made.status, 200);
  const root = made.body.threadId;
  async function childOf(agent, parent) {
    const filter = "?agent_id=" + encodeURIComponent("ohagent-standard-fixture/" + agent);
    const list = await managed("/threads" + filter);
    assert.equal(list.status, 200);
    const matches = list.body.threads.filter(t => t.parent === parent);
    assert.equal(matches.length, 1, "immediate " + agent + " must exist before the first turn");
    return matches[0].id;
  }
  async function untouched(id) {
    const info = await managed("/threads/" + id);
    assert.equal(info.status, 200);
    assert.deepEqual(info.body.status, { state: "idle", since: 0, reason: null });
    assert.equal((await managed("/threads/" + id + "/messages")).body.total, 0);
  }
  const child = await childOf("child_probe", root);
  const grandchild = await childOf("grandchild_probe", child);
  for (const id of [root, child, grandchild]) await untouched(id);
  await mf.dispose();
  mf = await start(dir);
  assert.equal(await childOf("child_probe", root), child);
  assert.equal(await childOf("grandchild_probe", child), grandchild);
  for (const id of [root, child, grandchild]) await untouched(id);
  const path = "/threads/" + root + "/messages";
  assert.equal((await managed(path, "fixture-owner", "POST", { role: "user", content: "read-immediate-fixture" })).status, 202);
  const until = Date.now() + 3000;
  let reply;
  do {
    const messages = (await managed(path)).body.messages;
    reply = messages.find(m => m.role === "assistant" && m.content?.startsWith("{"));
    if (!reply) await sleep(12);
  } while (!reply && Date.now() < until);
  assert(reply, "the first handler must run after explicit input");
  assert.deepEqual(JSON.parse(reply.content), { child, grandchild, childCount: 1, grandchildCount: 1 });
  for (const id of [child, grandchild]) await untouched(id);
});

test("immediate object bootstrap keeps scoped environment runtime-only across restart", async () => {
  const agent_id = "ohagent-standard-fixture/immediate_object_probe";
  const value = "fixture-scoped-" + randomUUID();
  const replacement = "fixture-new-scoped-" + randomUUID();
  const digest = createHash("sha256").update(value).digest("hex");
  const name = "Fixture hidden display name", description = "Fixture safe description";
  const made = await managed("/threads", "fixture-owner", "POST", { agent_id, env: {
    IMMEDIATE_OBJECT_ENABLED: "YeS", IMMEDIATE_OBJECT_NAME: name, IMMEDIATE_OBJECT_DESCRIPTION: description,
    IMMEDIATE_OBJECT_VALUE: value,
  } });
  assert.equal(made.status, 200, JSON.stringify(made));
  const root = made.body.threadId;
  async function inspect(id, token) {
    return managed("/threads/" + id + "/test/immediate-object", token);
  }
  const created = await inspect(root);
  assert.equal(created.status, 200);
  assert.deepEqual(created.body.children.map(row => row.relationship), ["internal", "peer"]);
  const [internal, peer] = created.body.children;
  assert.equal((await inspect(internal.id, "fixture-visitor")).status, 403);
  for (const id of [root, internal.id, peer.id]) {
    const messages = await managed("/threads/" + id + "/messages");
    assert.equal(messages.status, 200);
    assert.equal(messages.body.total, 0, "immediate creation must not start a provider turn");
  }
  const disabled = await managed("/threads", "fixture-owner", "POST", { agent_id, env: { IMMEDIATE_OBJECT_ENABLED: "off" } });
  assert.equal(disabled.status, 200);
  assert.deepEqual((await inspect(disabled.body.threadId)).body.children.map(row => row.relationship), ["peer"]);
  assert.equal((await managed("/threads/" + root + "/test/immediate-object", "fixture-owner", "PATCH",
    { value: replacement })).status, 200);
  const updated = await inspect(root);
  assert.equal(updated.body.digest, createHash("sha256").update(replacement).digest("hex"));
  assert.deepEqual(updated.body.children, created.body.children);

  await mf.dispose();
  const database = (await readdir(dir, { recursive: true })).filter(file => /\.sqlite(?:-wal)?$/.test(file));
  assert(database.length > 0, "workerd persisted SQLite data");
  for (const file of database) {
    const bytes = await readFile(join(dir, file));
    for (const scoped of [value, replacement])
      assert(!bytes.includes(Buffer.from(scoped)), "scoped value must not be stored in plaintext");
  }
  mf = await start(dir);
  const reopened = await inspect(root);
  assert.equal(reopened.status, 200);
  assert.deepEqual(reopened.body, updated.body);
  const internalView = (await inspect(internal.id)).body;
  const peerView = (await inspect(peer.id)).body;
  assert.equal(internalView.digest, digest, "parent updates must not overwrite the granted copy");
  assert.equal(peerView.digest, null, "ungranted sibling must not inherit scoped value");
  assert.equal(internalView.shared, "fixture-shared");
  assert.equal(peerView.shared, "fixture-shared");

  const results = [];
  for (const id of [internal.id, root]) {
    assert.equal((await managed("/threads/" + id + "/messages", "fixture-owner", "POST",
      { role: "user", content: "observe immediate object" })).status, 202);
    const until = Date.now() + 3000;
    let observed;
    do {
      observed = (await inspect(id)).body.observed;
      if (!observed) await sleep(12);
    } while (!observed && Date.now() < until);
    results.push(observed);
  }
  assert.deepEqual(results, [
    { secretInRequest: false, hiddenInTools: false, listed: [] },
    { secretInRequest: false, hiddenInTools: false, listed: ["peer"] },
  ]);
  assert.deepEqual(internal, { id: internal.id, relationship: "internal", name, description, arguments: {} });
});

test("owned thread listing respects pagination and admin cannot cross tenants", async () => {
  const agent_id = "@fixtures/secondary/probe";
  const own = await managed("/threads", "fixture-owner", "POST", { agent_id });
  const neighbor = await managed("/threads", "fixture-visitor", "POST", { agent_id });
  const other = await managed("/threads", "fixture-other", "POST", { agent_id });
  assert([own, neighbor, other].every(r => r.status === 200));
  const filter = "?agent_id=" + encodeURIComponent(agent_id);
  const total = await managed("/threads" + filter, "fixture-owner");
  assert.equal(total.body.total, 1);
  assert.deepEqual(total.body.threads.map(t => t.id), [own.body.threadId]);
  assert.equal(total.body.threads[0].last_activity_at, total.body.threads[0].created_at);
  assert.equal(total.body.threads[0].status, "idle");
  assert.equal(total.body.threads[0].last_message_at, null);
  const first = await managed("/threads" + filter + "&limit=1", "fixture-admin");
  const second = await managed("/threads" + filter + "&limit=1&offset=1", "fixture-admin");
  assert.equal(first.body.total, 2);
  assert.equal(first.body.hasMore, true);
  assert.equal(second.body.hasMore, false);
  assert.deepEqual([first.body.threads[0].id, second.body.threads[0].id].sort(), [own.body.threadId, neighbor.body.threadId].sort());
  assert(first.body.threads[0].last_activity_at >= second.body.threads[0].last_activity_at);
  assert.equal((await managed("/threads/" + other.body.threadId, "fixture-admin")).status, 404);
});

async function waitManaged(predicate) {
  const end = Date.now() + 4000;
  let latest;
  do {
    latest = await managed("/threads");
    assert.equal(latest.status, 200);
    const found = latest.body.threads.find(predicate);
    if (found) return found;
    await sleep(12);
  } while (Date.now() < end);
  assert.fail(JSON.stringify(latest));
}

test("recursive client deletion closes streams, aborts active descendants and removes their state", async () => {
  const made = await managed("/threads", "fixture-owner", "POST", { agent_id: "ohagent-standard-fixture/probe" });
  assert.equal(made.status, 200);
  const title = "/threads/" + made.body.threadId;
  assert.equal((await managed(title + "/messages", "fixture-owner", "POST", { role: "user", content: "spawn-child" })).status, 202);
  const child = await waitManaged(t => t.parent === made.body.threadId);
  const sub = "/threads/" + child.id;
  const rootSocket = connect(await upgrade({ thread: made.body.threadId, tree: "", tenant: "tenant-1" }, "", { token: "fixture-owner" }));
  const childSocket = connect(await upgrade({ thread: child.id, tree: "", tenant: "tenant-1" }, "", { token: "fixture-owner" }));
  const onClose = c => new Promise(resolve => c.ws.addEventListener("close", event => resolve(event.code), { once: true }));
  const closeRoot = onClose(rootSocket), closeChild = onClose(childSocket);
  try {
    assert.equal((await managed(title, "fixture-visitor", "DELETE")).status, 403);
    const upload = await managed(sub + "/messages", "fixture-owner", "POST", {
      role: "user", content: "handler-stop-fixture", attachments: [{ name: "child.txt", mimeType: "text/plain", data: btoa("child") }],
    });
    assert.equal(upload.status, 202);
    await frameUntil(childSocket, f => f.type === "message_data" && f.message_id === upload.body.messageId && f.data.metadata.handler_delivered);
    const deleted = await managed(title, "fixture-owner", "DELETE");
    assert.equal(deleted.status, 200, JSON.stringify(deleted));
    assert.deepEqual(deleted.body, { success: true, threadId: made.body.threadId, deletedThreadIds: [made.body.threadId, child.id], deletedCount: 2 });
    assert.equal(await closeRoot, 1000);
    assert.equal(await closeChild, 1000);
    assert(!childSocket.frames.some(f => f.type === "message_data" && f.data.content === "handler:handler-stop-fixture"));
    for (const path of [title, sub, sub + "/messages", title + "/stream"]) {
      assert.equal((await managed(path)).status, 404, path);
    }
    assert.equal((await managed(sub + "/messages", "fixture-owner", "POST", { role: "user", content: "late" })).status, 404);
    assert.equal((await managed(title, "fixture-owner", "DELETE")).status, 404);
    assert(!(await managed("/threads")).body.threads.some(t => t.id === child.id || t.id === made.body.threadId));
  } finally { rootSocket.ws.close(1000); childSocket.ws.close(1000); }
});

test("interrupted deletion persists the fence across restart and an authorized retry completes it", async () => {
  const made = await managed("/threads", "fixture-owner", "POST", { agent_id: "ohagent-standard-fixture/handler_probe" });
  assert.equal(made.status, 200);
  const title = "/threads/" + made.body.threadId;
  const failure = await managed(title, "fixture-owner", "DELETE", undefined, { "x-fixture-delete-failure": "after-fence" });
  assert.equal(failure.status, 503);
  assert.equal((await managed(title)).status, 200, "the owner can still address the fenced root");
  await mf.dispose();
  mf = await start(dir);
  const rejected = await managed(title + "/messages", "fixture-owner", "POST", { role: "user", content: "must not run" });
  assert.equal(rejected.status, 423);
  assert.equal((await managed(title + "/stream")).status, 503);
  const retried = await managed(title, "fixture-owner", "DELETE");
  assert.deepEqual(retried.body.deletedThreadIds, [made.body.threadId]);
  assert.equal(retried.status, 200);
  assert.equal((await managed(title + "/stream")).status, 404);
});

test("recursive deletion cancels active effects, preserves unrelated threads, and rejects late state writes", { timeout: 30000 }, async () => {
  // All roots use one managed DO, so a parked effect can otherwise stall
  // the independent peer's pump. Keep the fixture isolated from other tests.
  const isolated = await mkdtemp(join(tmpdir(), "ohagent-effect-delete-"));
  await mf.dispose();
  const agent_id = "ohagent-standard-fixture/handler_probe";
  const name = JSON.stringify(["managed", "tenant-1", "ohagent-standard-fixture"]);
  const path = id => "/threads/" + id;
  const poll = async (fn, condition, timeout = 2300) => {
    const until = Date.now() + timeout;
    let value;
    do {
      value = await fn();
      if (condition(value)) return value;
      await sleep(20);
    } while (Date.now() < until);
    assert.fail(JSON.stringify(value));
  };
  const makeRoot = async env => {
    const made = await managed("/threads", "fixture-owner", "POST", { agent_id, env });
    assert.equal(made.status, 200, JSON.stringify(made));
    return made.body.threadId;
  };
  const childOf = async (agent, parent) => {
    const list = await managed("/threads?agent_id=" + encodeURIComponent("ohagent-standard-fixture/" + agent));
    const matches = list.body.threads.filter(t => t.parent === parent);
    assert.equal(matches.length, 1);
    return matches[0].id;
  };
  try {
    mf = await start(isolated, false, false, true);
    for (const mode of ["native", "sandbox", "decision"]) {
      const root = await makeRoot({ IMMEDIATE_FIXTURE: "true" });
      const child = await childOf("child_probe", root);
      const grandchild = await childOf("grandchild_probe", child);
      const peer = await makeRoot({});
      const deletionRoot = mode === "sandbox" ? child : root;
      const selected = mode === "sandbox" ? [child, grandchild] : [root, child, grandchild];
      const db = () => mf.unsafeGetDurableObjectStorage("standard", "StandardTree", { name });
      const read = async (id, kind) => {
        const rows = await (await db()).exec("SELECT payload FROM sa_documents WHERE id=? AND kind=?", id, kind);
        return rows.length ? JSON.parse(rows[0].payload) : null;
      };
      const peerProbe = async release => {
        const response = await managed(path(peer) + "/test/termination-effect-peer", "fixture-owner", "POST", { target: child, release });
        assert.equal(response.status, 200, JSON.stringify(response));
        return response.body;
      };
      const scheduled = await managed(path(child) + "/test/termination-effect", "fixture-owner", "POST", { mode });
      assert.equal(scheduled.status, 200);
      const { effectId, successor } = scheduled.body;
      const probe = await poll(async () => (await managed(path(child) + "/test/termination-effect")).body,
        value => value?.phase === "waiting");
      assert.equal(probe.execution, false);
      assert.equal((await read(child, "effect_claim")).id, effectId);
      assert.deepEqual((await read(child, "effects")).map(e => e.id), [successor]);
      const accepted = await managed(path(child) + "/messages", "fixture-owner", "POST", {
        role: "user", content: "discard queued input", attachments: [{ name: "discard.txt", mimeType: "text/plain", data: btoa("discard") }],
      });
      assert.equal(accepted.status, 202);
      assert.deepEqual((await read(child, "queue")).map(q=>q.id), [accepted.body.messageId]);
      assert((await (await db()).exec("SELECT path FROM sa_files WHERE id=?", child)).some(r=>r.path.includes("discard.txt")));
      assert.equal((await managed(path(peer) + "/messages", "fixture-owner", "POST", { role: "user", content: "peer after fence" })).status, 202);
      assert.equal((await managed(path(deletionRoot), "fixture-visitor", "DELETE")).status, 403);
      const failure = mode === "decision";
      const deleted = await managed(path(deletionRoot), "fixture-owner", "DELETE", undefined,
        failure ? { "x-fixture-delete-failure": "after-fence" } : {});
      assert.equal(deleted.status, failure ? 503 : 200, JSON.stringify(deleted));
      if (!failure) {
        assert.equal(deleted.body.threadId, deletionRoot);
        assert.equal(deleted.body.deletedCount, selected.length);
        assert.deepEqual(new Set(deleted.body.deletedThreadIds), new Set(selected));
      }
      const fences = await (await db()).exec("SELECT id FROM sa_deletion_fence WHERE root=?", deletionRoot);
      assert.deepEqual(new Set(fences.map(r=>r.id)), new Set(selected));
      // The independent peer must be able to finish before the parked native
      // callback is released, not only after its full timeout.
      const peerMessages = await poll(async () => (await managed(path(peer) + "/messages")).body.messages,
        messages => messages?.some(m=>m.content==="handler:peer after fence"), 1500);
      assert.deepEqual(peerMessages.map(m=>m.content), ["peer after fence", "handler:peer after fence"]);
      if (mode === "native") assert.equal((await peerProbe(false)).phase, "waiting");
      else {
        const aborted = await poll(() => peerProbe(false), p => p.phase==="settled");
        if (mode === "sandbox") assert.equal(aborted.outcome, "terminated");
        else { assert.equal(aborted.outcome, "rejected"); assert.equal(aborted.decisionAborted, true); }
      }
      if (failure) {
        // Part-way error keeps the deletion selection fenced and retryable.
        for (const id of selected)
          assert.equal((await managed(path(id) + "/messages", "fixture-owner", "POST", { role: "user", content: "blocked" })).status, 423);
        assert.equal((await managed(path(deletionRoot))).status, 200);
        assert.equal((await read(child, "effect_claim")).id, effectId);
        assert.deepEqual((await read(child, "queue")).map(q=>q.id), [accepted.body.messageId]);
      }
      await peerProbe(true);
      const late = await poll(() => peerProbe(false), p => p.phase==="settled" && (mode!=="sandbox" || p.bridgeReturned));
      assert.equal(late.outsideScopeBlocked, true);
      assert.equal(late.parentBlocked, true, "retained parent view cannot regain authority");
      assert.equal(late.parentTerminateBlocked, true, "retained parent view cannot terminate the parent");
      assert.deepEqual(late.late, Object.fromEntries(
        ["kv","file","message","queue","queueTool","invokeTool","schedule","event","parent","status","terminate","code"].map(k=>[k,true])));
      if (mode === "sandbox") assert.equal(late.guestContinued, undefined);
      if (mode === "sandbox") {
        assert.equal((await managed(path(root))).status, 200);
        assert.equal((await managed(path(root))).body.thread.terminated, null);
        assert.equal((await read(root,"kv"))?.["effect-late-parent"], undefined);
        assert.equal((await managed(path(root) + "/messages")).body.total, 0);
        const childRecord = await read(root,"thread");
        assert(childRecord);
        assert(!childRecord.children.some(c=>c.reference===child));
      }
      const absent = async () => {
        for (const id of selected) {
          for (const table of ["sa_documents","sa_document_parts","sa_files","sa_file_parts"])
            assert.deepEqual(await (await db()).exec("SELECT id FROM "+table+" WHERE id=?", id), []);
          for (const route of ["","/messages","/stream","/test/termination-effect"])
            assert.equal((await managed(path(id)+route)).status,404);
        }
      };
      if (!failure) await absent();
      await mf.dispose(); mf = await start(isolated, false, false, true);
      if (failure) {
        assert.deepEqual((await read(child,"queue")).map(q=>q.id),[accepted.body.messageId]);
        assert.equal((await read(child,"kv"))?.["termination-late"],undefined);
        const retried = await managed(path(deletionRoot), "fixture-owner", "DELETE");
        assert.equal(retried.status,200,JSON.stringify(retried));
        assert.equal(retried.body.threadId,deletionRoot);
        assert.equal(retried.body.deletedCount,selected.length);
        assert.deepEqual(new Set(retried.body.deletedThreadIds),new Set(selected));
      }
      await absent();
      assert.deepEqual((await managed(path(peer)+"/messages")).body.messages,peerMessages);
      assert.equal((await managed(path(peer), "fixture-owner", "DELETE")).status,200);
      if (mode==="sandbox") assert.equal((await managed(path(root),"fixture-owner","DELETE")).status,200);
    }
  } finally {
    await mf?.dispose();
    await rm(isolated,{recursive:true,force:true});
    mf = await start(dir);
  }
});

test("a live effect can terminate its subtree atomically but cannot reuse that authority", { timeout: 25000 }, async () => {
  const isolated = await mkdtemp(join(tmpdir(), "ohagent-state-terminate-"));
  await mf.dispose();
  const path = id => "/threads/" + id;
  const name = JSON.stringify(["managed", "tenant-1", "ohagent-standard-fixture"]);
  const db = () => mf.unsafeGetDurableObjectStorage("standard", "StandardTree", { name });
  const raw = async (id, kind="thread") => (await (await db()).exec("SELECT payload FROM sa_documents WHERE id=? AND kind=?", id, kind))[0]?.payload ?? null;
  const read = async (id, kind) => JSON.parse(await raw(id, kind));
  const poll = async (fn, condition, timeout = 2500) => {
    const until = Date.now() + timeout;
    let value;
    do {
      value = await fn();
      if (condition(value)) return value;
      await sleep(20);
    } while (Date.now() < until);
    assert.fail(JSON.stringify(value));
  };
  try {
    mf = await start(isolated, false, false, true);
    const made = await managed("/threads", "fixture-owner", "POST", {
      agent_id: "ohagent-standard-fixture/handler_probe", env: { IMMEDIATE_FIXTURE: "true" },
    });
    assert.equal(made.status,200);
    const root = made.body.threadId;
    const child = (await read(root)).children[0].reference;
    const grandchild = (await read(child)).children[0].reference;
    // Force a real SQLite failure after the first selected termination
    // write. No ancestor, descendant or parent-registry change may survive.
    const all = [root, child, grandchild];
    const before = await Promise.all(all.map(id=>raw(id)));
    await (await db()).exec(`CREATE TRIGGER fail_termination BEFORE INSERT ON sa_documents
      WHEN NEW.id='${grandchild}' AND NEW.kind='thread' AND json_extract(NEW.payload, '$.terminated') IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'fixture terminate transaction fault'); END`);
    const rejected = await managed(path(child)+"/test/terminate-thread","fixture-owner","POST");
    assert.equal(rejected.status,500);
    assert.deepEqual(await Promise.all(all.map(id=>raw(id))),before);
    await (await db()).exec("DROP TRIGGER fail_termination");

    const scheduled = await managed(path(child)+"/test/termination-effect","fixture-owner","POST",{mode:"self"});
    assert.equal(scheduled.status,200);
    const {effectId,successor}=scheduled.body;
    const observe = async () => (await managed(path(child)+"/test/termination-effect")).body;
    await poll(observe,p=>p?.phase==="waiting");
    const queued = await managed(path(child)+"/messages","fixture-owner","POST",{role:"user",content:"keep inert"});
    assert.equal(queued.status,202);
    const priorQueue = await read(child,"queue");
    assert.deepEqual(priorQueue.map(q=>q.id),[queued.body.messageId]);
    assert.equal((await managed(path(child)+"/test/termination-effect-self","fixture-owner","POST")).status,200);
    const receipts = await poll(()=>read(child,"effect_receipts"), r=>r?.some(e=>e.id===effectId));
    assert.deepEqual(receipts.map(r=>[r.id,r.outcome]),[[effectId,"interrupted"]]);
    const probe = await poll(observe,p=>p?.phase==="settled");
    assert.equal(probe.outcome,"resolved","the admitted self-termination completes despite cancellation of its originating effect");
    assert.deepEqual(probe.late,Object.fromEntries(
      ["kv","file","message","queue","queueTool","invokeTool","schedule","event","parent","status","terminate","code"].map(k=>[k,true])));
    const childState=await read(child), grandchildState=await read(grandchild), parentState=await read(root);
    assert(childState.terminated);
    assert.equal(grandchildState.terminated,childState.terminated);
    for(const row of [childState,grandchildState]) assert.deepEqual(row.status,{state:"idle",since:row.terminated,reason:"terminated"});
    assert.equal(childState.children[0].status,"terminated");
    assert.equal(parentState.terminated,null);
    assert.equal(parentState.children[0].status,"terminated");
    const peer=await managed(path(root)+"/test/termination-effect-peer","fixture-owner","POST",{target:child,release:true});
    assert.equal(peer.status,200);
    assert.equal(peer.body.parentTerminateBlocked,true);
    assert.equal((await read(root)).terminated,null);
    assert.deepEqual(await read(child,"queue"),priorQueue);
    assert.deepEqual((await read(child,"effects")).map(e=>e.id),[successor]);
    for(const id of [child,grandchild]) assert.equal((await managed(path(id)+"/messages","fixture-owner","POST",{role:"user",content:"blocked"})).status,423);
    assert.equal((await managed(path(root)+"/messages","fixture-owner","POST",{role:"user",content:"parent still works"})).status,202);
    await poll(async()=> (await managed(path(root)+"/messages")).body.messages,
      m=>m?.some(x=>x.content==="handler:parent still works"));
    await poll(async()=> (await managed(path(root))).body.status, status=>status?.state==="idle");
    const settled = await Promise.all(all.map(id=>raw(id)));
    assert.equal((await managed(path(child)+"/test/terminate-thread","fixture-owner","POST")).status,200);
    assert.deepEqual(await Promise.all(all.map(id=>raw(id))),settled,"repeated explicit termination preserves the original stamp and registry");
    await mf.dispose(); mf=await start(isolated,false,false,true);
    assert.deepEqual(await Promise.all(all.map(id=>raw(id))),settled);
    assert.deepEqual(await read(child,"queue"),priorQueue);
    assert.deepEqual(await read(child,"effect_receipts"),receipts);
  } finally {
    await mf?.dispose();
    await rm(isolated,{recursive:true,force:true});
    mf=await start(dir);
  }
});

async function scopedBootstrapParent(env = {}) {
  const agent_id = "ohagent-standard-fixture/scoped_bootstrap_parent";
  const made = await managed("/threads", "fixture-owner", "POST", { agent_id, env });
  assert.equal(made.status, 200, JSON.stringify(made));
  return made.body.threadId;
}

async function scopedBootstrapTurn(id, content) {
  const messages = "/threads/" + id + "/messages";
  assert.equal((await managed(messages, "fixture-owner", "POST", { role: "user", content })).status, 202);
  for (let until = Date.now() + 4000; Date.now() < until; await sleep(12)) {
    const result = await managed(messages);
    assert.equal(result.status, 200);
    if (result.body.messages.some(m => m.content === "fixture scoped parent finished") &&
        (await managed("/threads/" + id)).body.status?.state === "idle")
      return result.body.messages.find(m => m.name === "subagent_create" && m.role === "tool");
  }
  assert.fail("scoped bootstrap fixture did not finish");
}

test("transitive scoped graph blocks inherited thread values but permits downward flow from the defining child", async () => {
  const names = ["FIXTURE_GRAPH_NESTED", "FIXTURE_GRAPH_LEAF", "FIXTURE_GRAPH_FOREIGN", "FIXTURE_GRAPH_UNRELATED"];
  const values = (prefix, scoped = false) => Object.fromEntries(names.map((name, i) => [name, scoped && i < 3 ? null : prefix + name]));
  const made = await managed("/threads", "fixture-owner", "POST", {
    agent_id: "ohagent-standard-fixture/scoped_graph_parent", env: values("parent-initial-"),
  });
  assert.equal(made.status, 200, JSON.stringify(made));
  const root = made.body.threadId;
  async function inspect(id) {
    const r = await managed("/threads/" + id + "/test/scoped-graph");
    assert.equal(r.status, 200, JSON.stringify(r)); return r.body;
  }
  async function set(id, prefix) {
    assert.equal((await managed("/threads/" + id + "/test/scoped-graph", "fixture-owner", "POST", { prefix })).status, 200);
  }
  const created = await inspect(root);
  const graph = created.children.find(c => c.relationship === "graph").id;
  const peer = created.children.find(c => c.relationship === "peer").id;
  const descendant = (await inspect(graph)).children.find(c => c.relationship === "descendant").id;
  assert.deepEqual((await inspect(graph)).values, values("parent-initial-", true));
  assert.deepEqual((await inspect(peer)).values, values("parent-initial-"));
  assert.deepEqual((await inspect(descendant)).values, values("parent-initial-", true));
  async function runGraph(expectPresent) {
    const path = "/threads/" + graph + "/messages";
    assert.equal((await managed(path, "fixture-owner", "POST", { role: "user", content: "check graph scope" })).status, 202);
    let rows;
    for (let until = Date.now() + 4000; Date.now() < until; await sleep(12)) {
      rows = (await managed(path)).body.messages;
      if (rows.filter(m => m.content === "scope-graph-done").length === (expectPresent ? 2 : 1)) break;
    }
    const result = rows.filter(m => m.name === "scoped_graph_nested" && m.role === "tool").at(-1);
    assert.deepEqual(JSON.parse(result.content), { nested: expectPresent, leaf: expectPresent });
  }
  await runGraph(false);
  await set(root, "parent-next-");
  assert.deepEqual((await inspect(graph)).values, values("parent-next-", true));
  assert.deepEqual((await inspect(peer)).values, values("parent-next-"));
  await set(graph, "child-own-");
  assert.deepEqual((await inspect(graph)).values, values("child-own-"));
  assert.deepEqual((await inspect(descendant)).values, values("child-own-"));
  await set(root, "parent-final-");
  const childFinal = { ...values("child-own-"), FIXTURE_GRAPH_UNRELATED: "parent-final-FIXTURE_GRAPH_UNRELATED" };
  assert.deepEqual((await inspect(graph)).values, childFinal);
  assert.deepEqual((await inspect(descendant)).values, childFinal);
  assert.deepEqual((await inspect(peer)).values, values("parent-final-"));
  await mf.dispose(); mf = await start(dir);
  assert.deepEqual((await inspect(graph)).values, childFinal);
  assert.deepEqual((await inspect(descendant)).values, childFinal);
  await runGraph(true);
  assert.equal((await managed("/threads/" + graph + "/messages", "fixture-owner", "POST", { role: "user", content: "spawn late descendant" })).status, 202);
  let late;
  for (let until = Date.now() + 4000; Date.now() < until; await sleep(12)) {
    late = (await inspect(graph)).children.find(c => c.relationship === "late_descendant");
    if (late) break;
  }
  assert(late);
  assert.deepEqual((await inspect(late.id)).values, childFinal);
  assert.equal((await managed("/threads/" + root, "fixture-owner", "DELETE")).status, 200);
});

test("explicit scoped grants copy resolved account and definition values while ungranted scoped inputs stay account-local", async () => {
  const reopen = async version => { await mf.dispose(); mf = await start(dir, false, false, false, false, false, version); };
  const digest = value => createHash("sha256").update(value).digest("hex");
  await reopen("v1");
  const made = await managed("/threads", "fixture-owner", "POST", {
    agent_id: "ohagent-standard-fixture/immediate_object_probe", env: { IMMEDIATE_OBJECT_ENABLED: "yes" },
  });
  assert.equal(made.status, 200);
  const immediateRoot = made.body.threadId;
  const inspectImmediate = id => managed("/threads/" + id + "/test/immediate-object");
  const immediate = (await inspectImmediate(immediateRoot)).body.children;
  assert.deepEqual(immediate.map(c => c.relationship), ["internal", "peer"]);
  assert.equal((await inspectImmediate(immediate[0].id)).body.digest, digest("fixture-account-immediate-v1"));
  const root = await scopedBootstrapParent({ FIXTURE_CARRY_THREAD: "fixture-explicit-thread", FIXTURE_SCOPED_DEFAULT: "must-not-inherit" });
  const challenge = await scopedBootstrapTurn(root, "account-scope");
  assert.equal(challenge.metadata.error_code, "subagent_env_required");
  const path = "/threads/" + root + "/variables/" + challenge.metadata.error_data.requestId;
  assert.deepEqual((await managed(path)).body.missing, ["FIXTURE_SCOPED_Z"]);
  const staleRoot = await scopedBootstrapParent();
  const staleClaim = await scopedBootstrapTurn(staleRoot, "account-scope");
  const stalePath = "/threads/" + staleRoot + "/variables/" + staleClaim.metadata.error_data.requestId;
  assert.deepEqual((await managed(stalePath)).body.missing, ["FIXTURE_SCOPED_Z"]);
  // A directly declared scoped variable can resolve from the child's own
  // account even when the relationship does not copy it from the parent.
  await reopen("full");
  const ungranted = await scopedBootstrapParent({ FIXTURE_SCOPED_A: "ungranted-parent-a", FIXTURE_SCOPED_Z: "ungranted-parent-z" });
  const direct = await scopedBootstrapTurn(ungranted, "account-direct");
  assert.equal(direct.tool_status, "success", JSON.stringify(direct));
  const directChild = direct.content.match(/Reference: ([0-9a-f-]+)/)?.[1];
  assert(directChild);
  const inspect = async id => (await managed("/threads/" + id + "/test/scoped-env")).body;
  assert.equal((await inspect(directChild)).FIXTURE_SCOPED_A.digest, digest("fixture-account-a-full"));
  assert.equal((await inspect(directChild)).FIXTURE_SCOPED_Z.digest, digest("fixture-account-z-full"));
  const granted = await scopedBootstrapParent({ FIXTURE_CARRY_THREAD: "fixture-normal-thread" });
  const grantedResult = await scopedBootstrapTurn(granted, "account-scope");
  assert.equal(grantedResult.tool_status, "success", JSON.stringify(grantedResult));
  const grantedChild = grantedResult.content.match(/Reference: ([0-9a-f-]+)/)?.[1];
  assert(grantedChild);
  const grantedSnapshot = await inspect(grantedChild);
  assert.equal(grantedSnapshot.FIXTURE_CARRY_PROMPT.digest, digest("fixture-parent-prompt"));
  assert.equal(grantedSnapshot.FIXTURE_SCOPED_A.digest, digest("fixture-account-a-full"));
  await reopen("v2");
  assert.equal((await inspectImmediate(immediateRoot)).body.digest, digest("fixture-account-immediate-v2"));
  assert.equal((await inspectImmediate(immediate[0].id)).body.digest, digest("fixture-account-immediate-v1"));
  assert.equal((await inspectImmediate(immediate[1].id)).body.digest, digest("fixture-account-immediate-v2"));
  const rejected = await managed(path, "fixture-owner", "POST", { values: { FIXTURE_SCOPED_Z: "fixture-user-z", FIXTURE_SCOPED_A: "unexpected" } });
  assert.equal(rejected.status, 400);
  const accepted = await managed(path, "fixture-owner", "POST", { values: { FIXTURE_SCOPED_Z: "fixture-user-z" } });
  assert.equal(accepted.status, 202, JSON.stringify(accepted));
  const child = accepted.body.childThreadId;
  const expected = {
    FIXTURE_SCOPED_A: "fixture-account-a-v2", FIXTURE_SCOPED_Z: "fixture-user-z",
    FIXTURE_CARRY_AGENT: "fixture-parent-agent", FIXTURE_CARRY_PROMPT: "fixture-parent-prompt",
    FIXTURE_CARRY_THREAD: "fixture-explicit-thread", FIXTURE_CARRY_INSTANCE: "fixture-instance-carry",
    FIXTURE_CARRY_EMPTY: "",
  };
  const saved = await inspect(child);
  for (const [name, value] of Object.entries(expected)) assert.deepEqual(saved[name], { digest: digest(value), type: "secret" }, name);
  assert.equal(saved.FIXTURE_CARRY_UNGRANTED.digest, null);
  const childPath = "/threads/" + child + "/messages";
  let rows;
  for (let until = Date.now() + 4000; Date.now() < until; await sleep(12)) {
    rows = (await managed(childPath)).body.messages;
    if (rows.some(m => m.role === "assistant")) break;
  }
  assert(rows.some(m => m.content === "fixture scoped child verified"));
  assert(!Object.values(expected).filter(Boolean).some(value => JSON.stringify(rows).includes(value)));
  // A text classification cannot declassify a copied runtime-only value.
  const mark = await managed("/threads/" + child + "/test/scoped-env", "fixture-owner", "POST");
  assert.deepEqual(mark, { status: 200, body: { type: "secret" } });
  assert.equal((await managed(childPath, "fixture-owner", "POST", { role: "user", content: "echo-scope" })).status, 202);
  for (let until = Date.now() + 4000; Date.now() < until; await sleep(12)) {
    rows = (await managed(childPath)).body.messages;
    if (rows.some(m => m.content?.startsWith("scope-echo:"))) break;
  }
  const echo = rows.find(m => m.content?.startsWith("scope-echo:"));
  assert.equal(echo.content, "scope-echo:[redacted:FIXTURE_SCOPED_A]");
  assert.equal(echo.reasoning_content, "scope-reason:[redacted:FIXTURE_SCOPED_A]");
  assert(!JSON.stringify(rows).includes(expected.FIXTURE_SCOPED_A));
  await mf.dispose();
  const database = (await readdir(dir, { recursive: true })).filter(file => /\.sqlite(?:-wal)?$/.test(file));
  assert(database.length);
  for (const file of database) {
    const bytes = await readFile(join(dir, file));
    for (const value of ["fixture-account-a-v2", "fixture-account-immediate-v1", "fixture-account-a-full", "fixture-user-z"])
      assert(!bytes.includes(Buffer.from(value)), "Granted account/relationship credentials must not be stored in plaintext");
  }
  mf = await start(dir);
  const stale = await managed(stalePath, "fixture-owner", "POST", { values: { FIXTURE_SCOPED_Z: "fixture-user-z" } });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error.code, "variable_request_changed");
  assert.deepEqual((await managed("/threads/" + staleRoot + "/test/account-flags")).body.children, []);
  assert.deepEqual(await inspect(grantedChild), grantedSnapshot);
  assert.deepEqual(await inspect(child), saved);
  assert.equal((await inspect(directChild)).FIXTURE_SCOPED_A.digest, null);
  assert.equal((await inspectImmediate(immediate[0].id)).body.digest, digest("fixture-account-immediate-v1"));
  // Avoid affecting later fixture catalog tests.
  for (const id of [root, staleRoot, ungranted, granted, immediateRoot]) assert.equal((await managed("/threads/" + id, "fixture-owner", "DELETE")).status, 200);
});

test("deferred scoped creation revalidates account eligibility and required hooks after restart", async () => {
  const roots = await Promise.all([scopedBootstrapParent(), scopedBootstrapParent(), scopedBootstrapParent()]);
  const requests = [];
  for (const root of roots) {
    const result = await scopedBootstrapTurn(root, "account-scope");
    assert.equal(result.metadata.error_code, "subagent_env_required");
    requests.push("/threads/" + root + "/variables/" + result.metadata.error_data.requestId);
  }
  assert.equal((await managed("/threads/" + roots[1] + "/test/account-flags", "fixture-owner", "POST")).status, 200);
  assert.equal((await managed("/threads/" + roots[2] + "/test/account-flags?enable-hook=1", "fixture-owner", "POST")).status, 200);
  await mf.dispose(); mf = await start(dir);
  const values = { FIXTURE_SCOPED_A: "fixture-flag-a", FIXTURE_SCOPED_Z: "fixture-flag-z" };
  const accepted = await managed(requests[0], "fixture-owner", "POST", { values });
  assert.equal(accepted.status, 202, JSON.stringify(accepted));
  const child = accepted.body.childThreadId;
  assert.equal((await managed("/threads/" + child)).body.thread.parent, roots[0]);
  for (let index = 1; index < roots.length; index++) {
    const rejected = await managed(requests[index], "fixture-owner", "POST", { values });
    assert.equal(rejected.status, 409);
    assert.equal(rejected.body.error.code, "variable_request_changed");
    assert.deepEqual((await managed("/threads/" + roots[index] + "/test/account-flags")).body.children, []);
  }
  // Existing fixture tests expect an empty scoped-child catalog at their start.
  for (const root of roots) assert.equal((await managed("/threads/" + root, "fixture-owner", "DELETE")).status, 200);
});

test("missing required scoped child variables return an authorized names-only request after restart", async () => {
  const root = await scopedBootstrapParent();
  const invalid = await scopedBootstrapTurn(await scopedBootstrapParent(), "missing-arguments");
  assert.match(invalid.content, /subagent_arguments_required/);
  assert.equal(invalid.metadata.error_data, undefined);

  const result = await scopedBootstrapTurn(root, "spawn");
  assert.equal(result.tool_status, "error");
  assert.equal(result.metadata.error_code, "subagent_env_required");
  const { requestId } = result.metadata.error_data;
  assert.match(requestId, /^[0-9a-f-]{36}$/);
  assert(!result.content.includes(requestId), "the provider-facing tool text need not receive a request ID");
  const path = "/threads/" + root + "/variables/" + requestId;
  assert.deepEqual(await managed(path), { status: 200, body: { missing: ["FIXTURE_SCOPED_A", "FIXTURE_SCOPED_Z"] } });
  assert.equal((await managed(path, "wrong")).status, 401);
  assert.equal((await managed(path, "fixture-visitor")).status, 403);
  const neighbor = await scopedBootstrapParent();
  assert.equal((await managed("/threads/" + neighbor + "/variables/" + requestId)).status, 404);
  assert.equal((await managed(path, "fixture-other", "GET", undefined,
    { "x-fixture-tree": "foreign", "x-fixture-tenant": "tenant-2" })).status, 403);
  assert.equal((await managed("/threads/" + root + "/variables/bad-id")).status, 404);
  assert.equal((await managed(path, "fixture-owner", "POST", { FIXTURE_SCOPED_A: "not-accepted" })).status, 400);
  assert.equal((await managed(path, "fixture-owner", "PUT")).status, 405);
  const read = await mf.dispatchFetch("http://runtime/standard" + path, { headers: { authorization: "Bearer fixture-owner" } });
  assert.equal(read.headers.get("cache-control"), "no-store");
  assert.deepEqual((await managed("/threads?agent_id=" + encodeURIComponent("ohagent-standard-fixture/scoped_bootstrap_child"))).body.threads, []);

  await mf.dispose();
  mf = await start(dir);
  assert.deepEqual(await managed(path), { status: 200, body: { missing: ["FIXTURE_SCOPED_A", "FIXTURE_SCOPED_Z"] } });
  assert.equal((await managed("/threads/" + root, "fixture-owner", "DELETE")).status, 200);
  assert.equal((await managed(path)).status, 404);
});

test("configured required scoped child variables bypass bootstrap without reaching the model", async () => {
  const root = await scopedBootstrapParent({ FIXTURE_SCOPED_A: "scoped-value-a-" + randomUUID(),
    FIXTURE_SCOPED_Z: "scoped-value-z-" + randomUUID(), FIXTURE_SCOPED_DEFAULT: "not-an-authorized-parent-override" });
  const result = await scopedBootstrapTurn(root, "spawn");
  assert.equal(result.tool_status, "success");
  assert.equal(result.metadata.error_data, undefined);
  const child = result.content.match(/Reference: ([0-9a-f-]+)/)?.[1];
  assert(child);
  let rows;
  for (let until = Date.now() + 4000; Date.now() < until; await sleep(12)) {
    const current = await managed("/threads/" + child + "/messages");
    assert.equal(current.status, 200);
    rows = current.body.messages;
    if (rows.some(m => m.role === "assistant")) break;
  }
  assert.deepEqual(rows?.filter(m => m.role === "assistant").map(m => m.content), ["fixture scoped child verified"]);
});

test("expired required scoped child variable requests close without booting a child", async () => {
  await mf.dispose();
  mf = await start(dir, false, false, true);
  const root = await scopedBootstrapParent({ FIXTURE_SCOPED_Z: "provided-fixture-z" });
  const result = await scopedBootstrapTurn(root, "spawn");
  const { requestId } = result.metadata.error_data;
  const path = "/threads/" + root + "/variables/" + requestId;
  assert.deepEqual(await managed(path), { status: 200, body: { missing: ["FIXTURE_SCOPED_A"] } });
  const name = JSON.stringify(["managed", "tenant-1", "ohagent-standard-fixture"]);
  const db = await mf.unsafeGetDurableObjectStorage("standard", "StandardTree", { name });
  const kind = "scoped_bootstrap_requests";
  const [stored] = await db.exec("SELECT payload FROM sa_documents WHERE id=? AND kind=?", root, kind);
  assert(!stored.payload.includes("scoped-task-original"));
  assert(!stored.payload.includes("provided-fixture-z"));
  const [request] = JSON.parse(stored.payload);
  assert.equal(request.id, requestId);
  assert(request.expiresAt > Date.now());
  const expired = JSON.stringify([{ ...request, expiresAt: Date.now() - 1 }]);
  await db.exec("UPDATE sa_documents SET payload=? WHERE id=? AND kind=?", expired, root, kind);
  assert.equal((await managed(path)).status, 404);
  assert.equal((await managed(path, "fixture-owner", "POST", { values: { FIXTURE_SCOPED_A: "expired-value" } })).status, 404);
  assert.deepEqual((await managed("/threads/" + root + "/test/immediate-object")).body.children, []);
});

test("scoped bootstrap completion commits one child using its original invocation, even after restart", async () => {
  const root = await scopedBootstrapParent();
  const result = await scopedBootstrapTurn(root, "spawn");
  const { requestId } = result.metadata.error_data;
  const path = "/threads/" + root + "/variables/" + requestId;
  const values = { FIXTURE_SCOPED_A: "scoped-post-fixture-a-" + randomUUID(),
    FIXTURE_SCOPED_Z: "scoped-post-fixture-z-" + randomUUID() };
  const submit = (body = { values }, token = "fixture-owner") => managed(path, token, "POST", body);
  assert.equal((await submit({ values }, "fixture-visitor")).status, 403);
  assert.equal((await submit({ values }, "fixture-admin")).status, 403);
  assert.equal((await submit({ values: { ...values, EXTRA: "not-granted" } })).status, 400);
  assert.equal((await submit({ values, args: { task: "client-replacement" } })).status, 400);
  assert.equal((await submit({ values: { ...values, FIXTURE_SCOPED_A: "" } })).status, 400);
  const duplicate = await mf.dispatchFetch("http://runtime/standard" + path, { method: "POST",
    headers: { authorization: "Bearer fixture-owner" },
    body: '{"values":{"FIXTURE_SCOPED_A":"a","FIXTURE_SCOPED_A":"b","FIXTURE_SCOPED_Z":"z"}}' });
  assert.equal(duplicate.status, 400);
  assert.deepEqual((await managed("/threads/" + root + "/test/immediate-object")).body.children, []);
  await mf.dispose();
  mf = await start(dir);
  const outcomes = await Promise.all([submit(), submit()]);
  assert.deepEqual(outcomes.map(x => x.status).sort(), [202, 409]);
  const child = outcomes.find(x => x.status === 202).body.childThreadId;
  assert.match(child, /^[0-9a-f-]{36}$/);
  assert.deepEqual(await managed(path), { status: 200, body: { childThreadId: child, missing: [] } });
  const resultPath = "/threads/" + child + "/messages";
  let rows = [];
  for (let until = Date.now() + 4000; Date.now() < until; await sleep(12)) {
    const found = await managed(resultPath);
    assert.equal(found.status, 200);
    rows = found.body.messages;
    if (rows.some(m => m.role === "assistant")) break;
  }
  assert.deepEqual(rows.filter(m => m.role === "user").map(m => m.content), ["scoped-task-original"]);
  assert.deepEqual(rows.filter(m => m.role === "assistant").map(m => m.content), ["fixture scoped child verified"]);

  await mf.dispose();
  const sqlite = (await readdir(dir, { recursive: true })).filter(file => /\.sqlite(?:-wal)?$/.test(file));
  assert(sqlite.length);
  for (const file of sqlite) {
    const bytes = await readFile(join(dir, file));
    for (const value of Object.values(values)) assert(!bytes.includes(Buffer.from(value)));
  }
  mf = await start(dir);
  assert.deepEqual(await managed(path), { status: 200, body: { childThreadId: child, missing: [] } });
  assert.equal((await submit({ values: { ...values, FIXTURE_SCOPED_A: "different" } })).status, 409);
  const persisted = await managed("/threads/" + root + "/test/immediate-object");
  assert.deepEqual(persisted.body.children.map(entry => [entry.id, entry.name, entry.arguments]),
    [[child, "Fixture scoped worker", { task: "scoped-task-original" }]]);
  const parentMessages = await managed("/threads/" + root + "/messages");
  assert(!JSON.stringify(parentMessages.body).includes(values.FIXTURE_SCOPED_A));
  assert(!JSON.stringify(parentMessages.body).includes(values.FIXTURE_SCOPED_Z));
});

test("scoped bootstrap rolls back failed acceptance and workerd starts its committed input after restart", { timeout: 14000 }, async () => {
  const root = await scopedBootstrapParent();
  await seedScopedAttachments(root);
  const result = await scopedBootstrapTurn(root, "named-files-rollback");
  const { requestId } = result.metadata.error_data;
  const path = "/threads/" + root + "/variables/" + requestId;
  const values = { FIXTURE_SCOPED_A: "recovery-fixture-a", FIXTURE_SCOPED_Z: "recovery-fixture-z" };
  const submit = () => managed(path, "fixture-owner", "POST", { values });
  // Enter a fresh object with a fixture gate before dispatch. The
  // production path still arms a real alarm before the commit.
  await mf.dispose();
  mf = await start(dir, false, false, true, true);
  const name = JSON.stringify(["managed", "tenant-1", "ohagent-standard-fixture"]);
  const db = await mf.unsafeGetDurableObjectStorage("standard", "StandardTree", { name });
  const fileCounts = async () => Promise.all(["sa_files", "sa_file_parts"].map(async table =>
    (await db.exec("SELECT count(*) AS n FROM " + table))[0].n));
  const metadataCounts = async () => (await db.exec(
    "SELECT kind,count(*) AS n FROM sa_documents WHERE kind IN ('thread','tags') GROUP BY kind ORDER BY kind"
  )).map(({ kind, n }) => [kind, n]);
  const baseline = await fileCounts();
  const baselineMetadata = await metadataCounts();
  assert.equal((await submit()).status, 500);
  assert.deepEqual(await fileCounts(), baseline, "rolled-back copies leave neither records nor file chunks");
  assert.deepEqual(await metadataCounts(), baselineMetadata, "rolled-back creation leaves no child or tag");
  assert.deepEqual((await managed(path)).body, { missing: ["FIXTURE_SCOPED_A", "FIXTURE_SCOPED_Z"] });
  assert.deepEqual((await managed("/threads/" + root + "/test/immediate-object")).body.children, []);
  const accepted = await submit();
  assert.equal(accepted.status, 202, JSON.stringify(accepted));
  const child = accepted.body.childThreadId;
  assert.deepEqual((await managed("/threads/" + child)).body.thread.tags, ["name:Сверка · Riga"]);
  assert.equal((await managed("/threads/" + child + "/messages")).body.total, 0);
  const queued = (await db.exec("SELECT payload FROM sa_documents WHERE id=? AND kind='queue'", child))
    .flatMap(row => JSON.parse(row.payload));
  assert.equal(queued.length, 1);
  assert.equal(queued[0].content, "scoped-task-rollback-fixture");
  assert.equal(queued[0].metadata.forwarded_from, root);
  const attachments = queued[0].attachments;
  assert.deepEqual(attachments.map(a => a.name), ["first.bin", "second.bin"]);
  assert(attachments.every(a => a.path.startsWith("/attachments/")));
  assert.notEqual(attachments[0].path, attachments[1].path);

  await mf.dispose();
  mf = await start(dir);
  const resultPath = "/threads/" + child + "/messages";
  let rows = [];
  for (let until = Date.now() + 6500; Date.now() < until; await sleep(20)) {
    const found = await managed(resultPath);
    assert.equal(found.status, 200);
    rows = found.body.messages;
    if (rows.some(m => m.role === "assistant")) break;
  }
  assert.deepEqual(rows.filter(m => m.role === "user").map(m => [m.id, m.content]),
    [[queued[0].id, "scoped-task-rollback-fixture"]]);
  assert.deepEqual(rows.filter(m => m.role === "assistant").map(m => m.content), ["fixture scoped child verified"]);
  assert.deepEqual(rows.find(m => m.id === queued[0].id).attachments, attachments);
  assert.deepEqual(await scopedBytes(child, attachments[0].path), [17, 0, 254]);
  assert.deepEqual(await scopedBytes(child, attachments[1].path), [7, 0, 2]);
  assert.equal((await scopedFile(root, attachments[0].path)).status, 404);
  assert.equal((await scopedFile(child, "/scoped-fixture/first.bin")).status, 404);
  assert.deepEqual((await managed("/threads/" + child)).body.thread.tags, ["name:Сверка · Riga"]);
  assert.equal((await managed("/threads/" + root + "/test/immediate-object")).body.children[0].name, "Сверка · Riga");
  assert.deepEqual((await managed(path)).body, { missing: [], childThreadId: child });
  assert.equal((await submit()).status, 409);
});

test("scoped bootstrap reports blocked missing inputs without bypassing unsupported blocking creation", async () => {
  const root = await scopedBootstrapParent();
  const result = await scopedBootstrapTurn(root, "blocking");
  assert.equal(result.metadata.error_code, "subagent_env_required");
  const path = "/threads/" + root + "/variables/" + result.metadata.error_data.requestId;
  assert.deepEqual((await managed(path)).body, { missing: ["FIXTURE_SCOPED_A", "FIXTURE_SCOPED_Z"] });
  const denied = await managed(path, "fixture-owner", "POST", {
    values: { FIXTURE_SCOPED_A: "not-stored-a", FIXTURE_SCOPED_Z: "not-stored-z" },
  });
  assert.equal(denied.status, 409);
  assert.equal(denied.body.error.code, "variable_request_unsupported");
  assert.deepEqual((await managed("/threads/" + root + "/test/immediate-object")).body.children, []);
});

async function seedScopedAttachments(root, mode = "seed") {
  const result = await managed("/threads/" + root + "/test/scoped-attachment-fixture?mode=" + mode, "fixture-owner", "POST");
  assert.equal(result.status, 200);
}
async function scopedFile(thread, path) {
  return mf.dispatchFetch("http://runtime/standard/threads/" + thread + "/fs" + path,
    { headers: { authorization: "Bearer fixture-owner" } });
}
async function scopedBytes(thread, path) {
  const result = await scopedFile(thread, path);
  assert.equal(result.status, 200);
  return [...new Uint8Array(await result.arrayBuffer())];
}

test("scoped bootstrap rejects replaced, missing, foreign and inline file selections without a child", async () => {
  const values = { FIXTURE_SCOPED_A: "file-bound-a", FIXTURE_SCOPED_Z: "file-bound-z" };
  await mf.dispose();
  mf = await start(dir, false, false, true);
  const name = JSON.stringify(["managed", "tenant-1", "ohagent-standard-fixture"]);
  const db = await mf.unsafeGetDurableObjectStorage("standard", "StandardTree", { name });
  const selected = "/scoped-fixture/second.bin";
  const fileRecord = async id => (await db.exec("SELECT record FROM sa_files WHERE id=? AND path=?", id, selected))[0]?.record;
  for (const mode of ["replace", "metadata", "remove"]) {
    const root = await scopedBootstrapParent();
    await seedScopedAttachments(root);
    const result = await scopedBootstrapTurn(root, "files");
    const path = "/threads/" + root + "/variables/" + result.metadata.error_data.requestId;
    const originalRecord = await fileRecord(root);
    assert(originalRecord);
    await seedScopedAttachments(root, mode);
    if (mode === "replace") {
      // Preserve every metadata/timestamp field in this synthetic fault so
      // acceptance can reject only by comparing the original file bytes.
      await db.exec("UPDATE sa_files SET record=? WHERE id=? AND path=?", originalRecord, root, selected);
      assert.equal(await fileRecord(root), originalRecord);
      assert.deepEqual(await scopedBytes(root, selected), [7, 0, 3]);
    }
    const denied = await managed(path, "fixture-owner", "POST", { values });
    assert.equal(denied.status, 409);
    assert.equal(denied.body.error.code, "variable_request_changed");
    assert.deepEqual((await managed("/threads/" + root + "/test/immediate-object")).body.children, []);
  }
  const neighbor = await scopedBootstrapParent();
  await seedScopedAttachments(neighbor, "foreign");
  assert.equal((await scopedFile(neighbor, "/scoped-fixture/foreign-only.bin")).status, 200);
  for (const input of ["files-foreign", "files-url", "files-inline", "files-over-limit"]) {
    const root = await scopedBootstrapParent();
    await seedScopedAttachments(root);
    const denied = await scopedBootstrapTurn(root, input);
    assert.match(denied.content, /Invalid deferred child attachments/);
    assert.equal(denied.metadata.error_data, undefined);
    assert.deepEqual((await managed("/threads/" + root + "/test/immediate-object")).body.children, []);
  }
});

test("scoped bootstrap dispatches attachment-only original input and refuses replacement paths", async () => {
  const root = await scopedBootstrapParent();
  await seedScopedAttachments(root);
  const result = await scopedBootstrapTurn(root, "files-only");
  const path = "/threads/" + root + "/variables/" + result.metadata.error_data.requestId;
  const values = { FIXTURE_SCOPED_A: "file-only-a", FIXTURE_SCOPED_Z: "file-only-z" };
  assert.equal((await managed(path, "fixture-owner", "POST", { values, files: ["/different.bin"] })).status, 400);
  const accepted = await managed(path, "fixture-owner", "POST", { values });
  assert.equal(accepted.status, 202, JSON.stringify(accepted));
  const child = accepted.body.childThreadId;
  let rows = [];
  for (let until = Date.now() + 4000; Date.now() < until; await sleep(12)) {
    const found = await managed("/threads/" + child + "/messages");
    assert.equal(found.status, 200);
    rows = found.body.messages;
    if (rows.some(m => m.role === "assistant")) break;
  }
  assert.deepEqual(rows.filter(m => m.role === "assistant").map(m => m.content), ["fixture scoped child verified"]);
  const input = rows.find(m => m.role === "user");
  assert.equal(input.content, "");
  assert.deepEqual(await scopedBytes(child, input.attachments[0].path), [17, 0, 254]);
  assert.deepEqual(await scopedBytes(child, input.attachments[1].path), [7, 0, 2]);
});

test("mapped child display names are distinct from explicit fallback and appear on the thread client", async () => {
  const values = { FIXTURE_SCOPED_A: "display-fixture-a", FIXTURE_SCOPED_Z: "display-fixture-z" };
  for (const [command, label, tags] of [
    ["named", "Сверка · Riga", ["name:Сверка · Riga"]],
    ["named-blank-map", "Fixture scoped worker", []],
    ["named-number-map", "Fixture scoped worker", []],
    ["named-missing-map", "Fixture scoped worker", []],
  ]) {
    const root = await scopedBootstrapParent(values);
    const result = await scopedBootstrapTurn(root, command);
    assert.equal(result.tool_status, "success", JSON.stringify(result));
    assert(result.content.startsWith("Started " + label + " (named_worker)."));
    const [entry] = (await managed("/threads/" + root + "/test/immediate-object")).body.children;
    assert.equal(entry.name, label);
    if (command === "named") assert.deepEqual(entry.arguments, { task: "scoped-task-original", display: "  Сверка · Riga  " });
    const childPath = "/threads/" + entry.id;
    assert.deepEqual((await managed(childPath)).body.thread.tags, tags);
    const listed = (await managed("/threads?agent_id=" + encodeURIComponent("ohagent-standard-fixture/scoped_bootstrap_child") + "&limit=300")).body.threads;
    assert.deepEqual(listed.find(row => row.id === entry.id)?.tags, tags);
    if (command === "named") {
      const updated = await managed(childPath, "fixture-owner", "PATCH", { tags: ["operator-tag"] });
      assert.equal(updated.status, 200);
      assert.deepEqual((await managed(childPath)).body.thread.tags, ["operator-tag"]);
    }
  }
  const root = await scopedBootstrapParent();
  const invalid = await scopedBootstrapTurn(root, "named-missing-name");
  assert.match(invalid.content, /requires a non-empty name/);
  assert.equal(invalid.metadata.error_data, undefined);
  assert.deepEqual((await managed("/threads/" + root + "/test/immediate-object")).body.children, []);
});

test("scoped bootstrap preserves the mapped display name across acceptance and workerd restart", async () => {
  const root = await scopedBootstrapParent();
  const result = await scopedBootstrapTurn(root, "named");
  const path = "/threads/" + root + "/variables/" + result.metadata.error_data.requestId;
  const missing = { missing: ["FIXTURE_SCOPED_A", "FIXTURE_SCOPED_Z"] };
  assert.deepEqual(await managed(path), { status: 200, body: missing });
  const values = { FIXTURE_SCOPED_A: "display-bootstrap-a", FIXTURE_SCOPED_Z: "display-bootstrap-z" };
  assert.equal((await managed(path, "fixture-owner", "POST", { values, name: "substituted" })).status, 400);
  const accepted = await managed(path, "fixture-owner", "POST", { values });
  assert.equal(accepted.status, 202, JSON.stringify(accepted));
  const child = accepted.body.childThreadId;
  assert.match(child, /^[0-9a-f-]{36}$/);
  const completed = t => t.id === child && t.status === "idle" && t.last_message_preview === "fixture scoped child verified";
  await waitManaged(completed);
  await mf.dispose();
  mf = await start(dir);
  assert.deepEqual(await managed(path), { status: 200, body: { missing: [], childThreadId: child } });
  assert.deepEqual((await managed("/threads/" + child)).body.thread.tags, ["name:Сверка · Riga"]);
  assert.deepEqual((await managed("/threads/" + root + "/test/immediate-object")).body.children.map(e =>
    [e.id, e.relationship, e.name, e.arguments]),
    [[child, "named_worker", "Сверка · Riga", { task: "scoped-task-original", display: "  Сверка · Riga  " }]]);
  const rows = await waitManaged(completed);
  assert.deepEqual(rows.tags, ["name:Сверка · Riga"]);
});

test("relationship traversal cannot read or write another thread's durable KV", { timeout: 20000 }, async () => {
  const isolated = await mkdtemp(join(tmpdir(), "ohagent-kv-isolation-"));
  await mf.dispose();
  const path = id => "/threads/" + id + "/test/kv-isolation";
  try {
    mf = await start(isolated, false, false, true);
    const made = await managed("/threads", "fixture-owner", "POST", {
      agent_id: "ohagent-standard-fixture/immediate_object_probe", env: { IMMEDIATE_OBJECT_ENABLED: "yes" },
    });
    assert.equal(made.status, 200);
    const root = made.body.threadId;
    const name = JSON.stringify(["managed", "tenant-1", "ohagent-standard-fixture"]);
    const storage = () => mf.unsafeGetDurableObjectStorage("standard", "StandardTree", { name });
    const children = JSON.parse((await (await storage()).exec("SELECT payload FROM sa_documents WHERE id=? AND kind='thread'", root))[0].payload).children;
    assert.equal(children.length, 2);
    const ids = [root, ...children.map(entry => entry.reference)];
    const peer = children.find(entry => entry.relationship === "peer").reference;
    const values = [{ label: "root", n: [1, null, false] }, ["child", 123], "peer"];
    for (let i=0; i<ids.length; i++) {
      const empty = await managed(path(ids[i]));
      assert.equal(empty.status, 200);
      assert.equal(empty.body.value, null);
      const written = await managed(path(ids[i]), "fixture-owner", "POST", { value: values[i] });
      assert.equal(written.status, 200);
      assert.deepEqual(written.body, { value: values[i], missing: null, nullDeleted: null, undefinedDeleted: null,
        special: { fixture: true }, inherited: null, handler: null, effect: null });
    }
    const checks = new Map(ids.map((id,i)=>[id,{ denied:ids.filter(other=>other!==id).map(other=>({id:other,read:true,write:true})), own:values[i], local:values[i] }]));
    for (const id of ids) {
      const result = await managed(path(id)+"?probe");
      assert.equal(result.status, 200);
      assert.deepEqual(result.body, checks.get(id));
    }
    assert.equal((await managed("/threads/"+peer+"/messages","fixture-owner","POST",{role:"user",content:"fixture-kv-isolation"})).status,202);
    let observed;
    for (let until=Date.now()+3000; Date.now()<until; await sleep(20)) {
      observed=(await managed(path(peer))).body.handler;
      if (observed) break;
    }
    assert.deepEqual(observed,checks.get(peer));
    const scheduled=await managed("/threads/"+peer+"/test/kv-isolation-effect","fixture-owner","POST");
    assert.equal(scheduled.status,200);
    let effectReceipt;
    for (let until=Date.now()+3000; Date.now()<until; await sleep(20)) {
      const row=(await (await storage()).exec("SELECT payload FROM sa_documents WHERE id=? AND kind='effect_receipts'",peer))[0];
      effectReceipt=row && JSON.parse(row.payload)?.find(item=>item.id===scheduled.body.id);
      if (effectReceipt) break;
    }
    assert.equal(effectReceipt?.outcome,"completed");
    assert.deepEqual((await managed(path(peer))).body.effect,checks.get(peer));
    assert.equal((await managed(path(peer)+"?probe","fixture-visitor")).status,403);
    await mf.dispose(); mf=await start(isolated,false,false,true);
    for(let i=0;i<ids.length;i++) {
      const result=await managed(path(ids[i]));
      assert.equal(result.status,200);
      assert.deepEqual(result.body.value, values[i], "no foreign write survived");
      assert.deepEqual(result.body.special,{fixture:true});
      assert.equal(result.body.nullDeleted,null);
      assert.equal(result.body.undefinedDeleted,null);
      if (ids[i]===peer) {
        assert.deepEqual(result.body.handler,checks.get(peer));
        assert.deepEqual(result.body.effect,checks.get(peer));
      }
      assert.deepEqual((await managed(path(ids[i])+"?probe")).body,checks.get(ids[i]));
    }
  } finally {
    await mf?.dispose();
    await rm(isolated,{recursive:true,force:true});
    mf=await start(dir);
  }
});

async function archiveFixture(owner) {
  const made = await managed("/threads", owner, "POST", { agent_id: "ohagent-standard-fixture/handler_probe" });
  assert.equal(made.status, 200);
  const id = made.body.threadId, path = "/threads/" + id;
  const input = { role: "user", content: "archive", attachments: [
    { name: "Rīga #1.html", mimeType: "text/html", data: btoa("<p>archive</p>") },
  ] };
  const accepted = await managed(path + "/messages", owner, "POST", input);
  assert.equal(accepted.status, 202);
  let history;
  for (let i = 0; i < 100; i++) {
    history = await managed(path + "/messages");
    if (history.body.total === 2 && (await managed(path)).body.status.state === "idle") break;
    await sleep(20);
  }
  assert.deepEqual(history.body.messages.map(m => m.content), ["archive", "handler:archive"]);
  const stored = history.body.messages[0].attachments[0].path.split("/").map(encodeURIComponent).join("/");
  const meta = await managed(path);
  return { id, path, input, accepted, history, stored, meta };
}

test("archived client history and files survive a package version conflict without enabling execution", async () => {
  const isolated = await mkdtemp(join(tmpdir(), "ohagent-archive-"));
  await mf.dispose();
  const name = JSON.stringify(["managed", "tenant-1", "ohagent-standard-fixture"]);
  const db = () => mf.unsafeGetDurableObjectStorage("standard", "StandardTree", { name });
  const owner = "fixture-owner";
  try {
    mf = await start(isolated, false, false, true);
    const { id, path, input, accepted, history, stored, meta } = await archiveFixture(owner);
    const pin = "ohagent-standard-fixture@0.0.0-retired";
    await (await db()).exec("UPDATE sa_documents SET payload=? WHERE id='' AND kind='package'", JSON.stringify(pin));
    await mf.dispose();
    mf = await start(isolated, false, false, true);
    assert.deepEqual(await managed(path), meta);
    for (const suffix of ["/messages", "/fs" + stored])
      assert.equal((await managed(path + suffix, "fixture-visitor")).status, 403);
    assert.equal((await managed(path + "/messages", owner, "POST", input)).status, 409);
    assert.equal((await managed(path + "/messages/" + accepted.body.messageId, owner, "DELETE")).status, 409);
    assert.deepEqual(await managed(path + "/messages"), history);
    const page = await managed(path + "/messages?limit=1&order=asc");
    assert.deepEqual(page.body, { messages: history.body.messages.slice(0, 1), total: 2, hasMore: true });
    const file = await scopedFile(id, stored);
    assert.equal(file.status, 200);
    assert.equal(file.headers.get("content-disposition"), "attachment");
    assert.equal(file.headers.get("x-content-type-options"), "nosniff");
    assert.equal(file.headers.get("content-type"), "text/html");
    assert.equal(await file.text(), "<p>archive</p>");
    assert.equal((await scopedFile(id, "/missing")).status, 404);
    assert.deepEqual(await managed(path), meta);
    assert.equal((await (await db()).exec("SELECT payload FROM sa_documents WHERE id='' AND kind='package'"))[0].payload,
      JSON.stringify(pin));

    // Simulate an older thread whose individual agent is no longer in
    // the installed catalog. Keep the same shard, owner and history.
    const retired = "ohagent-standard-fixture/retired_probe";
    await (await db()).exec("UPDATE sa_documents SET payload=json_set(payload,'$.agent_id',?) WHERE id=? AND kind='thread'", retired, id);
    await mf.dispose();
    mf = await start(isolated, false, false, true);
    const archived = await managed(path);
    assert.deepEqual(archived.body, { ...meta.body, thread: { ...meta.body.thread, agent_id: retired }, agent: null });
    const listing = await managed("/threads?agent_id=" + encodeURIComponent(retired));
    assert.equal(listing.body.total, 1);
    assert.equal(listing.body.threads[0].id, id);
    assert.equal(listing.body.threads[0].agent.title, "retired_probe");
    assert.equal((await managed(path + "/messages", "fixture-visitor")).status, 403);
    assert.deepEqual(await managed(path + "/messages"), history);
    assert.equal(await (await scopedFile(id, stored)).text(), "<p>archive</p>");
  } finally {
    await mf?.dispose();
    await rm(isolated, { recursive: true, force: true });
    mf = await start(dir);
  }
});

test("retired managed packages preserve authorized snapshots without reactivating agents", async () => {
  const isolated = await mkdtemp(join(tmpdir(), "ohagent-archive-"));
  await mf.dispose();
  const name = JSON.stringify(["managed", "tenant-1", "ohagent-standard-fixture"]);
  const db = () => mf.unsafeGetDurableObjectStorage("standard", "StandardTree", { name });
  const owner = "fixture-owner";
  try {
    mf = await start(isolated, false, false, true);
    const { id, path, input, accepted, history, stored, meta } = await archiveFixture(owner);
    const agent_id = meta.body.thread.agent_id;
    const second = await managed("/threads", owner, "POST", { agent_id });
    const removed = "/threads/" + second.body.threadId;
    assert.equal((await managed(removed, owner, "DELETE")).status, 200);
    const snapshot = async () => (await db()).exec("SELECT kind,payload FROM sa_documents WHERE id=? ORDER BY kind", id);
    const baseline = await snapshot();
    const restart = async mode => {
      await mf.dispose();
      mf = await start(isolated, false, false, true, false, false, "off", mode);
    };
    const filtered = "/threads?agent_id=" + encodeURIComponent(agent_id);
    for (const mode of ["secondary-update", "absent", "retired", "normal"]) {
      await restart(mode);
      const list = await managed(filtered);
      assert.equal(list.status, 200);
      assert.equal((await managed(removed)).status, 404);
      if (mode === "absent") {
        assert.equal(list.body.total, 0);
        assert.equal((await managed(path)).status, 404);
        assert.equal((await managed(path + "/messages")).status, 404);
        assert.equal((await scopedFile(id, stored)).status, 404);
        continue;
      }
      assert.equal(list.body.total, 1, mode);
      assert.equal(list.body.threads[0].id, id);
      assert.deepEqual(await managed(path + "/messages"), history);
      assert.equal(await (await scopedFile(id, stored)).text(), "<p>archive</p>");
      assert.equal((await managed(path + "/messages", "fixture-visitor")).status, 403);
      const actual = await managed(path);
      if (mode === "retired") {
        assert.deepEqual(actual.body, { ...meta.body, agent: null });
        assert.equal(list.body.threads[0].agent.title, "handler_probe");
        assert.equal((await managed(filtered, "fixture-visitor")).body.total, 0);
        assert.equal((await managed(filtered, "fixture-owner-other")).body.total, 0);
        assert.equal((await managed(path, "fixture-owner-other")).status, 404);
        assert.equal((await managed(path + "/fs" + stored, "fixture-visitor")).status, 403);
        assert.deepEqual(await managed(path + "/messages", "fixture-admin"), history);
        assert(!(await managed("/agents")).body.agents.some(agent => agent.id === agent_id));
        assert.equal((await managed("/threads", owner, "POST", { agent_id })).status, 404);
        for (const [suffix, method, data] of [["/messages","POST",input], ["/messages/" + accepted.body.messageId,"DELETE"],
          ["","PATCH",{ tags:["new"] }], ["","DELETE"], ["/stop","POST"], ["/stream","GET"], ["/probe","GET"]]) {
          const denied = await managed(path + suffix, owner, method, data);
          assert.equal(denied.status, 403, suffix);
          assert.equal(denied.body.error.code, "thread_archived");
        }
      } else {
        assert.deepEqual(actual, meta);
        if (mode === "secondary-update")
          assert.equal((await managed(path + "/messages", owner, "POST", input)).body.error.code, "package_version_conflict");
      }
      if (mode === "retired") {
        // A stale duplicate directory entry must not shadow the archive.
        const secondary = await mf.unsafeGetDurableObjectStorage("standard", "StandardTree", {
          name: JSON.stringify(["managed", "tenant-1", "@fixtures/secondary"]),
        });
        const row = baseline.find(r => r.kind === "thread");
        await secondary.exec("INSERT INTO sa_documents VALUES(?, 'thread', ?)", id, row.payload);
        assert.equal((await managed(path + "/messages")).status, 503);
        await secondary.exec("DELETE FROM sa_documents WHERE id=? AND kind='thread'", id);
        const archivedDb = await db();
        await archivedDb.exec("UPDATE sa_documents SET payload=json_set(payload,'$.terminated',?) WHERE id=? AND kind='thread'",
          Date.now() * 1000, id);
        assert.equal((await managed(path + "/messages", owner, "POST", input)).status, 423);
        assert.deepEqual(await managed(path + "/messages"), history);
        await archivedDb.exec("UPDATE sa_documents SET payload=? WHERE id=? AND kind='thread'", row.payload, id);
      }
      assert.deepEqual(await snapshot(), baseline);
    }
  } finally {
    await mf?.dispose();
    await rm(isolated, { recursive: true, force: true });
    mf = await start(dir);
  }
});

test("incomplete file parts fail closed on client downloads and agent streams across restart", { timeout: 45000 }, async () => {
  const isolated = await mkdtemp(join(tmpdir(), "ohagent-file-parts-"));
  await mf.dispose();
  const name = JSON.stringify(["managed", "tenant-1", "ohagent-standard-fixture"]);
  const db = () => mf.unsafeGetDurableObjectStorage("standard", "StandardTree", { name });
  const owner = "fixture-owner";
  try {
    mf = await start(isolated, false, false, true);
    const { id, path, stored } = await archiveFixture(owner);
    const n = 256 * 1024;
    const bytes = Buffer.concat([Buffer.alloc(n, 17), Buffer.alloc(n, 33), Buffer.from([49, 50, 51])]);
    const sent = await managed(path + "/messages", owner, "POST", {
      role: "user", content: "binary", attachments: [
        { name: "multi.bin", mimeType: "application/octet-stream", data: bytes.toString("base64") },
        { name: "empty.bin", mimeType: "application/octet-stream", data: "" },
      ],
    });
    assert.equal(sent.status, 202);
    let history;
    for (let i = 0; i < 100; i++) {
      history = await managed(path + "/messages");
      if (history.body.total === 4 && (await managed(path)).body.status.state === "idle") break;
      await sleep(20);
    }
    const [file, empty] = history.body.messages.find(m => m.id === sent.body.messageId).attachments;
    const stream = entry => managed(path + "/test/transfer?stream=1&path=" + encodeURIComponent(entry.path));
    const valid = async () => {
      assert.deepEqual(Buffer.from(await (await scopedFile(id, file.path)).arrayBuffer()), bytes);
      assert.deepEqual((await stream(file)).body, [[0,3,false,n,17],[1,3,false,n,33],[2,3,true,3,49]]);
      const blank = await scopedFile(id, empty.path);
      assert.equal(blank.status, 200);
      assert.equal((await blank.arrayBuffer()).byteLength, 0);
      assert.deepEqual((await stream(empty)).body, [[0,1,true,0,null]]);
    };
    const broken = async (label, entry = file) => {
      const response = await scopedFile(id, entry.path);
      assert.equal(response.status, 500, label);
      assert.equal((await response.json()).error.code, "endpoint_failed");
      assert.equal((await stream(entry)).status, 500, label);
      assert.equal((await managed(path + "/fs" + entry.path, "fixture-visitor")).status, 403);
      assert.equal(await (await scopedFile(id, stored)).text(), "<p>archive</p>");
      assert.deepEqual(await managed(path + "/messages"), history);
    };
    await valid();
    await (await db()).exec("UPDATE sa_file_parts SET data=substr(data,1,2) WHERE id=? AND path=? AND part=2", id, file.path);
    await broken("short final chunk");
    await (await db()).exec("UPDATE sa_file_parts SET data=x'313233' WHERE id=? AND path=? AND part=2", id, file.path);
    await (await db()).exec("DELETE FROM sa_file_parts WHERE id=? AND path=? AND part=1", id, file.path);
    await mf.dispose();
    mf = await start(isolated, false, false, true);
    await broken("missing middle on restart");
    await (await db()).exec("INSERT INTO sa_file_parts VALUES(?,?,1,?)", id, file.path, Uint8Array.from(bytes.subarray(n, 2 * n)).buffer);
    await valid();
    const storage = await db();
    await storage.exec("UPDATE sa_file_parts SET part=3 WHERE id=? AND path=? AND part=2", id, file.path);
    await broken("same number of rows but wrong final index");
    await storage.exec("UPDATE sa_file_parts SET part=2,data='123' WHERE id=? AND path=? AND part=3", id, file.path);
    await broken("same length but not a blob");
    await storage.exec("UPDATE sa_file_parts SET data=x'313233' WHERE id=? AND path=? AND part=2", id, file.path);
    for (const entry of [file, empty]) {
      await (await db()).exec("INSERT INTO sa_file_parts VALUES(?,?,9,x'01')", id, entry.path);
      await broken("extra part", entry);
      await (await db()).exec("DELETE FROM sa_file_parts WHERE id=? AND path=? AND part=9", id, entry.path);
    }
    await valid();
  } finally {
    await mf?.dispose();
    await rm(isolated, { recursive: true, force: true });
    mf = await start(dir);
  }
});

test("chunked client messages roll back failed acceptance and reject gaps even in parseable JSON", { timeout: 45000 }, async () => {
  const isolated = await mkdtemp(join(tmpdir(), "ohagent-chunked-history-"));
  await mf.dispose();
  const name = JSON.stringify(["managed", "tenant-1", "ohagent-standard-fixture"]);
  const db = () => mf.unsafeGetDurableObjectStorage("standard", "StandardTree", { name });
  const owner = "fixture-owner";
  let socket;
  try {
    mf = await start(isolated, false, false, true);
    const { id, path, history, stored } = await archiveFixture(owner);
    const storage = await db();
    const messages = path + "/messages";
    const input = {
      role: "user", content: "begin:" + "x".repeat(540000) + ":end",
      attachments: ["first", "second"].map(name => ({
        name: name + ".txt", mimeType: "text/plain", data: btoa(name), thumbnail: btoa("preview"),
      })),
    };
    const tables = ["sa_documents", "sa_document_parts", "sa_files", "sa_file_parts"];
    const snapshot = async () => Promise.all(tables.map(table =>
      storage.exec("SELECT * FROM " + table + " WHERE id=? ORDER BY rowid", id)));
    const before = await snapshot();
    const connection = connect(await upgrade({ thread: id, tenant: "tenant-1", tree: "unused" }, "", { token: owner }));
    socket = connection.ws;
    await frameUntil(connection, f => f.type === "thread_status");
    for (const [table, condition] of [
      ["sa_file_parts", "NEW.path LIKE '%/second.txt'"],
      ["sa_document_parts", "NEW.kind='queue' AND NEW.part=1"],
    ]) {
      await storage.exec(`CREATE TRIGGER reject_input AFTER INSERT ON ${table}
        WHEN NEW.id='${id}' AND ${condition} BEGIN SELECT RAISE(ABORT,'storage-fault-marker'); END`);
      const failed = await managed(messages, owner, "POST", input);
      assert.equal(failed.status, 500, table);
      assert(!JSON.stringify(failed.body).includes("storage-fault-marker"));
      await storage.exec("DROP TRIGGER reject_input");
      assert.deepEqual(await snapshot(), before);
      assert.deepEqual(await managed(messages), history);
    }
    socket.send("stream_ping");
    await frameUntil(connection, f => f === "stream_pong");
    assert.equal(connection.frames.filter(f => f.type === "message_data").length, 0);
    socket.close();
    socket = undefined;
    await mf.dispose();
    mf = await start(isolated, false, false, true);
    assert.deepEqual(await managed(messages), history);
    const accepted = await managed(messages, owner, "POST", input);
    assert.equal(accepted.status, 202);
    let complete;
    for (let i = 0; i < 80; i++) {
      complete = await managed(messages);
      if (complete.body.total === 4 && (await managed(path)).body.status.state === "idle") break;
      await sleep(25);
    }
    assert.equal(complete.body.total, 4);
    const message = complete.body.messages[2];
    assert.equal(message.id, accepted.body.messageId);
    assert(message.content === input.content);
    assert.equal(message.attachments.length, 2);
    assert(complete.body.messages[3].content === "handler:" + input.content);
    for (const [i, attachment] of message.attachments.entries())
      assert.equal(await (await scopedFile(id, attachment.path)).text(), ["first", "second"][i]);

    // Remove a whole interior part containing only ASCII inside a JSON string.
    // Concatenating the remaining parts still yields valid UTF-8 and valid JSON.
    const live = await db();
    await live.exec("CREATE TABLE saved_part AS SELECT * FROM sa_document_parts WHERE id=? AND kind='messages' AND part=1", id);
    const [saved] = await live.exec("SELECT length(data) AS n FROM saved_part");
    assert.equal(saved.n, 256 * 1024);
    await live.exec("DELETE FROM sa_document_parts WHERE id=? AND kind='messages' AND part=1", id);
    await mf.dispose();
    mf = await start(isolated, false, false, true);
    assert.equal((await managed(messages, "fixture-visitor")).status, 403);
    assert.equal((await managed(messages)).status, 500, "must not silently shorten persisted text");
    assert.equal(await (await scopedFile(id, stored)).text(), "<p>archive</p>");
    const reopened = await db();
    await reopened.exec("INSERT INTO sa_document_parts SELECT * FROM saved_part");
    await reopened.exec("UPDATE sa_document_parts SET data=substr(data,1,100) WHERE id=? AND kind='messages' AND part=1", id);
    assert.equal((await managed(messages)).status, 500, "short interior part");
    await reopened.exec("INSERT OR REPLACE INTO sa_document_parts SELECT * FROM saved_part");
    assert.deepEqual(await managed(messages), complete);
    // Split a two-byte character exactly across the first part boundary,
    // keeping the byte count unchanged. A per-row UTF-8 decode would fail.
    const [first] = await reopened.exec("SELECT data FROM sa_document_parts WHERE id=? AND kind='messages' AND part=0", id);
    const part0 = Buffer.from(first.data).toString("utf8");
    const contentStart = part0.indexOf(input.content.slice(0, 100));
    assert(contentStart >= 0 && part0.endsWith("xxx"));
    const splitAt = part0.length - contentStart - 1;
    await reopened.exec("UPDATE sa_document_parts SET data=CAST(substr(data,1,262143)||x'c4' AS BLOB) WHERE id=? AND kind='messages' AND part=0", id);
    await reopened.exec("UPDATE sa_document_parts SET data=CAST(x'81'||substr(data,2) AS BLOB) WHERE id=? AND kind='messages' AND part=1", id);
    message.content = input.content.slice(0, splitAt) + "ā" + input.content.slice(splitAt + 2);
    assert.deepEqual(await managed(messages), complete);
  } finally {
    socket?.close();
    await mf?.dispose();
    await rm(isolated, { recursive: true, force: true });
    mf = await start(dir);
  }
});

for (const queued of [false, true]) test(
  "Stop survives a failed terminal status commit in the same isolate, queued successor: " + queued, async () => {
  const isolated = await mkdtemp(join(tmpdir(), "ohagent-stop-commit-"));
  await mf.dispose();
  const owner = "fixture-owner";
  let socket;
  try {
    mf = await start(isolated, false, false, true);
    const made = await managed("/threads", owner, "POST", { agent_id: "ohagent-standard-fixture/probe" });
    assert.equal(made.status, 200);
    const id = made.body.threadId, path = "/threads/" + id;
    const name = JSON.stringify(["managed", "tenant-1", "ohagent-standard-fixture"]);
    const storage = await mf.unsafeGetDurableObjectStorage("standard", "StandardTree", { name });
    const read = async kind => JSON.parse((await storage.exec("SELECT payload FROM sa_documents WHERE id=? AND kind=?", id, kind))[0].payload);
    const c = connect(await upgrade({ thread: id, tenant: "tenant-1", tree: "unused" }, "", { token: owner }));
    socket = c.ws;
    const accepted = await managed(path + "/messages", owner, "POST", { role: "user", content: "stream-stop-fixture" });
    assert.equal(accepted.status, 202);
    const delta = await frameUntil(c, f => f.type === "message_chunk");
    const running = (await managed(path)).body.status;
    assert.equal(running.state, "running");
    const successor = queued ? await managed(path + "/messages", owner, "POST",
      { role: "user", content: "independent successor" }) : null;
    if (successor) assert.equal(successor.status, 202);
    await storage.exec(`CREATE TRIGGER fail_stop_status AFTER INSERT ON sa_documents
      WHEN NEW.id='${id}' AND NEW.kind='thread' AND json_extract(NEW.payload,'$.status.reason')='aborted_by_user'
      BEGIN SELECT RAISE(ABORT,'stop settlement fault'); END`);
    const stop = () => managed(path + "/stop", owner, "POST");
    assert.deepEqual(await stop(), { status: 200, body: { status: "stopped" } });
    const failed = await frameUntil(c, f => f.type === "message_data" && f.message_id === delta.message_id && f.data.status === "failed");
    assert.equal(failed.data.content, "visible ");
    assert.equal(await read("user_stop_since"), running.since);
    assert.deepEqual((await read("thread")).status, running);
    assert.equal(await read("model_draft"), null);
    assert(!c.frames.some(f => f.type === "thread_status" && f.status.reason === "aborted_by_user"));
    await storage.exec("DROP TRIGGER fail_stop_status");
    // No second Stop or eviction. For the queued case, let the durable
    // watchdog alone recover the old turn and then start the successor.
    if (!successor) assert.equal((await managed(path + "/test/stream-recovery")).body, 1);
    const terminal = await frameUntil(c, f => f.type === "thread_status" && f.status.state !== "running" &&
      ["aborted_by_user", "execution_lost"].includes(f.status.reason), 8000);
    assert.equal(terminal.status.reason, "aborted_by_user");
    assert.equal(terminal.status.state, "idle");
    if (successor) {
      await frameUntil(c, f => f.type === "message_data" && f.data.content === "fixture-ok");
      await frameUntil(c, f => f.type === "thread_status" && f.status.state === "idle" &&
        c.frames.indexOf(f) > c.frames.indexOf(terminal));
    }
    const final = (await managed(path)).body.status;
    if (!successor) assert.deepEqual(final, terminal.status);
    assert.equal(final.state, "idle");
    const page = await managed(path + "/messages");
    assert.deepEqual(page.body.messages.slice(0, 2).map(m => m.id), [accepted.body.messageId, delta.message_id]);
    assert.equal(page.body.total, successor ? 4 : 2);
    if (successor) {
      assert.equal(page.body.messages[2].id, successor.body.messageId);
      assert.equal(page.body.messages[3].content, "fixture-ok");
    }
    assert.deepEqual(page.body.messages[1], failed.data);
    const prior = c.frames.length;
    assert.equal((await stop()).status, 200);
    socket.send("stream_ping");
    await frameUntil(c, f => f === "stream_pong");
    assert.deepEqual(c.frames.slice(prior), ["stream_pong"]);
    socket.close();
    socket = undefined;
    await mf.dispose();
    mf = await start(isolated);
    assert.deepEqual((await managed(path)).body.status, final);
    assert.deepEqual(await managed(path + "/messages"), page);
    assert.equal((await managed(path + "/test/stream-recovery")).body, 1);
  } finally {
    socket?.close();
    await mf?.dispose();
    await rm(isolated, { recursive: true, force: true });
    mf = await start(dir);
  }
});

test("QuickJS guest structuredClone preserves local graphs without transferring host functions", async () => {
  const id = await make("handler_probe");
  const { status, body } = await endpoint(id, "/test/code/guest-clone", { token: "fixture-owner" });
  assert.equal(status, 200);
  assert.equal(body.status, "success", JSON.stringify(body.error));
  assert.deepEqual(body.result, { graph: true, binary: true, record: true, sparse: true, special: true,
    denied: Array(5).fill("DataCloneError"), propagated: true, clean: true });
  assert.deepEqual(body.logs, []);
  assert.deepEqual(body.reports, []);
});

test("QuickJS guest structuredClone is available in TS dependencies and rejects ownership transfer", async () => {
  const id = await make("handler_probe");
  const { status, body } = await endpoint(id, "/test/code/guest-clone-module", { token: "fixture-owner" });
  assert.equal(status, 200);
  assert.equal(body.status, "success", JSON.stringify(body.error));
  assert.deepEqual(body.result, { error: true, map: true, rejected: true, retained: true });
});

test("QuickJS runtime locations distinguish source modules from generated wrappers", async () => {
  const id = await make("handler_probe");
  for (const [scenario, filename, line, column, message] of [
    ["js-entry", "src/main.js", 2, 16, "entry"],
    ["unchanged", "src/unchanged.ts", 1, 16, "unchanged"],
    ["keyword", "src/keyword.ts", 1, 16, "namespace Example"],
    ["js-relative", "./src/bad.js", 2, 16, "relative"],
    ["js-nested", "./src/lib/b.js", 3, 23, "nested"],
    ["js-dynamic", "./src/bad.js", 1, 16, "dynamic"],
    ["ts-relative", "./src/a.ts", undefined, undefined, "typed"],
    ["js-bridge", "src/main.js", 2, 26, "bridge"],
  ]) {
    const { status, body } = await endpoint(id, "/test/code/runtime-" + scenario, { token: "fixture-owner" });
    assert.equal(status, 200);
    assert.equal(body.status, "error", scenario);
    assert.equal(body.error.message, message);
    assert.equal(body.error.filename, filename, scenario);
    assert.equal(body.error.line, line, scenario);
    assert.equal(body.error.column, column, scenario);
    assert.equal(body.error.specifier, undefined);
    const stack = body.error.stack;
    assert(!stack.includes("private-host-frame") && !stack.includes("ohagent-bindings"));
    if (line) assert(stack.split("\n")[0].includes(filename + ":" + line + ":" + column), stack);
    else assert(!/:\d+:\d+/.test(stack.split("\n")[0]), stack);
    if (scenario === "js-nested") assert(stack.includes("sandbox:src/main.js:2:26"), stack);
  }
});

test("QuickJS executes merged and nested TypeScript namespaces in entry and relative modules", async () => {
  const id = await make("handler_probe");
  const { status, body } = await endpoint(id, "/test/code/ts-namespaces", { token: "fixture-owner" });
  assert.equal(status, 200);
  assert.equal(body.status, "success", JSON.stringify(body.error));
  assert.deepEqual(body.result, { gross: 6, name: "Single", nested: 4, hidden: false, ignored: 7 });
});

test("QuickJS reports syntax errors in TypeScript namespaces before execution", async () => {
  const id = await make("handler_probe");
  const { status, body } = await endpoint(id, "/test/code/ts-invalid-namespace", { token: "fixture-owner" });
  assert.equal(status, 200);
  assert.equal(body.status, "link_error", JSON.stringify(body));
  assert.equal(body.error.filename, "src/broken.ts");
  assert.equal(body.error.line, 2);
  assert.equal(body.error.column, 20);
});

for (const stopped of [false, true]) {
  test("interrupted queued nested stream recovers its own claim and successor, Stop: " + stopped, async () => {
    await mf.dispose();
    mf = await start(dir, false, false, true);
    const owner = { token: "fixture-owner" }, submit = { ...owner, method: "POST" };
    const id = await make("handler_probe");
    const c = connect(await upgrade(id, "?depth=1&includeSilent=true&reasoning=true", owner));
    let pending;
    try {
      assert.equal((await endpoint(id, "/foreign/queue-stream", submit)).status, 200);
      const delta = await frameUntil(c, f => f.type === "message_chunk" && f.depth === 1);
      assert.equal(delta.chunk, "partial");
      await frameUntil(c, f => f.type === "reasoning_chunk" && f.message_id === delta.message_id);
      pending = c.frames.find(f => f.type === "message_data" && f.message_id === delta.message_id).data;
      assert.equal(pending.status, "pending");
      if (stopped) assert.equal((await endpoint(id, "/stop", submit)).status, 200);
    } finally { c.ws.close(1000); }
    // Interrupt recovery itself between the nested record and the root
    // settlement. Abort the last write *inside* the root transaction.
    const name = JSON.stringify([id.tenant, id.tree]);
    const storage = () => mf.unsafeGetDurableObjectStorage("standard", "StandardTree", { name });
    const db = await storage();
    await db.exec(`CREATE TRIGGER reject_claim_clear AFTER INSERT ON sa_documents
      WHEN NEW.id='${id.thread}' AND NEW.kind='queued_tool_in_flight' AND NEW.payload='null'
      BEGIN SELECT RAISE(ABORT,'queued stream settlement fault'); END`);
    await mf.dispose();
    mf = await start(dir, false, false, true);
    const recovering = await storage();
    const read = async kind => JSON.parse((await recovering.exec(
      "SELECT payload FROM sa_documents WHERE id=? AND kind=?", id.thread, kind))[0].payload);
    await endpoint(id, "/test/waiting", owner);
    for (let i = 0; i < 100 && await read("model_draft"); i++) await sleep(20);
    assert.equal(await read("model_draft"), null);
    const partial = await read("messages");
    assert.deepEqual(partial.filter(m => m.id === pending.id).map(m => m.status), ["failed"]);
    assert.equal((await read("queued_tool_in_flight")).draftId, pending.parent_id);
    assert(!partial.some(m => m.role === "tool"), "root tool result must roll back with claim clearance");
    assert.equal((await read("queue")).length, 1, "successor remains queued");
    await recovering.exec("DROP TRIGGER reject_claim_clear");
    if (stopped) {
      await mf.dispose();
      mf = await start(dir);
    }
    assert.equal((await endpoint(id, "/test/waiting", owner)).status, 200);
    const done = await waitFor(id, s => s.status.state === "idle" &&
      s.messages.filter(m => m.role === "tool" && m.depth === 0).length === 2);
    const claims = done.messages.filter(m => m.metadata?.queued_tool);
    assert.equal(claims.length, 2);
    assert.equal(pending.parent_id, claims[0].id);
    const results = done.messages.filter(m => m.role === "tool" && m.depth === 0);
    assert.deepEqual(results.map(m => m.tool_call_id), claims.map(m => JSON.parse(m.tool_calls)[0].id));
    const outcome = stopped ? "aborted" : "interrupted";
    assert.deepEqual([results[0].tool_status, results[0].metadata.queued_tool_outcome], ["error", outcome]);
    assert.deepEqual([results[1].tool_status, results[1].content], ["success", "secondary:queued prompt fallback"]);
    const rows = done.messages.filter(m => m.depth === 1 && m.role === "assistant");
    assert.equal(rows.length, 2);
    const [failed, success] = rows;
    assert.deepEqual([failed.id, failed.created_at, failed.parent_id, failed.status, failed.content,
      failed.reasoning_content, failed.metadata.model_draft_outcome],
      [pending.id, pending.created_at, claims[0].id, "failed", null, null, outcome]);
    assert.equal(success.parent_id, claims[1].id);
    assert.equal(success.content, results[1].content);
    await mf.dispose();
    mf = await start(dir);
    const history = await endpoint(id, "/messages?depth=1&includeSilent=true", owner);
    assert.deepEqual(history.body.messages.filter(m => m.id === pending.id), [failed]);
    const trace = await endpoint(id, "/foreign/queue-prompt", owner);
    assert.deepEqual(trace.body.map(call => call.input.question), ["queued prompt partial", "queued prompt fallback"]);
  });
}

for (const cut of ["none", "claim", "pending"]) {
  test("gated queued stream preserves successor and filters late frames, deletion: " + cut, async () => {
    const id = await make("handler_probe"), owner = { token: "fixture-owner" };
    const submit = { ...owner, method: "POST" };
    const sockets = [];
    const subscribe = async query => {
      const c = connect(await upgrade(id, query, owner));
      sockets.push(c);
      return c;
    };
    let final;
    try {
      const full = await subscribe("?depth=1&reasoning=true&includeSilent=true");
      const plain = await subscribe("?depth=1&includeSilent=true");
      const root = await subscribe("?depth=0&reasoning=true&includeSilent=true");
      assert.equal((await endpoint(id, "/foreign/queue-gated", submit)).status, 200);
      const first = await frameUntil(full, f => f.type === "reasoning_chunk" && f.chunk === "step ");
      const mid = first.message_id;
      const pending = full.frames.find(f => f.message_id === mid && f.type === "message_data").data;
      assert.equal(pending.status, "pending");
      await frameUntil(plain, f => f.message_id === mid && f.type === "message_chunk");
      const before = (await endpoint(id, "/messages?depth=1&includeSilent=true", owner)).body.messages;
      const claim = before.find(m => m.id === pending.parent_id);
      const call = JSON.parse(claim.tool_calls)[0].id;
      if (cut !== "none") {
        const path = "/messages/" + (cut === "claim" ? claim.id : mid);
        assert.equal((await endpoint(id, path, { token: "fixture-visitor", method: "DELETE" })).status, 403);
        assert.equal((await endpoint(id, path, { ...owner, method: "DELETE" })).status, 200);
        assert.equal((await endpoint(id, path, { ...owner, method: "DELETE" })).status, 404);
      }
      assert.equal((await endpoint(id, "/test/continue-stream", submit)).status, 200);
      const done = await waitFor(id, s => s.status.state === "idle" &&
        s.messages.some(m => m.role === "tool" && m.content === "secondary:queued prompt fallback"));
      const next = done.messages.find(m => m.role === "tool" && m.content === "secondary:queued prompt fallback");
      for (const c of sockets) {
        await frameUntil(c, f => f.message_id === next.id && f.type === "message_data" && f.data.status === "completed");
        if (cut === "claim") assert(!c.frames.some(f => f.data?.tool_call_id === call));
      }
      const chunks = (c, type) => c.frames.filter(f => f.message_id === mid && f.type === type).map(f => f.chunk);
      for (const c of [full, plain]) {
        assert.deepEqual(chunks(c, "message_chunk"), cut === "none" ? ["first ", "last"] : ["first "]);
        assert.deepEqual(c.frames.filter(f => f.message_id === mid && f.type === "message_data").map(f => f.data.status),
          cut === "none" ? ["pending", "completed"] : ["pending"]);
      }
      assert.deepEqual(chunks(full, "reasoning_chunk"), cut === "none" ? ["step ", "two"] : ["step "]);
      assert.deepEqual(chunks(plain, "reasoning_chunk"), []);
      assert(!root.frames.some(f => f.message_id === mid));
      const result = done.messages.filter(m => m.tool_call_id === call);
      const nested = done.messages.filter(m => m.id === mid);
      if (cut === "none") {
        assert.deepEqual(result.map(m => m.content), ["first last"]);
        assert.deepEqual(nested.map(m => [m.created_at, m.parent_id, m.content, m.reasoning_content]),
          [[pending.created_at, claim.id, "first last", "step two"]]);
      } else {
        assert.equal(nested.length, 0);
        if (cut === "claim") {
          assert(!done.messages.some(m => m.id === claim.id || m.parent_id === claim.id));
          assert.equal(result.length, 0);
        } else assert.deepEqual(result.map(m => m.tool_status), ["error"]);
      }
      final = (await endpoint(id, "/messages?depth=1&includeSilent=true", owner)).body.messages;
    } finally { for (const c of sockets) c.ws.close(1000); }
    await mf.dispose();
    mf = await start(dir);
    assert.deepEqual((await endpoint(id, "/messages?depth=1&includeSilent=true", owner)).body.messages, final);
    const trace = await endpoint(id, "/foreign/queue-prompt", owner);
    assert.deepEqual(trace.body.map(call => call.input.question), ["queued prompt gated", "queued prompt fallback"]);
  });
}

for (const direct of [false, true]) {
  test("auto tool batches are validated before any dispatch, direct: " + direct, async () => {
    const owner = { token: "fixture-owner" };
    const modes = ["valid", "array", "blank", "duplicate", "uncloneable", ...(direct ? [] : ["orphan", "late"])];
    for (const mode of modes) {
      const id = await make("tool_choice_parent");
      const valid = mode === "valid";
      const command = "batch:" + mode;
      let done;
      if (direct) {
        const response = await endpoint(id, "/test/tool-choice", { ...owner, method: "POST", data: command });
        assert.equal(response.status, valid ? 200 : 500, JSON.stringify(response));
        done = response.body;
      } else {
        done = await turn(id, command, s => s.status.state === "failed" ||
          (s.status.state === "idle" && s.messages.some(m => m.role === "assistant")));
      }
      const observed = (await endpoint(id, "/test/tool-choice", owner)).body;
      assert.deepEqual(observed, { wrote: valid, requests: [mode], fallback: false }, mode);
      if (direct) assert.equal(valid ? done.status : done.error.code, valid ? "success" : "endpoint_failed");
      else {
        assert.equal(done.status.state, valid ? "idle" : "failed");
        assert.deepEqual(done.messages.filter(m => m.role === "tool").map(m => m.tool_call_id),
          valid ? ["batch-first", "batch-second"] : []);
        if (!valid) assert(!done.messages.some(m => m.tool_calls));
      }
    }
  });
}

test("tool evidence before a stream cut blocks fallback even without published text", async () => {
  const owner = { token: "fixture-owner" };
  for (const mode of ["native-eof", "search-error", "throw", "eof", "unknown-finish"]) {
    const id = await make("tool_choice_parent");
    const done = await turn(id, "batch:" + mode, s => s.status.state === "failed" ||
      (s.status.state === "idle" && s.messages.some(m => m.role === "assistant")));
    assert.deepEqual((await endpoint(id, "/test/tool-choice", owner)).body,
      { wrote: false, requests: [mode], fallback: false }, mode);
    assert.equal(done.status.state, "failed", mode);
    assert.deepEqual(done.messages.map(m => m.role), ["user"], mode);
  }
  const id = await make("tool_choice_parent");
  const direct = await endpoint(id, "/test/tool-choice", { ...owner, method: "POST", data: "batch:unknown-finish" });
  assert.equal(direct.status, 500);
  assert.deepEqual((await endpoint(id, "/test/tool-choice", owner)).body,
    { wrote: false, requests: ["unknown-finish"], fallback: false });
});

for (const kind of ["search", "native", "local"]) {
  test("toolChoice none stops consuming at first forbidden tool evidence: " + kind, async () => {
    const owner = { token: "fixture-owner" };
    for (const phase of ["first", "partial"]) {
      const id = await make("tool_choice_closed");
      const c = connect(await upgrade(id, "?reasoning=true", owner));
      try {
        const done = await turn(id, "closed:" + kind + ":" + phase, s => s.status.state === "failed" ||
          (s.status.state === "idle" && s.messages.some(m => m.role === "assistant")));
        assert.equal(done.status.state, "failed");
        await frameUntil(c, f => f.type === "thread_status" && f.status.state === "failed");
        const rows = done.messages.filter(m => m.role !== "user");
        assert.deepEqual(rows.map(m => [m.role, m.status, m.content, m.tool_calls, m.reasoning_content]),
          phase === "first" ? [] : [["assistant", "failed", "before tool", null, null]]);
        const deltas = c.frames.filter(f => f.type === "message_chunk" || f.type === "reasoning_chunk");
        assert.deepEqual(deltas.map(f => f.chunk), phase === "first" ? [] : ["before tool"]);
        const frames = c.frames.filter(f => f.type === "message_data" && f.data.role === "assistant");
        assert.deepEqual(frames.map(f => f.data.status), phase === "first" ? [] : ["pending", "failed"]);
        assert(frames.every(f => f.message_id === rows[0].id));
        assert.deepEqual((await endpoint(id, "/test/tool-choice", owner)).body,
          { wrote: false, fallback: false, requests: [{ toolChoice: "none", tools: ["tool_choice_record"] }] });
      } finally { c.ws.close(1000); }
    }
  });
}

for (const mode of ["reuse", "rewrite-finish"]) {
  test("stream events retain their values across provider buffer reuse: " + mode, async () => {
    const id = await make("tool_choice_parent"), owner = { token: "fixture-owner" };
    const accepted = mode === "reuse";
    const done = await turn(id, "batch:" + mode, s => s.status.state === "failed" ||
      (s.status.state === "idle" && s.messages.some(m => m.role === "assistant")));
    assert.equal(done.status.state, accepted ? "idle" : "failed");
    assert.deepEqual(done.messages.filter(m => m.role === "tool").map(m => [m.tool_call_id, m.content]),
      accepted ? [["one", "amount:10"], ["two", "amount:20"]] : []);
    const calls = done.messages.flatMap(m => m.tool_calls ? JSON.parse(m.tool_calls) : []);
    assert.deepEqual(calls.map(c => JSON.parse(c.function.arguments).sample.amount), accepted ? [10, 20] : []);
    assert.deepEqual((await endpoint(id, "/test/tool-choice", owner)).body,
      { wrote: accepted ? 20 : false, requests: [mode], fallback: false });
    await mf.dispose();
    mf = await start(dir);
    const history = (await endpoint(id, "/messages", owner)).body.messages;
    assert.deepEqual(history.map(m => [m.id, m.content, m.tool_calls]),
      done.messages.map(m => [m.id, m.content, m.tool_calls]));
  });
}

test("direct generate retains nested arguments before provider buffer reuse", async () => {
  const id = await make("tool_choice_parent"), owner = { token: "fixture-owner" };
  const response = await endpoint(id, "/test/tool-choice", { ...owner, method: "POST", data: "batch:direct-reuse" });
  assert.equal(response.status, 200);
  assert.deepEqual((await endpoint(id, "/test/tool-choice", owner)).body,
    { wrote: 20, requests: ["direct-reuse"], fallback: false });
});

for (const mode of ["duplicate", "overlap", "sequential"]) {
  test("filtered history pairs only unambiguous tool IDs: " + mode, async () => {
    const id = await make("tool_order_probe");
    const actual = await turn(id, "fixture pairing " + mode, body =>
      body.status.state === "idle" && hasText("fixture pairing complete")(body));
    const { projection } = (await endpoint(id, "/test/tool-order", { token: "fixture-owner" })).body;
    const ids = mode === "sequential" ? ["fixture-failure", "fixture-success", "fixture-failure"] : ["fixture-success"];
    assert.deepEqual(projection.flatMap(m => m.toolCalls?.map(c => c.id) ?? []), ids);
    const results = projection.filter(m => m.role === "tool");
    assert.deepEqual(results.map(m => m.toolCallId), ids);
    if (mode === "sequential") assert.equal(results.at(-1).content, "new result");
    if (mode === "overlap") assert.equal(projection.at(-1).content, "second request");
    assert.deepEqual(actual.messages.filter(m => m.role === "tool").map(m => m.tool_call_id),
      ["fixture-failure", "fixture-success"]);
    assert.equal(actual.messages.filter(m => m.tool_calls).length, 1);
  });
}

test("thread KV refuses malformed containers without replacing them", async () => {
  await mf.dispose();
  mf = await start(dir, false, false, true);
  const id = await make(), path = "/test/kv-isolation", token = "fixture-owner";
  const db = await mf.unsafeGetDurableObjectStorage("standard", "StandardTree", { name: JSON.stringify([id.tenant, id.tree]) });
  for (const payload of ["null", '["wrong"]', '"text"', "42", "false"]) {
    await db.exec("INSERT OR REPLACE INTO sa_documents VALUES(?, 'kv', ?)", id.thread, payload);
    assert.equal((await endpoint(id, path, { token })).status, 500, payload);
    assert.equal((await endpoint(id, path, { token, method: "POST", data: { value: 1 } })).status, 500);
    assert.equal((await db.exec("SELECT payload FROM sa_documents WHERE id=? AND kind='kv'", id.thread))[0].payload, payload);
  }
  await db.exec("DELETE FROM sa_documents WHERE id=? AND kind='kv'", id.thread);
  assert.equal((await endpoint(id, path, { token })).body.value, null);
});

test("thread KV at exactly one MiB survives overflow and mid-write rollback", { timeout: 20000 }, async () => {
  await mf.dispose();
  mf = await start(dir, false, false, true);
  const id = await make(), path = "/test/kv-isolation", token = "fixture-owner";
  const write = boundary => endpoint(id, path, { token, method: "POST", data: { boundary } });
  const sizes = async () => (await endpoint(id, path + "?sizes", { token })).body;
  const filled = await write("fill");
  assert.equal(filled.status, 200);
  const expected = { first: 65534, last: filled.body.last };
  assert.deepEqual(await sizes(), expected);
  const db = await mf.unsafeGetDurableObjectStorage("standard", "StandardTree", { name: JSON.stringify([id.tenant, id.tree]) });
  const parts = () => db.exec("SELECT part,data FROM sa_document_parts WHERE id=? AND kind='kv' ORDER BY part", id.thread);
  const original = await parts();
  assert.equal(original.reduce((sum, p) => sum + p.data.byteLength, 0), 1048576);
  assert.equal((await write("resize")).status, 500);
  assert.deepEqual(await parts(), original);
  await db.exec(`CREATE TRIGGER reject_kv AFTER INSERT ON sa_document_parts
    WHEN NEW.kind='kv' AND NEW.part=1 BEGIN SELECT RAISE(ABORT,'fixture KV cut'); END`);
  assert.equal((await write("replace")).status, 500);
  assert.deepEqual(await parts(), original);
  await db.exec("DROP TRIGGER reject_kv");
  await mf.dispose();
  mf = await start(dir);
  assert.deepEqual(await sizes(), expected);
  assert.equal((await write("replace")).status, 200);
  assert.deepEqual(await sizes(), { ...expected, first: 1 });
});

test("thread KV preserves writes made during JSON serialization even at the last key", async () => {
  await mf.dispose();
  mf = await start(dir, false, false, true);
  const id = await make();
  const write = boundary => endpoint(id, "/test/kv-isolation", { token: "fixture-owner", method: "POST", data: { boundary } });
  assert.equal((await write("long-key")).status, 500);
  assert.deepEqual(await write("nested"), { status: 200, body: { saved: true, inner: "inner", outer: { amount: 20 } } });
  const db = await mf.unsafeGetDurableObjectStorage("standard", "StandardTree", { name: JSON.stringify([id.tenant, id.tree]) });
  const seed = Object.fromEntries(Array.from({ length: 1023 }, (_, i) => ["k" + i, i]));
  await db.exec("INSERT OR REPLACE INTO sa_documents VALUES(?, 'kv', ?)", id.thread, JSON.stringify(seed));
  assert.deepEqual(await write("nested"), { status: 200, body: { saved: false, inner: "inner", outer: null } });
  await mf.dispose();
  mf = await start(dir, false, false, true);
  const reopened = await mf.unsafeGetDurableObjectStorage("standard", "StandardTree", { name: JSON.stringify([id.tenant, id.tree]) });
  const [row] = await reopened.exec("SELECT payload FROM sa_documents WHERE id=? AND kind='kv'", id.thread);
  assert.deepEqual(JSON.parse(row.payload), { ...seed, ["ā".repeat(256)]: "inner" });
  await mf.dispose();
  mf = await start(dir);
});

for (const mode of ["read-once", "bad-text", "bad-reasoning"]) {
  test("provider deltas are single string snapshots across socket and history: " + mode, async () => {
    const id = await make("tool_choice_parent"), owner = { token: "fixture-owner" };
    const c = connect(await upgrade(id, "?reasoning=true", owner));
    try {
      const done = await turn(id, "batch:" + mode, s => s.status.state === "failed" ||
        (s.status.state === "idle" && s.messages.some(m => m.role === "assistant")));
      const valid = mode === "read-once";
      assert.deepEqual((await endpoint(id, "/test/tool-choice", owner)).body,
        { wrote: false, fallback: false, requests: [mode] });
      assert.equal(done.status.state, valid ? "idle" : "failed");
      await frameUntil(c, f => valid
        ? f.type === "message_data" && f.data.role === "assistant" && f.data.status === "completed"
        : f.type === "thread_status" && f.status.state === "failed");
      const chunks = c.frames.filter(f => ["message_chunk", "reasoning_chunk"].includes(f.type));
      const expected = valid ? ["first1", "second1"] : mode === "bad-text" ? [] : ["prefix"];
      assert.deepEqual(chunks.filter(f => f.type === "message_chunk").map(f => f.chunk), expected);
      assert.deepEqual(chunks.filter(f => f.type === "reasoning_chunk").map(f => f.chunk), valid ? expected : []);
      const history = (await endpoint(id, "/messages", owner)).body.messages.filter(m => m.role === "assistant");
      assert.deepEqual(history.map(m => [m.status, m.content, m.reasoning_content]),
        expected.length ? [[valid ? "completed" : "failed", expected.join(""), valid ? expected.join("") : null]] : []);
      assert(chunks.every(f => f.message_id === history[0].id));
    } finally { c.ws.close(1000); }
  });
}

for (const cut of ["none", "claim", "caller"]) {
  test("depth-two queued prompt keeps its ancestry and successor: " + cut, async () => {
    const id = await make("handler_probe"), owner = { token: "fixture-owner" };
    const submit = { ...owner, method: "POST" };
    const read = async () => (await endpoint(id, "/messages?depth=2&includeSilent=true", owner)).body.messages;
    const full = connect(await upgrade(id, "?depth=2&reasoning=true&includeSilent=true", owner));
    const shallow = connect(await upgrade(id, "?depth=1&reasoning=true&includeSilent=true", owner));
    let final;
    try {
      assert.equal((await endpoint(id, "/foreign/queue-deep", submit)).status, 200);
      const first = await frameUntil(full, f => f.type === "reasoning_chunk" && f.chunk === "step ");
      const mid = first.message_id;
      const before = await read();
      const pending = full.frames.find(f => f.message_id === mid && f.type === "message_data").data;
      const caller = before.find(m => m.id === pending.parent_id);
      const claim = before.find(m => m.id === caller.parent_id);
      assert.deepEqual([claim.depth, caller.depth, pending.depth], [0, 1, 2]);
      assert.equal(JSON.parse(caller.tool_calls)[0].id, "bridge-call");
      const outer = JSON.parse(claim.tool_calls)[0].id;
      if (cut !== "none")
        assert.equal((await endpoint(id, "/messages/" + (cut === "claim" ? claim.id : caller.id),
          { ...owner, method: "DELETE" })).status, 200);
      assert.equal((await endpoint(id, "/test/continue-stream", submit)).status, 200);
      for (const c of [full, shallow])
        await frameUntil(c, f => f.type === "message_data" && f.data.role === "tool" && f.data.content === "secondary:queued prompt fallback");
      await waitFor(id, s => s.status.state === "idle");
      final = await read();
      assert(!shallow.frames.some(f => f.message_id === mid || f.depth > 1));
      assert.deepEqual(full.frames.filter(f => f.message_id === mid && f.type === "message_data").map(f => f.data.status),
        cut === "none" ? ["pending", "completed"] : ["pending"]);
      if (cut !== "none") {
        assert(!full.frames.some(f => f.data?.tool_call_id === "bridge-call"));
        assert(!final.some(m => m.id === caller.id || m.parent_id === caller.id));
      }
      if (cut === "claim") assert(!final.some(m => m.id === claim.id || m.parent_id === claim.id));
      const chunks = type => full.frames.filter(f => f.message_id === mid && f.type === type).map(f => f.chunk);
      assert.deepEqual(chunks("message_chunk"), cut === "none" ? ["first ", "last"] : ["first "]);
      assert.deepEqual(chunks("reasoning_chunk"), cut === "none" ? ["step ", "two"] : ["step "]);
      assert.deepEqual(final.filter(m => m.id === mid).map(m => [m.content, m.reasoning_content, m.parent_id]),
        cut === "none" ? [["first last", "step two", caller.id]] : []);
      assert.deepEqual(final.filter(m => m.tool_call_id === "bridge-call").map(m => m.content),
        cut === "none" ? ["first last"] : []);
      assert.deepEqual(final.filter(m => m.tool_call_id === outer).map(m => m.tool_status),
        cut === "none" ? ["success"] : cut === "claim" ? [] : ["error"]);
    } finally { full.ws.close(1000); shallow.ws.close(1000); }
    await mf.dispose();
    mf = await start(dir);
    assert.deepEqual(await read(), final);
    const trace = await endpoint(id, "/foreign/queue-prompt", owner);
    assert.deepEqual(trace.body.map(call => call.input.question),
      ["queued prompt bridge", "queued prompt gated", "queued prompt fallback"]);
  });
}

test("direct named prompt reports nested tool events without inventing a chat turn", async () => {
  const id = await make("tool_order_probe"), owner = { token: "fixture-owner" };
  const path = "/test/tool-order";
  const history = async () => (await endpoint(id, "/messages?depth=3&includeSilent=true", owner)).body.messages;
  const c = connect(await upgrade(id, "?depth=3&reasoning=true&includeSilent=true", owner));
  let inspection;
  try {
    await frameUntil(c, f => f.type === "thread_status");
    assert.equal((await endpoint(id, path, { method: "POST", token: "fixture-visitor" })).status, 403);
    const response = await endpoint(id, path, { ...owner, method: "POST" });
    assert.equal(response.status, 200);
    assert.equal(response.body.status, "success");
    assert.match(response.body.result, /nested handled fixture exception: \[redacted:TOOL_FIXTURE_SECRET\]/);
    assert.match(response.body.result, /nested handled fixture result: \[redacted:TOOL_FIXTURE_SECRET\]/);
    c.ws.send("stream_ping");
    await frameUntil(c, f => f === "stream_pong");
    const events = c.frames.filter(f => f.type === "event" && f.eventType.startsWith("tool_call_"));
    assert.deepEqual(events.map(f => [f.eventType, f.data.id, f.data.name, f.data.status]), [
      ["tool_call_started", "fixture-failure", "tool_order_throw", undefined],
      ["tool_call_done", "fixture-failure", "tool_order_throw", "error"],
      ["tool_call_started", "fixture-success", "tool_order_nested_follow", undefined],
      ["tool_call_done", "fixture-success", "tool_order_nested_follow", "success"],
    ]);
    assert(!c.frames.some(f => ["message_data", "message_chunk", "reasoning_chunk"].includes(f.type)));
    inspection = (await endpoint(id, path, owner)).body;
    assert.deepEqual(inspection.trace, [
      "nested:provider:calls", "nested:start:fixture-failure", "execute:fixture-failure",
      "nested:failure:fixture-failure", "nested:done:fixture-failure:direct:error",
      "nested:start:fixture-success", "execute:fixture-success", "nested:success:fixture-success",
      "nested:done:fixture-success:direct:success", "nested:provider:results",
    ]);
    assert.deepEqual(inspection.provider.map(row => row.content), [
      "Error: nested handled fixture exception: [redacted:TOOL_FIXTURE_SECRET]",
      "nested handled fixture result: [redacted:TOOL_FIXTURE_SECRET]",
    ]);
    assert.doesNotMatch(JSON.stringify([response, inspection, c.frames]), /synthetic-|ignored observer mutation/);
    assert.deepEqual(await history(), []);
  } finally { c.ws.close(1000); }
  await mf.dispose();
  mf = await start(dir);
  assert.deepEqual(await history(), []);
  assert.deepEqual((await endpoint(id, path, owner)).body, inspection);
});

test("endpoint invokeTool cannot borrow a concurrent model turn for lifecycle calls", async () => {
  const id = await make(), owner = { token: "fixture-owner" }, submit = { ...owner, method: "POST" };
  const probe = () => endpoint(id, "/test/direct-lifecycle", submit);
  const idle = await probe();
  assert.equal(idle.status, 200);
  assert.equal(idle.body.atRest, true);
  assert.equal(idle.body.list.status, "error");
  assert.match(idle.body.list.error, /only available while/);
  const c = connect(await upgrade(id, "", owner));
  try {
    assert.equal((await endpoint(id, "/messages", {
      ...submit, data: { role: "user", content: "stream-reply-fixture" },
    })).status, 202);
    const first = await frameUntil(c, f => f.type === "message_chunk" && f.chunk === "visible ");
    assert.deepEqual(await probe(), idle);
    const named = await endpoint(id, "/test/tool-choice", { ...submit, data: "batch:valid" });
    assert.equal(named.body.status, "success");
    assert.deepEqual((await endpoint(id, "/test/tool-choice", owner)).body,
      { wrote: true, requests: ["valid"], fallback: false });
    assert.equal((await endpoint(id, "/test/continue-stream", submit)).status, 200);
    await frameUntil(c, f => f.type === "message_data" && f.message_id === first.message_id && f.data.status === "completed");
    const final = await waitFor(id, s => s.status.state === "idle");
    assert.deepEqual(final.messages.map(m => m.content), ["stream-reply-fixture", "visible answer"]);
    assert.equal(final.messages[1].id, first.message_id);
    assert.deepEqual(await probe(), idle);
  } finally { c.ws.close(1000); }
});

test("deletion cancels a direct endpoint model without accepting late tools", async () => {
  await mf.dispose();
  mf = await start(dir, false, false, true);
  const create = async () => (await managed("/threads", "fixture-owner", "POST",
    { agent_id: "ohagent-standard-fixture/handler_probe" })).body.threadId;
  const target = await create(), peer = await create();
  const path = id => "/threads/" + id + "/test/tool-choice";
  const invoke = (id, command) => managed(path(id), "fixture-owner", "POST", "batch:" + command);
  const pending = invoke(target, "delete-direct");
  const other = invoke(peer, "peer-direct");
  const until = Date.now() + 2000;
  while (!(await managed(path(target))).body.requests?.length || !(await managed(path(peer))).body.requests?.length) {
    assert(Date.now() < until, "direct request did not reach provider");
    await sleep(15);
  }
  assert.equal((await managed("/threads/" + target, "fixture-owner", "DELETE")).status, 200);
  assert.equal((await managed("/threads/" + peer + "/test/continue-stream", "fixture-owner", "POST")).status, 200);
  assert.equal((await other).body.status, "success");
  const result = await Promise.race([pending, sleep(1500).then(() => null)]);
  assert.equal(result?.status, 500, "deleted provider must settle before its own timeout");
  assert.equal(result.body.error.code, "endpoint_failed");
  const db = await mf.unsafeGetDurableObjectStorage("standard", "StandardTree",
    { name: JSON.stringify(["managed", "tenant-1", "ohagent-standard-fixture"]) });
  assert.deepEqual(await db.exec("SELECT kind FROM sa_documents WHERE id=?", target), []);
  await mf.dispose();
  mf = await start(dir);
  assert.equal((await managed("/threads/" + target)).status, 404);
  assert.deepEqual((await managed(path(peer))).body, { wrote: true, requests: ["peer-direct"], fallback: false });
});

for (const mode of ["sandbox", "decision"]) {
  test("managed deletion interrupts direct endpoint work: " + mode, async () => {
    const owner = "fixture-owner";
    const create = async () => (await managed("/threads", owner, "POST",
      { agent_id: "ohagent-standard-fixture/handler_probe" })).body.threadId;
    const target = await create(), peer = await create();
    const inspect = async release => (await managed("/threads/" + peer + "/test/termination-effect-peer",
      owner, "POST", { target, release })).body;
    const poll = async expected => {
      const until = Date.now() + 1800;
      let probe;
      do {
        probe = await inspect(false);
        if (probe?.phase === expected) return probe;
        await sleep(15);
      } while (Date.now() < until);
      assert.fail(JSON.stringify(probe));
    };
    const pending = managed("/threads/" + target + "/test/direct-cancel", owner, "POST", { mode });
    try {
      assert.equal((await poll("waiting")).execution, false);
      assert.equal((await managed("/threads/" + target, owner, "DELETE")).status, 200);
      const result = await poll("settled");
      assert.equal((await pending).status, 500);
      if (mode === "decision") {
        assert.equal(result.decisionAborted, true);
        assert.equal(result.outcome, "rejected");
      } else {
        assert.equal(result.outcome, "terminated");
        assert(!result.guestContinued);
      }
    } finally { await inspect(true); await pending; }
    assert(!(await inspect(false)).guestContinued);
    assert.equal((await managed("/threads/" + target)).status, 404);
  });
}

for (const park of [false, true]) {
  test("deleted child endpoint cannot reuse retained parent methods, parked: " + park, async () => {
    await mf.dispose();
    mf = await start(dir, false, false, true);
    const owner = "fixture-owner";
    const root = (await managed("/threads", owner, "POST", {
      agent_id: "ohagent-standard-fixture/handler_probe", env: { IMMEDIATE_FIXTURE: "true" },
    })).body.threadId;
    const list = await managed("/threads?agent_id=" + encodeURIComponent("ohagent-standard-fixture/child_probe"));
    const target = list.body.threads.find(t => t.parent === root).id;
    const inspect = async release => (await managed("/threads/" + root + "/test/termination-effect-peer",
      owner, "POST", { target, release })).body;
    const pending = managed("/threads/" + target + "/test/retain-endpoint", owner, "POST", { park });
    if (!park) assert.equal((await pending).status, 200);
    const until = Date.now() + 2000;
    while ((await inspect(false))?.phase !== "waiting") {
      assert(Date.now() < until);
      await sleep(15);
    }
    assert.equal((await managed("/threads/" + target, owner, "DELETE")).status, 200);
    const probe = await inspect(true);
    assert.equal((await pending).status, park ? 500 : 200);
    assert.equal(probe.parentBlocked, true);
    assert.equal(probe.outsideScopeBlocked, true);
    const db = await mf.unsafeGetDurableObjectStorage("standard", "StandardTree",
      { name: JSON.stringify(["managed", "tenant-1", "ohagent-standard-fixture"]) });
    assert.deepEqual(await db.exec("SELECT path FROM sa_files WHERE id=? AND path LIKE '%late-child.txt'", root), []);
    assert.equal((await managed("/threads/" + root)).status, 200);
    await mf.dispose();
    mf = await start(dir);
  });
}

test("endpoint relationship round trip cannot acquire the origin's active execution", async () => {
  const id = await make(), owner = { token: "fixture-owner" }, submit = { ...owner, method: "POST" };
  await turn(id, "spawn-child", s => s.status.state === "idle" && s.children.some(c => c.threadName === "fixture-child"));
  const probe = () => endpoint(id, "/test/round-trip", submit);
  const idle = await probe();
  assert.equal(idle.status, 200);
  assert.equal(idle.body.atRest, true);
  assert.match(idle.body.list.error, /only available while/);
  const c = connect(await upgrade(id, "", owner));
  try {
    assert.equal((await endpoint(id, "/messages", {
      ...submit, data: { role: "user", content: "stream-reply-fixture" },
    })).status, 202);
    await frameUntil(c, f => f.type === "message_chunk" && f.chunk === "visible ");
    assert.deepEqual(await probe(), idle);
  } finally {
    await endpoint(id, "/test/continue-stream", submit);
    c.ws.close(1000);
  }
  await waitFor(id, s => s.status.state === "idle" && hasText("visible answer")(s));
});
