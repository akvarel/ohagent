import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

const gateway = {
  name: "ingress", modules: true,
  script: "export default { fetch(request, env) { return env.RUNTIME.fetch(request); } };",
  serviceBindings: { RUNTIME: "runtime" },
};
const scriptedProvider = {
  name: "scripted-provider", modules: true,
  script: `export default { async fetch(req) {
    const { request, results, model } = await req.json();
    if (model !== "meter-default") return new Response(null, {status: 400});
    if (request === "slow") await new Promise(resolve => setTimeout(resolve, 750));
    if (request === "provider-secret") return new Response("mock internal secret", {status: 500});
    if (request === "bad tool")
      return Response.json({kind: "tool", id: "x", name: "shell"});
    if (request === "unknown meter")
      return Response.json({kind: "final", output: {intent: "record_reading", meter_id: "not-in-context", reading: 55}});
    if (!results.length || request === "repeated")
      return Response.json({kind: "tool", id: "call_1", name: "meter_context"});
    return Response.json({kind: "final", output: {
      intent: "record_reading", meter_id: results[0].output.meters[0].id, reading: 55,
    }});
  } };`,
};

function start(persist, provider = "bound") {
  return new Miniflare({ ...convertV4MiniflareOptions({
    workers: [
      gateway,
      {
        name: "runtime", modules: true,
        scriptPath: fileURLToPath(new URL("../.bundle/index.js", import.meta.url)),
        compatibilityDate: "2026-11-30",
        durableObjects: { RUNS: { className: "AgentRun", useSQLite: true } },
        ...(provider === "bound" && { serviceBindings: { MODEL_PROVIDER: "scripted-provider" } }),
        ...(provider === "openai" && {
          bindings: { OPENAI_API_KEY: "fake-test-key", OPENAI_MODEL: "fixture-model" },
          outboundService: "openai-mock",
        }),
      },
      scriptedProvider,
      {
        name: "openai-mock", modules: true,
        script: `export default { async fetch(req) {
          const body = await req.json();
          if (req.url !== "https://api.openai.com/v1/chat/completions" ||
              req.headers.get("authorization") !== "Bearer fake-test-key" ||
              body.model !== "fixture-model" || body.max_completion_tokens !== 800 ||
              body.max_tokens !== undefined || body.parallel_tool_calls !== false ||
              body.messages[1]?.content !== "meter 55") return new Response(null, {status: 400});
          if (body.messages.length === 2) return Response.json({choices: [{
            finish_reason: "tool_calls", message: {tool_calls: [{
              id: "c1", type: "function", function: {name: "meter_context", arguments: "{}"},
            }]},
          }]});
          const assistant = body.messages[2];
          const tool = body.messages[3];
          if (assistant.role !== "assistant" || assistant.tool_calls[0].id !== "c1" ||
              tool.role !== "tool" || tool.tool_call_id !== "c1" ||
              JSON.parse(tool.content).meters[0].id !== "m1") return new Response(null, {status: 400});
          return Response.json({choices: [{finish_reason: "stop", message: {
            content: JSON.stringify({intent: "record_reading", meter_id: "m1", reading: 55}),
          }}]});
        } };`,
      },
    ],
  }), resourcePersistencePath: persist || undefined });
}
let mf, dir, seq = 0;
before(async () => { dir = await mkdtemp(join(tmpdir(), "ohagent-runtime-")); mf = start(dir); });
after(async () => { await mf?.dispose(); await rm(dir, { recursive: true, force: true }); });

function invocation(agent = "demo.echo", request = "hello") {
  const meter = agent !== "demo.echo";
  return {
    schema_version: 1,
    identity: { tenant_id: "test-tenant", task_id: "run-" + ++seq, agent_id: agent,
      agent_version: "1", deployment_id: "test-deployment", model_id: meter ? "meter-default" : "none" },
    request,
    input: meter ? { meters: [{ id: "m1", name: "Water" }] } : { demo: true },
  };
}

async function post(path, value, runtime = mf) {
  const res = await runtime.dispatchFetch("http://ingress" + path, {
    method: "POST", body: JSON.stringify(value), headers: { "Content-Type": "application/json" },
  });
  return { status: res.status, body: await res.json() };
}

async function waitFor(identity, predicate = state => ["succeeded", "failed", "cancelled"].includes(state.status)) {
  const until = Date.now() + 8_000;
  do {
    const { status, body } = await post("/runs/status", identity);
    assert.equal(status, 200);
    if (predicate(body)) return body;
    await sleep(20);
  } while (Date.now() < until);
  assert.fail("run did not reach expected state");
}

test("executes inside service-bound Workers and returns router-compatible identity and output", async () => {
  const inv = invocation();
  assert.deepEqual(await post("/invoke", inv), {
    status: 200, body: { ...inv.identity, output: { request: inv.request, input: inv.input } },
  });
});

