import assert from "node:assert/strict";
import { before, after, test } from "node:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

const domain = "example-dispatch-v1", algorithm = "ML-KEM-1024+A256GCM";
const secret = "synthetic-standard-lease-58fd25";
const instance = "instance-A", recipient = "runner-A";
const operation = "demo.standard.read";
const bundle = fileURLToPath(new URL("../.bundle/leased-standard/", import.meta.url));
let dir, mf, pair, pkcs8, cases = {};
const b64url = v => Buffer.from(v).toString("base64url");
const shard = id => JSON.stringify(["leased-standard-v1", instance, recipient, id]);

async function claim(jobId, fields = {}, input = { case: jobId, cents: 37 }) {
  const context = { version: 1, algorithm, instanceId: instance, tenantId: "tenant-1", recipientId: recipient,
    keyId: "active", operation, jobId, generation: 1, dispatchId: "dispatch-1",
    expiresAt: Math.floor(Date.now() / 1000) + 120, ...fields };
  const ordered = ["version", "algorithm", "instanceId", "tenantId", "recipientId", "keyId",
    "operation", "jobId", "generation", "dispatchId", "expiresAt"];
  const aad = Buffer.concat([Buffer.from(domain + "\0"), ...ordered.flatMap(key => {
    const bytes = Buffer.from(String(context[key])), size = Buffer.alloc(4);
    size.writeUInt32BE(bytes.length);
    return [size, bytes];
  })]);
  const { sharedKey, ciphertext } = await crypto.subtle.encapsulateBits("ML-KEM-1024", pair.publicKey);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const key = await crypto.subtle.importKey("raw", sharedKey, "AES-GCM", false, ["encrypt"]);
  return { state: "claimed", context, input, envelope: { algorithm, encapsulation: b64url(ciphertext),
    nonce: b64url(nonce), ciphertext: b64url(await crypto.subtle.encrypt({
      name: "AES-GCM", iv: nonce, additionalData: aad,
    }, key, Buffer.from(secret))) } };
}

