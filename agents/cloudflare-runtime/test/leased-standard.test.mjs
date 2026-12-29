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
      durableObjects: { COMPLETION_LEDGER: { className: "CompletionLedger", useSQLite: true } },
      script: `import { DurableObject } from "cloudflare:workers";
        const observations = { claims: [], requests: [], completions: [] };
        let configs;
        // A separate synthetic authority owns this ledger, not the runner DO.
        // Exact duplicate completions are acknowledged without a new row.
        export class CompletionLedger extends DurableObject {
          constructor(state,env) {
            super(state,env);
            this.storage = state.storage;
            this.storage.sql.exec("CREATE TABLE IF NOT EXISTS committed (key TEXT PRIMARY KEY, payload TEXT NOT NULL, receipt TEXT NOT NULL)");
          }
          async fetch(req) {
            const {key,body} = await req.json();
            const payload = JSON.stringify(body);
            const state = this.storage.transactionSync(() => {
              const previous = this.storage.sql.exec("SELECT payload FROM committed WHERE key=?",key).toArray()[0];
              if (previous) return previous.payload === payload ? "duplicate" : "conflict";
              this.storage.sql.exec("INSERT INTO committed VALUES(?,?,?)",key,payload,crypto.randomUUID());
              return "committed";
            });
            await this.storage.sync();
            return Response.json({state});
          }
        }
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
              if (config.commitCompletion) {
                const key = "run-v1:" + expected.jobId;
                const name = JSON.stringify([expected.tenantId, expected.jobId]);
                const ledger = env.COMPLETION_LEDGER.get(env.COMPLETION_LEDGER.idFromName(name));
                const committed = await ledger.fetch("http://ledger/commit",{method:"POST",body:JSON.stringify({key,body})});
                const {state} = await committed.json();
                if (state !== "committed" && state !== "duplicate") return new Response(null,{status:409});
              }
              if (config.rejectComplete) return new Response(null, {status:503});
              return Response.json({state:"accepted"});
            }
            return new Response(null,{status:404});
          }
          if (url.href !== "https://openrouter.ai/api/v1/chat/completions" ||
              req.headers.get("authorization") !== "Bearer " + env.LEASE_SECRET) return new Response(null,{status:401});
          const body = await req.json();
          if (body.messages?.[0]?.content?.includes("Calculate the synthetic invoice")) {
            const input = JSON.parse(body.messages[1].content);
            const mode = configs[input.case]?.mode;
            const first = body.messages.length === 2;
            if (body.model !== "mock/standard-model" || body.messages[1].role !== "user" ||
                body.max_completion_tokens !== 800 || (first ? body.response_format !== undefined : body.response_format?.type !== "json_object") ||
                JSON.stringify(body).includes(env.LEASE_SECRET) || body.tools?.length !== 1 ||
                body.tools[0].function.name !== "calculate_minor" || body.parallel_tool_calls !== false ||
                (first ? body.tool_choice?.function?.name !== "calculate_minor" : body.tool_choice !== "none"))
              return new Response(null,{status:400});
            observations.requests.push(body);
            const usage = {prompt_tokens:11,completion_tokens:4,total_tokens:15};
            if (first) {
              const args = {cents:input.cents,quantity:input.quantity};
              if (mode === "wrong-args") args.cents++;
              const call = {id:"calculation-1",type:"function",function:{name:mode === "wrong-tool" ? "other" : "calculate_minor",arguments:JSON.stringify(args)}};
              if (mode === "tool-echo") call.function.arguments = JSON.stringify({...args,extra:env.LEASE_SECRET});
              if (mode === "duplicate-args") call.function.arguments = '{"cents":37,"quantity":3,"cents":37}';
              if (mode === "no-tool") return Response.json({choices:[{finish_reason:"stop",message:{content:JSON.stringify({kind:"invoice",totalMinor:37})}}],usage});
              return Response.json({choices:[{finish_reason:"tool_calls",message:{content:null,tool_calls:mode === "multi-tool" ? [call,call] : [call]}}],usage});
            }
            if (body.messages.length !== 4 || body.messages[2].role !== "assistant" ||
                body.messages[2].tool_calls?.[0]?.id !== "calculation-1" ||
                body.messages[3].role !== "tool" || body.messages[3].tool_call_id !== "calculation-1")
              return new Response(null,{status:400});
            const evidence = JSON.parse(body.messages[3].content);
            if (evidence.totalMinor !== input.cents * input.quantity) return new Response(null,{status:422});
            if (mode === "second-fail") return new Response(null,{status:503});
            if (mode === "second-park") await new Promise(resolve => setTimeout(resolve,12000));
            if (mode === "second-tool") return Response.json({choices:[{finish_reason:"tool_calls",message:{content:null,tool_calls:body.messages[2].tool_calls}}],usage});
            return Response.json({choices:[{finish_reason:"stop",message:{content:JSON.stringify({kind:"invoice",
              totalMinor:evidence.totalMinor + (mode === "wrong-total" ? 1 : 0)})}}],usage});
          }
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

test("actual Queue -> leased calculation -> QuickJS tool and final proposal", async () => {
  const id = "tool-actual-queue";
  const before = await observations();
  await configure(id,{claim:await claim(id,{operation:"demo.standard.calculate"},{case:id,cents:21,quantity:4})});
  const producer = await mf.getQueueProducer("JOBS","leased-standard");
  await producer.send(id);
  const until=Date.now()+7000;
  let seen;
  do { seen=await observations(); if (seen.completions.length>before.completions.length) break; await sleep(20); } while (Date.now()<until);
  assert.deepEqual(seen.claims.slice(before.claims.length),[{jobId:id}]);
  assert.equal(seen.requests.length-before.requests.length,2);
  assert.equal(seen.completions.length-before.completions.length,1);
  assert.deepEqual(seen.completions.at(-1).result,{kind:"invoice",totalMinor:84});
  assert.deepEqual(JSON.parse(seen.requests.at(-1).messages[3].content),{totalMinor:84});
});

test("leased calculation runs exactly one local tool between two pinned model calls", async () => {
  const id = "tool-queue-job";
  const first = await claim(id,{operation:"demo.standard.calculate"},{case:id,cents:37,quantity:3});
  const baseline = await observations();
  await configure(id,{claim:first,rejectComplete:true});
  assert.equal(await deliver(id),"retry");
  const seen = await observations();
  const requests = seen.requests.slice(baseline.requests.length);
  assert.equal(requests.length,2);
  assert.deepEqual(JSON.parse(requests[1].messages[3].content),{totalMinor:111});
  assert.deepEqual(seen.completions.at(-1).result,{kind:"invoice",totalMinor:111});
  const rows = await database(id);
  assert(!JSON.stringify(rows).includes(secret));
  const history = JSON.parse(rows.find(r => r.kind === "messages").payload);
  assert.deepEqual(history.map(x=>x.role),["user","assistant","tool","assistant"]);
  assert.equal(history[2].tool_status,"success");
  assert.deepEqual(JSON.parse(history[3].content),{kind:"invoice",totalMinor:111});
  await configure(id,{claim:first});
  await restart();
  assert.equal(await deliver(id),"ack");
  assert.equal((await observations()).requests.length,0);
  assert.deepEqual((await observations()).completions[0].result,{kind:"invoice",totalMinor:111});
});

test("leased calculation rejects invalid tools, arguments, extra steps and inconsistent totals", async () => {
  for (const [mode, count] of [["no-tool",1],["wrong-tool",1],["wrong-args",1],["tool-echo",1],["duplicate-args",1],["multi-tool",1],
    ["second-fail",2],["second-tool",2],["wrong-total",2]]) {
    const id = "calc-"+mode, first = await claim(id,{operation:"demo.standard.calculate"},{case:id,cents:37,quantity:3});
    const before = await observations();
    await configure(id,{claim:first,mode});
    assert.equal(await deliver(id),"retry",mode);
    const seen = await observations();
    assert.equal(seen.requests.length-before.requests.length,count,mode);
    assert.equal(seen.completions.length,before.completions.length,mode);
    const rows = await database(id);
    assert(!JSON.stringify(rows).includes(secret),mode);
    assert.equal(JSON.parse(rows.find(r=>r.kind==="leased_standard_attempt_v1").payload).result,undefined,mode);
    const history=JSON.parse(rows.find(r=>r.kind==="messages").payload);
    assert.equal(history.filter(m=>m.role==="tool").length,count-1,mode);
    await configure(id,{claim:first});
    assert.equal(await deliver(id),"retry",mode);
    assert.equal((await observations()).requests.length,seen.requests.length,mode);
  }
});

test("leased calculation has an aggregate request cap and safely stops before excess inference", async () => {
  const id = "tool-large-input";
  const first = await claim(id,{operation:"demo.standard.calculate"},
    {case:id,cents:37,quantity:3,padding:"x".repeat(15_800)});
  const before = await observations();
  await configure(id,{claim:first});
  assert.equal(await deliver(id),"retry");
  const seen = await observations();
  assert.equal(seen.requests.length-before.requests.length,1,"first request fits, paired history exceeds aggregate limit");
  assert.equal(seen.completions.length,before.completions.length);
  const rows = await database(id);
  assert.equal(JSON.parse(rows.find(r=>r.kind==="leased_standard_attempt_v1").payload).result,undefined);
  assert.deepEqual(JSON.parse(rows.find(r=>r.kind==="messages").payload).map(m=>m.role),["user","assistant","tool"]);
  assert.equal(await deliver(id),"retry");
  assert.equal((await observations()).requests.length,seen.requests.length);
});

test("leased calculation interrupted between tool and final completion never replays the same generation", { timeout: 15000 }, async () => {
  const id="tool-interrupted", fields={operation:"demo.standard.calculate"}, input={case:id,cents:37,quantity:3};
  const first=await claim(id,fields,input);
  const before=await observations();
  await configure(id,{claim:first,mode:"second-park"});
  const pending=deliver(id).catch(()=>"disconnected");
  const until=Date.now()+4000;
  while ((await observations()).requests.length < before.requests.length+2 && Date.now()<until) await sleep(20);
  assert.equal((await observations()).requests.length,before.requests.length+2);
  const rows=await database(id);
  assert.deepEqual(JSON.parse(rows.find(r=>r.kind==="messages").payload).map(m=>m.role),["user","assistant","tool"]);
  assert.equal(JSON.parse(rows.find(r=>r.kind==="leased_standard_attempt_v1").payload).result,undefined);
  await restart();
  void pending;
  await configure(id,{claim:first});
  assert.equal(await deliver(id),"retry");
  assert.equal((await observations()).requests.length,0);
  assert.equal((await observations()).completions.length,0);
  const second=await claim(id,{...fields,generation:2,dispatchId:"dispatch-2"},input);
  await configure(id,{claim:second});
  assert.equal(await deliver(id),"ack");
  const seen=await observations();
  assert.equal(seen.requests.length,2);
  assert.deepEqual(seen.completions[0].result,{kind:"invoice",totalMinor:111});
  const after=await database(id);
  assert.equal(after.filter(r=>r.kind==="thread").length,1);
  assert(!JSON.stringify(after).includes(secret));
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

// These faults are injected into the real SQLite document table, not a mock
// store or a provider exception. The trigger runs within the receipt write.
async function receiptFault(id, completed) {
  const db = await mf.unsafeGetDurableObjectStorage("leased-standard", "LeasedJob", { name: shard(id) });
  await db.exec(`CREATE TRIGGER fixture_receipt_fault AFTER INSERT ON sa_documents
    WHEN NEW.kind = 'leased_standard_attempt_v1' AND
      json_extract(NEW.payload, '$.generation') = 2 AND
      json_type(NEW.payload, '$.result') IS ${completed ? "NOT NULL" : "NULL"}
    BEGIN SELECT RAISE(ABORT, 'fixture_receipt_fault'); END`);
}
async function clearReceiptFault(id) {
  const db = await mf.unsafeGetDurableObjectStorage("leased-standard", "LeasedJob", { name: shard(id) });
  await db.exec("DROP TRIGGER fixture_receipt_fault");
}
function readAttempt(rows) { return JSON.parse(rows.find(r => r.kind === "leased_standard_attempt_v1").payload); }

test("leased pre-dispatch write rollback preserves prior attempt and allows exact retry", async () => {
  const id = "rollback-before-dispatch";
  const first = await claim(id);
  await configure(id, {claim:first});
  assert.equal(await deliver(id), "ack");
  const prior = await database(id);
  assert.deepEqual(readAttempt(prior).result, {kind:"invoice",totalMinor:37});
  const next = await claim(id,{generation:2,dispatchId:"dispatch-2"},{case:id,cents:41});
  await receiptFault(id, false);
  const baseline = await observations();
  await configure(id,{claim:next});
  assert.equal(await deliver(id),"retry");
  assert.deepEqual(await database(id),prior,"old receipt and every conversation row roll back together");
  const failed = await observations();
  assert.equal(failed.requests.length,baseline.requests.length);
  assert.equal(failed.completions.length,baseline.completions.length);
  await restart();
  assert.deepEqual(await database(id),prior,"rollback survives eviction");
  await clearReceiptFault(id);
  assert.equal(await deliver(id),"ack","no started checkpoint, so exact generation can retry");
  const observed = await observations();
  assert.equal(observed.requests.length,1);
  assert.equal(observed.completions.length,1);
  assert.deepEqual(observed.completions[0].result,{kind:"invoice",totalMinor:41});
  const after = await database(id);
  assert.equal(readAttempt(after).generation,2);
  assert.equal(after.filter(r=>r.kind==="thread").length,1);
  assert(!after.some(r=>r.id && prior.some(old=>old.id===r.id)),"prior history removed only on committed replacement");
});

test("leased final receipt write rollback forbids same-generation inference replay", async () => {
  const id = "rollback-after-calculation", fields={operation:"demo.standard.calculate"};
  const first = await claim(id,fields,{case:id,cents:37,quantity:3});
  await configure(id,{claim:first});
  assert.equal(await deliver(id),"ack");
  const next = await claim(id,{...fields,generation:2,dispatchId:"dispatch-2"},{case:id,cents:41,quantity:3});
  await receiptFault(id,true);
  const baseline = await observations();
  await configure(id,{claim:next});
  assert.equal(await deliver(id),"retry");
  const seen = await observations();
  assert.equal(seen.requests.length-baseline.requests.length,2);
  assert.equal(seen.completions.length,baseline.completions.length,"no completion before durable result receipt");
  const rows = await database(id);
  assert.equal(readAttempt(rows).generation,2);
  assert.equal(readAttempt(rows).result,undefined);
  const history=JSON.parse(rows.find(r=>r.kind==="messages").payload);
  assert.deepEqual(history.map(m=>m.role),["user","assistant","tool","assistant"]);
  assert.equal(history[2].tool_status,"success");
  assert.deepEqual(JSON.parse(history[3].content),{kind:"invoice",totalMinor:123});
  await restart();
  assert.deepEqual(await database(id),rows);
  await clearReceiptFault(id);
  assert.equal(await deliver(id),"retry","a full conversation is not a committed attempt result");
  assert.equal((await observations()).requests.length,0);
  assert.equal((await observations()).completions.length,0);
  const newer = await claim(id,{...fields,generation:3,dispatchId:"dispatch-3"},{case:id,cents:41,quantity:3});
  await configure(id,{claim:newer});
  assert.equal(await deliver(id),"ack");
  const recovered=await observations();
  assert.equal(recovered.requests.length,2);
  assert.equal(recovered.completions.length,1);
  assert.deepEqual(recovered.completions[0].result,{kind:"invoice",totalMinor:123});
  const after=await database(id);
  assert.equal(readAttempt(after).generation,3);
  assert.equal(after.filter(r=>r.kind==="thread").length,1);
  assert(!JSON.stringify(after).includes(secret));
});

test("authority commits before an unsuccessful acknowledgement; retry makes no new model call or ledger write", async () => {
  const id = "authority-commit-lost-ack";
  const first = await claim(id,{operation:"demo.standard.calculate"},{case:id,cents:21,quantity:4});
  await configure(id,{claim:first,commitCompletion:true,rejectComplete:true});
  async function ledger() {
    const db = await mf.unsafeGetDurableObjectStorage("network-fixture","CompletionLedger",{
      name:JSON.stringify(["tenant-1",id])});
    return db.exec("SELECT key,payload,receipt FROM committed ORDER BY key");
  }
  const baseline = await observations();
  assert.equal(await deliver(id),"retry","authority response fails after its durable commit");
  const failed = await observations();
  assert.equal(failed.requests.length-baseline.requests.length,2);
  assert.equal(failed.completions.length-baseline.completions.length,1);
  const local = await database(id);
  const saved = await ledger();
  assert.equal(saved.length,1);
  assert.equal(saved[0].key,"run-v1:"+id);
  assert.match(saved[0].receipt,/^[a-f0-9-]{36}$/);
  assert.deepEqual(JSON.parse(saved[0].payload),failed.completions.at(-1));
  assert.deepEqual(JSON.parse(saved[0].payload).result,{kind:"invoice",totalMinor:84});
  assert.deepEqual(readAttempt(local).result,{kind:"invoice",totalMinor:84});
  await configure(id,{claim:first,commitCompletion:true});
  await restart();
  assert.deepEqual(await ledger(),saved,"business-side row survives independently of runner restart");
  assert.deepEqual(await database(id),local);
  assert.equal(await deliver(id),"ack");
  const retry=await observations();
  assert.equal(retry.requests.length,0);
  assert.deepEqual(retry.completions,[JSON.parse(saved[0].payload)]);
  assert.deepEqual(await ledger(),saved,"exact completion replay must not create another record");
  assert.deepEqual(await database(id),local,"cached result requires no change to conversation history");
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
