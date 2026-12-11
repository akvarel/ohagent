import { lstat, mkdir, readdir, realpath, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const runtimeRegistry = fileURLToPath(new URL("../src/standard/registry", import.meta.url));
const categories = ["agents", "prompts", "tools", "models", "hooks", "handlers", "effects"];
const definitionName = /^[A-Za-z][A-Za-z0-9_-]{0,127}$/;
const sourceExtension = /\.(ts|js)$/;

async function entries(dir) {
  try {
    if (!(await lstat(dir)).isDirectory()) throw Error("Source path is not a regular directory: " + dir);
    return (await readdir(dir, { withFileTypes: true }))
      .filter(e => !e.name.startsWith("."))
      .sort((a, b) => a.name < b.name ? -1 : a.name === b.name ? 0 : 1);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

async function sources(dir, kind, nested = false) {
  const found = new Map();
  async function visit(path, prefix) {
    for (const e of await entries(path)) {
      const file = join(path, e.name);
      if (e.isSymbolicLink()) throw Error("Local source symlinks are not supported: " + file);
      if (e.isDirectory() && nested) await visit(file, prefix + e.name + "/");
      if (!e.isFile() || !sourceExtension.test(e.name) || e.name.endsWith(".d.ts")) continue;
      const name = e.name.replace(sourceExtension, "");
      if (!nested && !definitionName.test(name)) throw Error("Invalid local " + kind + " filename: " + file);
      const id = prefix + name;
      if (found.has(id)) throw Error("Duplicate local " + kind + " definition '" + id + "'");
      found.set(id, { id, file });
    }
  }
  await visit(dir, "");
  return [...found.values()];
}

export async function discoverLocal(projectRoot) {
  const root = join(await realpath(projectRoot), "agents");
  // Check the base before accessing its children; the project root itself
  // is deliberately selected by the operator.
  await entries(root);
  const local = Object.create(null);
  for (const kind of categories) local[kind] = await sources(join(root, kind), kind);
  local.threadEndpoints = await sources(join(root, "api"), "endpoint", true);
  return local;
}

function specifier(output, target) {
  const rel = relative(dirname(output), target);
  if (!rel || isAbsolute(rel)) throw Error("Generated file cannot reference " + target);
  const path = rel.split(sep).join("/");
  return path.startsWith("../") ? path : "./" + path;
}

export function renderLocalImports(local, output, revision) {
  if (typeof revision !== "string" || !/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(revision))
    throw Error("A local catalog revision in semver form is required");
  const imports = ["// Generated at build time; never load source paths from requests.",
    "import type { LocalModule } from " + JSON.stringify(specifier(output, runtimeRegistry)) + ";"];
  const fields = ["export const discoveredLocal: LocalModule = {", "  revision: " + JSON.stringify(revision) + ","];
  let i = 0;
  for (const [kind, definitions] of Object.entries(local)) {
    if (!definitions.length) continue;
    fields.push("  " + kind + ": {");
    for (const { id, file } of definitions) {
      const alias = "d" + i++;
      imports.push("import " + alias + " from " + JSON.stringify(specifier(output, file)) + ";");
      fields.push("    [" + JSON.stringify(id) + "]: async () => " + alias + ",");
    }
    fields.push("  },");
  }
  return imports.concat(fields, "};", "").join("\n");
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [, , root, generated, revision] = process.argv;
  if (!root || !generated || !revision)
    throw Error("Usage: node scripts/discover-standard-local.mjs PROJECT_ROOT GENERATED_TS REVISION");
  const output = resolve(generated);
  const local = await discoverLocal(root);
  const source = renderLocalImports(local, output, revision);
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, source);
}
