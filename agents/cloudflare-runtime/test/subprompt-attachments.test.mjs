import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

const bundle = fileURLToPath(new URL("../.bundle/standard/", import.meta.url));

test("workerd projects only selected thread-local attachments into sub-prompt tools", async t => {
  const wasm = (await readdir(bundle)).find(entry => entry.endsWith(".wasm"));
  assert(wasm);
  const root = await mkdtemp(join(tmpdir(), "ohagent-subprompt-"));
  function start() {
    return new Miniflare({ ...convertV4MiniflareOptions({
      name: "subprompt", modulesRoot: bundle, modules: [
        { type: "ESModule", path: join(bundle, "fixture-worker.js") },
        { type: "CompiledWasm", path: join(bundle, wasm) },
      ],
      compatibilityDate: "2026-11-30", compatibilityFlags: ["nodejs_compat"],
      durableObjects: { STANDARD_TREES: { className: "StandardTree", useSQLite: true } },
      bindings: { STANDARD_STORAGE_KEY: "ab".repeat(32) },
    }), resourcePersistencePath: root });
  }
  let mf;
  try {
    mf = start();
    async function request(path, data, method = "POST", tree = data?.tree ?? "subprompt-tree") {
      const response = await mf.dispatchFetch("http://runtime" + path, { method,
        headers: { authorization: "Bearer fixture-owner", "x-fixture-tree": tree },
        ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
      return { status: response.status, body: await response.json() };
    }
    const base = { tenant: "tenant-1", tree: "subprompt-tree" };
    async function create(tree = base.tree) {
      const result = await request("/threads/create", { ...base, tree, package: "ohagent-standard-fixture", agent: "subprompt_probe" });
      assert.equal(result.status, 201, JSON.stringify(result));
      return { ...base, tree, thread: result.body.thread };
    }
    const id = await create();
    const foreign = await create("subprompt-other-tree"); // same tenant, different thread
    const route = id => "/standard/threads/" + id.thread + "/test/subprompt";
    assert.equal((await request(route(id))).status, 200);
    assert.equal((await request(route(foreign) + "?foreign", undefined, "POST", foreign.tree)).status, 200);
    async function invoke(name, question, files, count, extra = {}) {
      const response = await request("/threads/message", { ...id, content: JSON.stringify({ name, question, files, ...extra }) });
      assert.equal(response.status, 202, JSON.stringify(response));
      const until = Date.now() + 4000;
      let body;
      do {
        const status = await request("/threads/status", id);
        assert.equal(status.status, 200);
        body = status.body;
        if (body.messages.filter(m => m.depth === 0 && m.role === "assistant" && m.content === "fixture done").length === count) {
          return body.messages.filter(m => m.role === "tool").at(-1)?.content;
        }
        await sleep(20);
      } while (Date.now() < until);
      assert.fail(JSON.stringify(body));
    }
    const observe = async () => (await request(route(id), undefined, "GET")).body;
    const answer = { type: "text", text: "one question" };
    const one = { type: "image", mediaType: "image/png", data: "AP8D" };
    const two = { type: "image", mediaType: "image/png", data: "AgD/" };
    const file = { type: "text", text: "[file: receipt.pdf]" };
    const last = async () => (await observe()).at(-1);

    assert.equal(await invoke("subprompt_vision", answer.text, "/one.png", 1), "fixture read");
    assert.deepEqual(await last(), [
      { role: "system", content: "vision fixture" }, { role: "user", content: [answer, one] },
    ]);
    assert.equal(await invoke("subprompt_vision", answer.text, ["/two.png", "/docs/receipt.pdf", "/one.png"], 2), "fixture read");
    assert.deepEqual((await last())[1].content, [answer, two, file, one]);
    assert.equal(await invoke("subprompt_text", answer.text, "/one.png", 3), "fixture read");
    assert.deepEqual(await last(), [
      { role: "system", content: "text fixture" },
      { role: "user", content: [answer, { type: "text", text: "[image: one.png]" }] },
    ]);

    // Durable files are still usable and scoped after the runtime restarts.
    await mf.dispose();
    mf = start();
    assert.match(await invoke("subprompt_relay", answer.text, undefined, 4), /fixture read/);
    assert.deepEqual((await last())[1].content, [answer, one]);
    assert.equal(await invoke("subprompt_vision", answer.text, undefined, 5), "fixture read");
    assert.deepEqual((await last())[1].content, answer.text);

    for (const [index, path] of ["/foreign.png", "/docs/", "/docs/../one.png", "https://example.invalid/a.png"].entries()) {
      // If any one path is invalid the valid image must not be sent either.
      assert.match(await invoke("subprompt_vision", "invalid fixture", ["/one.png", path], 6 + index),
        /Sub-prompt attachment (?:is not a thread file|has an invalid path)/i);
    }
    assert.equal((await observe()).length, 5, "invalid input must not invoke the nested model");
    assert.equal((await request(route(foreign), undefined, "GET", foreign.tree)).body, null);

    await t.test("the nested model uses schema output, not raw tool arguments", async () => {
      assert.equal(await invoke("subprompt_text", "  FIXTURE CONTEXT  ", undefined, 10), "fixture read");
      assert.deepEqual((await last())[1], { role: "user", content: "fixture context" });
      assert.equal(await invoke("subprompt_text", undefined, undefined, 11), "fixture read");
      assert.deepEqual((await last())[1], { role: "user", content: "schema supplied question" });
      assert.equal(await invoke("subprompt_stripped", "valid question", undefined, 12,
        { discarded: "undeclared fixture field" }), "fixture read");
      assert.deepEqual((await last())[1], { role: "user", content: "" });
      assert.match(await invoke("subprompt_text", "   ", undefined, 13), /Invalid arguments: question:/);
      assert.match(await invoke("subprompt_text", 42, undefined, 14), /Invalid arguments: question:/);
      assert.equal((await observe()).length, 8, "invalid input must not invoke the nested model");
    });
  } finally {
    await mf?.dispose();
    await rm(root, { recursive: true, force: true });
  }
});