test("durably queues a model turn, executes a read-only tool and validates its proposal", async () => {
  const inv = invocation("example.meter-intent", "meter 55");
  assert.equal((await post("/runs", inv)).status, 202);
  const done = await waitFor(inv.identity);
  assert.equal(done.status, "succeeded", JSON.stringify(done));
  assert.deepEqual(done.output, { intent: "record_reading", meter_id: "m1", reading: 55 });
  assert.deepEqual(done.events.map(event => event.type),
    ["run.accepted", "step.model", "step.tool", "step.model", "run.succeeded"]);
  assert.equal(done.request, undefined);
});

test("concurrent deduplication, canonical keys, immutable request and tenant isolation", async () => {
  const inv = invocation();
  inv.input = { first: "1", second: "2" };
  const duplicate = { ...inv, input: { second: "2", first: "1" } };
  const replies = await Promise.all([post("/runs", inv), post("/runs", duplicate)]);
  assert(replies.every(x => x.status === 202 || x.status === 200));
  const done = await waitFor(inv.identity);
  assert.equal(done.status, "succeeded", JSON.stringify(done));
  assert.deepEqual(done.events.map(event => event.type), ["run.accepted", "step.model", "run.succeeded"]);
  assert.equal((await post("/runs", { ...inv, request: "different" })).status, 409);
  assert.equal((await post("/runs/status", { ...inv.identity, model_id: "unknown" })).status, 404);
  const other = { ...inv.identity, tenant_id: "other-tenant" };
  assert.equal((await post("/runs/status", other)).status, 404);
  assert.equal((await post("/runs/cancel", other)).status, 404);
  assert.equal((await post("/invoke", { ...inv, identity: other, request: "other" })).body.output.request, "other");
  assert.equal((await post("/runs/status", inv.identity)).body.output.request, inv.request);
});

test("cancel fences out a late model response", async () => {
  const inv = invocation("example.meter-intent", "slow");
  await post("/runs", inv);
  await waitFor(inv.identity, state => state.status === "running");
  const cancelled = await post("/runs/cancel", inv.identity);
  assert.equal(cancelled.body.status, "cancelled");
  await sleep(900);
  assert.equal((await post("/runs/status", inv.identity)).body.status, "cancelled");
  assert.equal((await post("/invoke", inv)).body.code, "run_cancelled");
});

test("fails closed on unregistered tools, unverified meters, duplicate calls and provider errors", async () => {
  for (const [request, code] of [
    ["bad tool", "step_failed"], ["unknown meter", "unverified_meter"],
    ["repeated", "tool_limit"], ["provider-secret", "step_failed"],
  ]) {
    const inv = invocation("example.meter-intent", request);
    assert.equal((await post("/runs", inv)).status, 202);
    const failed = await waitFor(inv.identity);
    assert.equal(failed.status, "failed");
    assert.equal(failed.code, code);
    assert(!JSON.stringify(failed).includes("mock internal secret"));
    assert.equal(failed.output, undefined);
  }
});

test("rejects malformed, oversized, overly nested, or unregistered inputs before execution", async () => {
  const inv = invocation();
  assert.equal((await post("/runs", { ...inv, input: "x".repeat(48_001) })).status, 413);
  let input = "deep";
  for (let i = 0; i < 40; i++) input = [input];
  assert.equal((await post("/runs", { ...inv, input })).body.code, "payload_too_deep");
  assert.equal((await post("/runs", { ...inv, schema_version: 2 })).status, 400);
  assert.equal((await post("/runs", { ...inv, tool_url: "https://example.test/" })).status, 400);
  assert.equal((await post("/runs", { ...inv, identity: { ...inv.identity, agent_version: "unknown" } })).status, 422);
  assert.equal((await post("/runs/status", inv.identity)).status, 404);
});

test("fails clearly without a model provider; offline echo still works", async () => {
  const fresh = start(false, "none");
  try {
    assert.equal((await post("/runs", invocation("example.meter-intent"), fresh)).body.code, "provider_not_configured");
    assert.equal((await post("/invoke", invocation(), fresh)).status, 200);
  } finally { await fresh.dispose(); }
});

test("OpenAI adapter uses fixed endpoint and the correct assistant/tool message sequence", async () => {
  const fresh = start(false, "openai");
  try {
    const inv = invocation("example.meter-intent", "meter 55");
    const result = await post("/invoke", inv, fresh);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.deepEqual(result.body.output, { intent: "record_reading", meter_id: "m1", reading: 55 });
  } finally { await fresh.dispose(); }
});

test("SQLite retains status and deduplication across workerd restarts", async () => {
  const inv = invocation();
  await post("/invoke", inv);
  const before = (await post("/runs/status", inv.identity)).body;
  await mf.dispose();
  mf = start(dir);
  const after = await post("/runs/status", inv.identity);
  assert.deepEqual(after, { status: 200, body: before });
  assert.deepEqual(await post("/runs", inv), after);
});
