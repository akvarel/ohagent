import assert from "node:assert/strict";
import { readdir, stat } from "node:fs/promises";
import { test } from "node:test";

// Project regression budget, not the platform ceiling. Measure the actual
// code and static assets consumed by the workerd integration tests.
for (const [dir, entry, wasmCount] of [
  ["../.bundle/standard", "fixture-worker.js", 1],
  ["../.bundle/leased-standard", "fixture-leased-worker.js", 1],
  ["./.bundle/external-standard", "external-standard-worker.js", 2],
]) {
  test(entry + " fits the 8 MiB uncompressed Standard fixture budget", async t => {
    const root = new URL(dir + "/", import.meta.url);
    const files = (await readdir(root)).filter(name => name !== "README.md" && name !== entry + ".map");
    assert(files.includes(entry));
    assert.equal(files.length, 1 + wasmCount, "review new assets before changing the budget");
    assert.equal(files.filter(name => name.endsWith(".wasm")).length, wasmCount);
    let bytes = 0;
    for (const name of files) {
      const file = await stat(new URL(name, root));
      assert(file.isFile() && file.size > 0, name);
      bytes += file.size;
    }
    t.diagnostic(entry + ": " + bytes + " bytes including Wasm");
    assert(bytes <= 8 * 1024 * 1024, entry + ": " + bytes + " bytes exceeds budget");
  });
}