async function start() {
  const wasm = (await readdir(bundle)).find(entry => entry.endsWith(".wasm"));
  assert(wasm);
  return new Miniflare({ ...convertV4MiniflareOptions({ workers: [
    { name: "leased-standard", modulesRoot: bundle, modules: [
      { type: "ESModule", path: join(bundle, "fixture-leased-worker.js") },
      { type: "CompiledWasm", path: join(bundle, wasm) },
    ], compatibilityDate: "2026-11-30", compatibilityFlags: ["nodejs_compat", "webcrypto_modern_algorithms"],
      durableObjects: { LEASED_JOBS: { className: "LeasedJob", useSQLite: true } },
      bindings: { KEY: pkcs8, AAD_DOMAIN: domain, STANDARD_STORAGE_KEY: "ab".repeat(32) },
      outboundService: "network-fixture",
      queueConsumers: { delivery: { maxBatchSize: 1, maxBatchTimeout: 0.1 } },
      queueProducers: { JOBS: { queueName: "delivery" } } },
    { name: "network-fixture", modules: true, bindings: { CASES: JSON.stringify(cases), LEASE_SECRET: secret },
      script: `const observations = { claims: [], requests: [], completions: [] };
        let configs;
        export default { async fetch(req, env) {
          configs ??= JSON.parse(env.CASES);
          const url = new URL(req.url);
          if (url.pathname === "/observed") return Response.json(observations);
          if (url.pathname === "/configure") {
            const { id, config } = await req.json();
            configs[id] = config; return Response.json({ ok: true });
          }
          if (url.origin === "https://authority.example") {
            if (req.headers.get("authorization") !== "Bearer mock-worker-service-key") return new Response(null, {status:401});
            const body = await req.json();
            if (url.pathname === "/claim") {
              observations.claims.push(body);
              const config = configs[body.jobId];
              return config ? Response.json(config.claim) : new Response(null,{status:404});
            }
            if (url.pathname === "/complete") {
              const config = configs[body.fence?.jobId];
              const expected = config?.claim?.context;
              if (!expected || body.fence.generation !== expected.generation || body.fence.dispatchId !== expected.dispatchId ||
                  body.fence.tenantId !== expected.tenantId || body.fence.instanceId !== expected.instanceId ||
                  body.fence.recipientId !== expected.recipientId || body.fence.operation !== expected.operation ||
                  req.headers.get("idempotency-key") !== "run-v1:" + expected.jobId)
                return new Response(null, {status:409});
              observations.completions.push(body);
              if (config.rejectComplete) return new Response(null, {status:503});
              return Response.json({state:"accepted"});
            }
            return new Response(null,{status:404});
          }
          if (url.href !== "https://openrouter.ai/api/v1/chat/completions" ||
              req.headers.get("authorization") !== "Bearer " + env.LEASE_SECRET) return new Response(null,{status:401});
          const body = await req.json();
          if (body.model !== "mock/standard-model" || body.messages?.length !== 2 ||
              body.messages[0].role !== "system" || !body.messages[0].content.includes("Classify the synthetic input") ||
              body.messages[1].role !== "user" || body.response_format?.type !== "json_object" ||
              body.max_completion_tokens !== 800 || JSON.stringify(body).includes(env.LEASE_SECRET) ||
              Object.keys(body).sort().join(",") !== "max_completion_tokens,messages,model,response_format")
            return new Response(null,{status:400});
          const input = JSON.parse(body.messages[1].content);
          observations.requests.push(body);
          const mode = configs[input.case]?.mode;
          if (mode === "fail") return new Response(null,{status:500});
          if (mode === "delay") await new Promise(resolve => setTimeout(resolve,3000));
          if (mode === "park") await new Promise(resolve => setTimeout(resolve,12000));
          const encoded = env.LEASE_SECRET.split("").map(c => String.fromCharCode(92) + "u" + c.charCodeAt(0).toString(16).padStart(4,"0")).join("");
          const content = mode === "echo" ? env.LEASE_SECRET : mode === "escaped-echo" ? '{"kind":"' + encoded + '","totalMinor":37}' : mode === "invalid" ? '{"kind":"invoice","totalMinor":"37"}' :
            JSON.stringify({kind:"invoice",totalMinor:input.cents});
          return Response.json({choices:[{finish_reason:"stop",message:{content}}],usage:{prompt_tokens:11,completion_tokens:4,total_tokens:15}});
        }}` },
  ] }), resourcePersistencePath: dir, unsafeInspectDurableObjects: true });
}
async function configure(id, config) {
  cases[id] = config;
  const worker = await mf.getWorker("network-fixture");
  const response = await worker.fetch("http://mock/configure", { method:"POST", body: JSON.stringify({ id, config }) });
  assert.equal(response.status, 200); await response.arrayBuffer();
}
async function observations() {
  const mock = await mf.getWorker("network-fixture");
  return (await mock.fetch("http://mock/observed")).json();
}
async function deliver(id) {
  const response = await mf.dispatchFetch("http://fixture/test/deliver", { method: "POST", body: JSON.stringify(id) });
  assert.equal(response.status, 200);
  return (await response.json()).outcome;
}
async function database(id) {
  const db = await mf.unsafeGetDurableObjectStorage("leased-standard", "LeasedJob", { name: shard(id) });
  return db.exec("SELECT id,kind,payload FROM sa_documents ORDER BY id,kind");
}
async function restart() { await mf.dispose(); mf = await start(); }

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "ohagent-leased-standard-"));
  pair = await crypto.subtle.generateKey("ML-KEM-1024", true, ["encapsulateBits", "decapsulateBits"]);
  pkcs8 = Buffer.from(await crypto.subtle.exportKey("pkcs8", pair.privateKey)).toString("base64");
  mf = await start();
});
after(async () => { await mf?.dispose(); await rm(dir, {recursive:true,force:true}); });

