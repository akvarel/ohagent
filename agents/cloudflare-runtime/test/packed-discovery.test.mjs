import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { discoverPacked, renderPackedImports } from "../scripts/discover-standard-packs.mjs";

const manifest = name => ({ name, version: "1.2.3", keywords: ["standardagent"],
  exports: { ".": { import: "./dist/index.mjs" } }, standardagent: { entryAgents: ["probe"] } });
async function put(file, content) {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, content);
}
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "ohagent-pack-scan-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  return root;
}
async function pack(root, folder, data) {
  await put(join(root, folder, "package.json"), JSON.stringify(data));
  await put(join(root, folder, "dist/index.mjs"), 'throw Error("Discovery should not execute modules");');
}
test("finds scoped npm and local packed manifests without executing their JavaScript", async t => {
  const root = await fixture(t);
  await pack(root, "node_modules/@sample/remote", manifest("@sample/remote"));
  await pack(root, "agents/packed/development", manifest("standardagent-local"));
  await pack(root, "node_modules/ordinary", { name: "ordinary", version: "1.0.0" });
  const result = await discoverPacked(root);
  assert.deepEqual(result.map(e => [e.name, e.source]), [["@sample/remote", "npm"], ["standardagent-local", "local"]]);
  const output = join(root, "generated.ts");
  const source = renderPackedImports(result, output);
  for (const { entry } of result) assert(source.includes(JSON.stringify("./" + relative(root, entry))));
  assert.match(source, /verifyPackedManifest\(p0,/);
});

test("rejects duplicate package IDs or an entry outside its package", async t => {
  const root = await fixture(t);
  const local = "agents/packed/dev";
  await pack(root, "node_modules/standardagent-demo", manifest("standardagent-demo"));
  await pack(root, local, manifest("standardagent-demo"));
  await assert.rejects(discoverPacked(root), /Duplicate Standard Agent package/);
  const different = manifest("standardagent-other");
  different.exports["."].import = "./../entry.mjs";
  await pack(root, local, different);
  await put(join(root, "agents/packed/entry.mjs"), "");
  await assert.rejects(discoverPacked(root), /entry must be inside its package/);
});
