import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { discoverLocal, renderLocalImports } from "../scripts/discover-standard-local.mjs";

async function put(root, path) {
  const full = join(root, path);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, 'throw Error("Discovery should not execute modules");');
  return full;
}

async function project(t) {
  const root = await mkdtemp(join(tmpdir(), "ohagent-local-scan-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  return root;
}

test("scans the conventional source categories and nested API without executing files", async t => {
  const root = await project(t);
  const categories = ["agents", "prompts", "tools", "models", "hooks", "handlers", "effects"];
  for (const kind of categories) await put(root, "agents/" + kind + "/sample.ts");
  for (const name of ["sample.d.ts", ".hidden.ts", "README.md", "shared/unused.ts"])
    await put(root, "agents/tools/" + name);
  await put(root, "agents/packed/demo/tools/internal.ts");
  await put(root, "agents/api/items/[item].POST.ts");
  await put(root, "agents/api/items/index.js");
  await put(root, "agents/api/items/[*].ts");
  const result = await discoverLocal(root);
  for (const kind of categories)
    assert.deepEqual(result[kind].map(e => e.id), ["sample"]);
  assert.deepEqual(result.threadEndpoints.map(e => e.id), ["items/[*]", "items/[item].POST", "items/index"]);
  const output = join(root, "out/generated.ts");
  const source = renderLocalImports(result, output, "1.2.3");
  assert.match(source, /revision: "1\.2\.3"/);
  for (const entry of Object.values(result).flat()) {
    const path = relative(dirname(output), entry.file).split("\\").join("/");
    assert(source.includes(JSON.stringify(path)));
  }
  assert(!source.includes("internal.ts"));
  assert.throws(() => renderLocalImports(result, output, "invalid"), /revision/);
});

test("rejects ambiguous definition files and symlinked scan roots", async t => {
  const root = await project(t);
  await put(root, "agents/agents/sample.js");
  const duplicate = await put(root, "agents/agents/sample.ts");
  await assert.rejects(discoverLocal(root), /Duplicate local agents definition 'sample'/);
  await rm(duplicate);
  await symlink(join(root, "agents/agents"), join(root, "agents/tools"), "dir");
  await assert.rejects(discoverLocal(root), /not a regular directory/);
});