test("actual Queue -> job DO -> leased Standard model -> authoritative completion", async () => {
  const id = "queue-job";
  await configure(id, { claim: await claim(id) });
  const producer = await mf.getQueueProducer("JOBS", "leased-standard");
  await producer.send(id);
  const until = Date.now() + 7000;
  let observed;
  do { observed = await observations(); if (observed.completions.length) break; await sleep(20); } while (Date.now() < until);
  assert.deepEqual(observed.claims, [{ jobId: id }]);
  assert.equal(observed.requests.length, 1, JSON.stringify(observed));
  assert.deepEqual(JSON.parse(observed.requests[0].messages[1].content), {case:id,cents:37});
  assert.equal(observed.completions.length, 1);
  assert.deepEqual(observed.completions[0].result, {kind:"invoice",totalMinor:37});
  const rows = await database(id);
  assert(!JSON.stringify(rows).includes(secret));
  const history = JSON.parse(rows.find(r => r.kind === "messages").payload);
  assert.deepEqual(history.map(x => x.role), ["user", "assistant"]);
  assert.deepEqual(JSON.parse(history[1].content), {kind:"invoice",totalMinor:37});
  assert.deepEqual(history[1].metadata.usage, {promptTokens:11,completionTokens:4,totalTokens:15});
  assert.deepEqual(JSON.parse(rows.find(r => r.kind === "thread").payload).env, {});
  const receipt = JSON.parse(rows.find(r => r.kind === "leased_standard_attempt_v1").payload);
  assert.deepEqual(receipt.result,{kind:"invoice",totalMinor:37});
});

test("committed attempt survives lost completion across workerd restart; stale or changed claims fail closed", async () => {
  const id = "retry-job";
  const first = await claim(id);
  await configure(id, { claim: first, rejectComplete: true });
  assert.equal(await deliver(id), "retry");
  assert.equal((await observations()).requests.filter(r => JSON.parse(r.messages[1].content).case === id).length, 1);
  await configure(id, { claim: first });
  await restart();
  assert.equal(await deliver(id), "ack");
  let seen = await observations();
  assert.equal(seen.requests.length, 0, "same-generation completion retry must not call provider");
  assert.deepEqual(seen.completions[0].result,{kind:"invoice",totalMinor:37});
  await configure(id, { claim: { ...first, input: {case:id,cents:41} } });
  assert.equal(await deliver(id), "retry");
  const foreign = await claim(id, { tenantId:"different-tenant", generation:2, dispatchId:"dispatch-2" });
  await configure(id, { claim: foreign });
  assert.equal(await deliver(id), "retry");
  assert.equal((await observations()).completions.length, 1);
  assert.equal((await observations()).requests.length, 0);
  const second = await claim(id, { generation:2, dispatchId:"dispatch-2" }, {case:id,cents:41});
  await configure(id, { claim: second });
  assert.equal(await deliver(id), "ack");
  seen = await observations();
  assert.equal(seen.requests.length, 1);
  assert.deepEqual(seen.completions.at(-1).result,{kind:"invoice",totalMinor:41});
  await configure(id, { claim: first });
  assert.equal(await deliver(id), "retry");
  assert.equal((await observations()).requests.length, 1);
  assert.equal((await observations()).completions.length, 2);
  const rows = await database(id);
  assert.equal(rows.filter(r => r.kind === "thread").length, 1);
  assert(!JSON.stringify(rows).includes(secret));
});

test("invalid, echoed or ambiguous model results cannot become completions or replay a generation", async () => {
  const start = await observations();
  for (const mode of ["invalid","echo","escaped-echo","fail"]) {
    const id = "failed-" + mode, first = await claim(id);
    await configure(id, { claim:first, mode });
    assert.equal(await deliver(id), "retry", mode);
    const rows = await database(id);
    assert(!JSON.stringify(rows).includes(secret));
    assert(!JSON.parse(rows.find(r => r.kind === "leased_standard_attempt_v1").payload).result);
    assert(!JSON.parse(rows.find(r => r.kind === "messages").payload).some(m => m.role === "assistant"));
    await configure(id, { claim:first });
    assert.equal(await deliver(id), "retry", "interrupted generation cannot reissue the model");
  }
  let seen = await observations();
  assert.equal(seen.requests.length, start.requests.length + 4);
  assert.equal(seen.completions.length, start.completions.length);
  const id = "failed-fail";
  await restart();
  assert.equal(await deliver(id), "retry");
  assert.equal((await observations()).requests.length, 0, "durable started receipt survives eviction");
  const second = await claim(id,{generation:2,dispatchId:"dispatch-2"});
  await configure(id,{claim:second});
  assert.equal(await deliver(id),"ack");
  seen = await observations();
  assert.equal(seen.requests.length,1);
  assert.equal(seen.completions.length,1);
});

