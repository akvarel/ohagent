import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { before, after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

const algorithm = "ML-KEM-1024+A256GCM";
const domain = process.env.TEST_AAD_DOMAIN || "example-dispatch-v1";
const secret = "synthetic-openrouter-key";
const fixtureJava = process.env.JAVA_25 || "java";
const javaVersion = spawnSync(fixtureJava, ["-version"], { encoding: "utf8" }).stderr;
const hasJava = Number(/version "(\d+)/.exec(javaVersion ?? "")?.[1]) >= 25;
const context = {
  version: 1, algorithm, instanceId: "instance-A", tenantId: "tenant-1", recipientId: "runner-A",
  keyId: "active", operation: "demo.read", jobId: "job-01", generation: 3, dispatchId: "dispatch-2",
  expiresAt: Math.floor(Date.now() / 1000) + 120,
};
let worker, pair, fixture, pkcs8, spki;
const b64 = v => Buffer.from(v).toString("base64");
const b64url = v => Buffer.from(v).toString("base64url");
const aad = c => {
  const values = [c.version, c.algorithm, c.instanceId, c.tenantId, c.recipientId, c.keyId,
    c.operation, c.jobId, c.generation, c.dispatchId, c.expiresAt].map(v => Buffer.from(String(v)));
  return Buffer.concat([Buffer.from(domain + "\0"), ...values.flatMap(v => {
    const n = Buffer.alloc(4);
    n.writeUInt32BE(v.length);
    return [n, v];
  })]);
};

async function webcryptoSeal(c, value) {
  const { sharedKey, ciphertext } = await crypto.subtle.encapsulateBits("ML-KEM-1024", pair.publicKey);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const key = await crypto.subtle.importKey("raw", sharedKey, "AES-GCM", false, ["encrypt"]);
  return { algorithm, encapsulation: b64url(ciphertext), nonce: b64url(nonce),
    ciphertext: b64url(await crypto.subtle.encrypt({
      name: "AES-GCM", iv: nonce, additionalData: aad(c),
    }, key, Buffer.from(value))) };
}

before(async () => {
  pair = await crypto.subtle.generateKey("ML-KEM-1024", true, ["encapsulateBits", "decapsulateBits"]);
  pkcs8 = b64(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  spki = b64(await crypto.subtle.exportKey("spki", pair.publicKey));
  fixture = {
    state: "claimed", context,
    envelope: await webcryptoSeal(context, secret),
    input: { note: "synthetic-only" },
  };
  worker = new Miniflare(convertV4MiniflareOptions({ workers: [
    {
      name: "leased", modules: true, compatibilityDate: "2026-11-30",
      compatibilityFlags: ["webcrypto_modern_algorithms"],
      scriptPath: fileURLToPath(new URL("./.bundle/leased/leased-worker.js", import.meta.url)),
      outboundService: "network-fixture",
      bindings: { KEY: pkcs8, AAD_DOMAIN: domain },
      queueConsumers: { delivery: { maxBatchSize: 1, maxBatchTimeout: 0.1 } },
      queueProducers: { JOBS: { queueName: "delivery" } },
    },
    {
      name: "network-fixture", modules: true, bindings: { FIXTURE: JSON.stringify(fixture) },
      script: `let completeCount = 0;
      export default { async fetch(req, env) {
        const url = new URL(req.url);
        if (url.pathname === "/observed") return Response.json({completeCount});
        if (url.origin === "https://authority.example") {
          if (req.headers.get("authorization") !== "Bearer mock-worker-service-key") return new Response(null, {status: 401});
          const body = await req.json();
          if (url.pathname === "/claim") {
            if (body.jobId === "job-fake") return new Response("forged", {status: 403});
            if (body.jobId === "job-cancelled") return Response.json({state: "terminal"});
            if (body.jobId === "job-01") return new Response(env.FIXTURE);
          }
          if (url.pathname === "/complete" && body.fence?.generation === 3 &&
              body.fence?.dispatchId === "dispatch-2" && body.result?.proposal === "synthetic-proposal" &&
              req.headers.get("idempotency-key") === "run-v1:job-01") {
            completeCount++;
            return Response.json({state:"accepted"});
          }
          return new Response(null, {status: 409});
        }
        if (url.href !== "https://openrouter.ai/api/v1/chat/completions" ||
            req.headers.get("authorization") !== "Bearer synthetic-openrouter-key") return new Response(null,{status:401});
        const body = await req.json();
        if (body.model !== "mock/model" || body.messages?.[0]?.role !== "user" ||
            body.messages?.[0]?.content?.includes("synthetic-openrouter-key")) return new Response(null,{status:400});
        if (body.messages[0].content.includes("redirect-me"))
          return Response.redirect("https://authority.example/claim", 307);
        return Response.json({choices: [{finish_reason:"stop", message:{content:"synthetic-proposal"}}]});
      } };`,
    },
  ] }));
});
after(async () => { await worker?.dispose(); });

async function post(path, claim = fixture, extra = {}) {
  const response = await worker.dispatchFetch("http://fixture" + path, {
    method: "POST",
    body: JSON.stringify({ pkcs8, domain, input: claim, ...extra }),
  });
  return { status: response.status, body: await response.json() };
}

test("canonical AAD matches independent uint32-BE fixture in workerd", async () => {
  assert.deepEqual(await post("/aad"), { status: 200, body: { aad: aad(context).toString("base64") } });
  assert.equal(aad(context).subarray(0, domain.length + 1).toString("hex"),
    Buffer.from(domain + "\0").toString("hex"));
});

test("Java 25 JCA SPKI/AES-GCM can seal UTF-8 bytes that workerd opens", {
  skip: !hasJava && process.env.REQUIRE_JAVA_INTEROP !== "1" ? "JDK 25 not installed" : false,
}, async () => {
  assert(hasJava, "Java interop required; set JAVA_25 to a JDK 25+ java binary");
  const text = "synthetic–atļauja‧测试";
  const sealed = execFileSync(fixtureJava, [fileURLToPath(new URL("./EnvelopeFixture.java", import.meta.url))], {
    input: [spki, aad(context).toString("base64"), b64(Buffer.from(text)), ""].join("\n"),
    encoding: "utf8",
  }).trim();
  const [encapsulation, nonce, ciphertext] = sealed.split("\n");
  const claim = { ...fixture, envelope: { algorithm, encapsulation, nonce, ciphertext } };
  assert.deepEqual(await post("/decode", claim), { status: 200, body: { bytes: b64(Buffer.from(text)) } });
  assert.equal((await post("/decode", { ...claim, context: { ...context, generation: 4 } })).status, 400);
});

test("GCM rejects wrong key and modified envelope or context", async () => {
  const ok = await post("/decode");
  assert.deepEqual(ok, { status: 200, body: { bytes: b64(Buffer.from(secret)) } });
  for (const field of ["encapsulation", "nonce", "ciphertext"]) {
    const bytes = Buffer.from(fixture.envelope[field], "base64url");
    bytes[bytes.length - 1] ^= 128;
    assert.equal((await post("/decode", { ...fixture, envelope: {
      ...fixture.envelope, [field]: bytes.toString("base64url"),
    } })).status, 400);
  }
  for (const [field, value] of Object.entries({
    tenantId: "other", instanceId: "instance-B", operation: "demo.write",
    jobId: "new-job", generation: 4, recipientId: "runner-B",
  })) {
    assert.equal((await post("/decode", { ...fixture, context: { ...context, [field]: value } })).status, 400);
  }
  const other = await crypto.subtle.generateKey("ML-KEM-1024", true, ["encapsulateBits", "decapsulateBits"]);
  assert.equal((await post("/decode", fixture, { pkcs8: b64(await crypto.subtle.exportKey("pkcs8", other.privateKey)) })).status, 400);
  assert.equal((await post("/decode", { ...fixture, envelope: {
    ...fixture.envelope, nonce: fixture.envelope.nonce + "=",
  } })).status, 400);
});

test("service tokens and provider credential are separate; ack requires authority acceptance", async () => {
  const ok = await post("/run", fixture, { backend: "https" });
  assert.deepEqual(ok, { status: 200, body: ["ack"] });
  assert.deepEqual((await post("/run", fixture, { backend: "https", enqueue: "job-fake" })).body, ["retry"]);
  assert.deepEqual((await post("/run", fixture, { backend: "https", enqueue: "job-cancelled" })).body, ["ack"]);
  const stale = (await post("/run", fixture, { backend: "stale" })).body;
  assert.equal(stale.at(-1), "retry");
  assert.equal(stale[1][1].generation, context.generation);
  assert.equal(stale[1][2], "run-v1:job-01");
  assert(!JSON.stringify(stale).includes(secret));
});

test("expired, unknown-key and redirected jobs are retried, never completed", async () => {
  const cases = [
    { ...fixture, context: { ...context, expiresAt: 1 } },
    { ...fixture, context: { ...context, keyId: "retired" } },
    { ...fixture, input: { note: "redirect-me" } },
  ];
  for (const claim of cases) assert.deepEqual((await post("/run", claim)).body, [
    ["claim", context.jobId], "retry",
  ]);
});

test("security-sensitive JSON rejects raw and escaped duplicate names", async () => {
  for (const sample of ['{"a":1,"a":2}', '{"a":1,"\\u0061":2}', '{"x":[{"job":1,"job":2}]}']) {
    const resp = await worker.dispatchFetch("http://fixture/strict", { method: "POST", body: sample });
    assert.equal(resp.status, 400);
    await resp.arrayBuffer();
  }
  const resp = await worker.dispatchFetch("http://fixture/strict", {
    method: "POST", body: '{"a":1,"x":[{"a":2},{"a":3,"b":"a\\""}]}',
  });
  assert.equal(resp.status, 200);
  await resp.arrayBuffer();
});


test("an actual local Cloudflare Queue delivers only job ID to the leased runner", async () => {
  const mock = await worker.getWorker("network-fixture");
  const count = async () => {
    const resp = await mock.fetch("http://mock/observed");
    return (await resp.json()).completeCount;
  };
  const initial = await count();
  const producer = await worker.getQueueProducer("JOBS", "leased");
  await producer.send(context.jobId);
  const until = Date.now() + 5000;
  while ((await count()) === initial && Date.now() < until) await sleep(20);
  assert.equal(await count(), initial + 1);
});
