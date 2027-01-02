import { mkdir, readFile, readdir, realpath, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const runtimeRegistry = fileURLToPath(new URL("../src/standard/registry.ts", import.meta.url));
const packageName = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;

async function directories(path) {
  try {
    return (await readdir(path, { withFileTypes: true }))
      .filter(e => !e.name.startsWith(".") && (e.isDirectory() || e.isSymbolicLink()))
      .sort((a, b) => a.name < b.name ? -1 : a.name === b.name ? 0 : 1);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}
async function packages(root) {
  const paths = [];
  for (const { name } of await directories(root)) {
    const path = join(root, name);
    if (name.startsWith("@")) {
      for (const entry of await directories(path)) paths.push(join(path, entry.name));
    } else paths.push(path);
  }
  return paths;
}
function rootExport(exports) {
  const root = exports?.["."] ?? exports;
  const entry = typeof root === "string" ? root : root?.import ?? root?.default;
  if (typeof entry === "string") return entry;
  return entry?.default;
}

export async function discoverPacked(projectRoot) {
  const found = new Map();
  for (const [source, subdir] of [["npm", "node_modules"], ["local", "agents/packed"]]) {
    const root = resolve(projectRoot, subdir);
    for (const path of await packages(root)) {
      let manifest;
      try { manifest = JSON.parse(await readFile(join(path, "package.json"), "utf8")); }
      catch (error) {
        if (error.code === "ENOENT") continue;
        throw error;
      }
      if (!Object.hasOwn(manifest, "standardagent")) continue;
      const { name, version, standardagent, keywords, exports } = manifest;
      if (typeof name !== "string" || !packageName.test(name) || typeof version !== "string" ||
          !Array.isArray(keywords) || !keywords.includes("standardagent") ||
          !Array.isArray(standardagent?.entryAgents) || standardagent.entryAgents.length === 0)
        throw Error("Invalid Standard Agent package.json at " + path);
      if (source === "npm" && relative(root, path).split(sep).join("/") !== name)
        throw Error("Standard Agent npm package identity mismatch: " + name);
      if (found.has(name)) throw Error("Duplicate Standard Agent package: " + name);
      const exported = rootExport(exports) ?? (!exports ? manifest.main : undefined);
      if (typeof exported !== "string" || !exported.startsWith("./"))
        throw Error("Missing supported ESM root export for " + name);
      const home = await realpath(path);
      const entry = await realpath(resolve(home, exported));
      const inside = relative(home, entry);
      if (!inside || isAbsolute(inside) || inside === ".." || inside.startsWith(".." + sep) || !(await stat(entry)).isFile())
        throw Error("Standard Agent entry must be inside its package: " + name);
      const { entryAgents, effects, threadEndpoints, parentHooks } = standardagent;
      found.set(name, { name, version, source, entry, entryAgents, effects, threadEndpoints, parentHooks });
    }
  }
  return [...found.values()].sort((a, b) => a.name < b.name ? -1 : a.name === b.name ? 0 : 1);
}
function specifier(output, target) {
  const rel = relative(dirname(output), target).split(sep).join("/").replace(/\.ts$/, "");
  return rel.startsWith("../") ? rel : "./" + rel;
}
export function renderPackedImports(entries, output) {
  const lines = ["// Generated at build time; never load source paths from requests.",
    `import { verifyPackedManifest } from ${JSON.stringify(specifier(output, runtimeRegistry))};`,
    'import type { PackedModule } from ' + JSON.stringify(specifier(output, runtimeRegistry)) + ';'];
  entries.forEach(({ entry }, i) => lines.push(`import * as p${i} from ${JSON.stringify(specifier(output, entry))};`));
  lines.push("export const discoveredPacks = new Map<string, PackedModule>([");
  entries.forEach(({ entry: _entry, ...manifest }, i) =>
    lines.push(`  [${JSON.stringify(manifest.name)}, verifyPackedManifest(p${i}, ${JSON.stringify(manifest)})],`));
  return lines.concat("]);", "").join("\n");
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [, , root, generated] = process.argv;
  if (!root || !generated) throw Error("Usage: node scripts/discover-standard-packs.mjs PROJECT_ROOT GENERATED_TS");
  const output = resolve(generated);
  const entries = await discoverPacked(resolve(root));
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, renderPackedImports(entries, output));
}