test("unauthenticated or mismatched claim is not a Standard session", async () => {
  const baseline = await observations();
  for (const [id, fields] of [
    ["expired",{expiresAt:1}],["unknown-operation",{operation:"demo.write"}],
    ["wrong-recipient",{recipientId:"runner-B"}],["wrong-instance",{instanceId:"instance-B"}],
    ["wrong-job",{jobId:"other"}],["unknown-key",{keyId:"old"}],
  ]) {
    await configure(id,{claim:await claim(id,fields)});
    assert.equal(await deliver(id),"retry",id);
    const rows = await database(id);
    assert.deepEqual(rows,[]);
  }
  const id = "credential-input";
  await configure(id, { claim: await claim(id, {}, {case:id,cents:37, note:secret}) });
  assert.equal(await deliver(id),"retry");
  assert.deepEqual(await database(id), [], "literal credential is rejected before any job record");
  await configure("terminal", { claim:{state:"terminal"} });
  assert.equal(await deliver("terminal"),"ack");
  assert.equal((await observations()).requests.length,baseline.requests.length);
  assert.equal((await observations()).completions.length,baseline.completions.length);
});

test("job DO serializes concurrent delivery and lease expiry prevents late completion", { timeout: 15000 }, async () => {
  const id = "concurrent-job";
  await configure(id,{claim:await claim(id),mode:"delay"});
  const before = await observations();
  const first = deliver(id);
  const started = Date.now() + 4000;
  while ((await observations()).requests.length === before.requests.length && Date.now() < started) await sleep(20);
  assert.equal((await observations()).requests.length, before.requests.length + 1);
  assert.equal(await deliver(id),"retry","overlapping delivery cannot start a second invocation");
  assert.equal(await first,"ack");
  assert.equal((await observations()).requests.length,before.requests.length + 1);
  assert.equal((await observations()).completions.length,before.completions.length + 1);
  const late = "expired-in-flight";
  const expiring = await claim(late,{expiresAt:Math.floor(Date.now()/1000)+2});
  await configure(late,{claim:expiring,mode:"delay"});
  assert.equal(await deliver(late),"retry");
  const after = await observations();
  assert.equal(after.requests.length,before.requests.length + 2,"provider began before expiry");
  assert.equal(after.completions.length,before.completions.length + 1,"expired response cannot complete");
  const rows = await database(late);
  assert(!JSON.stringify(rows).includes(secret));
  assert.equal(JSON.parse(rows.find(r => r.kind === "leased_standard_attempt_v1").payload).result,undefined);
  await configure(late,{claim:expiring});
  assert.equal(await deliver(late),"retry");
  assert.equal((await observations()).requests.length,after.requests.length);
});

test("eviction during a leased Standard provider call does not replay the started generation", { timeout: 15000 }, async () => {
  const id = "interrupted-job", first = await claim(id);
  await configure(id,{claim:first,mode:"park"});
  const before = await observations();
  const inFlight = deliver(id).catch(() => "disconnected");
  const until = Date.now()+4000;
  while ((await observations()).requests.length === before.requests.length && Date.now()<until) await sleep(20);
  assert.equal((await observations()).requests.length,before.requests.length+1);
  const started = await database(id);
  const receipt = JSON.parse(started.find(r => r.kind === "leased_standard_attempt_v1").payload);
  assert.equal(receipt.generation,1);
  assert.equal(receipt.result,undefined);
  assert.equal(JSON.parse(started.find(r => r.kind === "thread").payload).status.state,"running");
  await restart();
  void inFlight;
  await configure(id,{claim:first});
  assert.equal(await deliver(id),"retry");
  assert.equal((await observations()).requests.length,0);
  assert.equal((await observations()).completions.length,0);
  const second=await claim(id,{generation:2,dispatchId:"dispatch-2"});
  await configure(id,{claim:second});
  assert.equal(await deliver(id),"ack");
  const rows=await database(id);
  assert.equal(rows.filter(r=>r.kind==="thread").length,1);
  assert(!JSON.stringify(rows).includes(secret));
  assert.equal((await observations()).requests.length,1);
  assert.equal((await observations()).completions.length,1);
});
