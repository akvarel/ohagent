import type { SkillFileInput, SkillMetadata, SkillsNamespace } from "@standardagents/spec";
import { parseDocument } from "yaml";

export type SkillScope = { tenant: string; userId: string };
export type SkillOperation =
  | { op: "list"; includeDisabled?: boolean }
  | { op: "get"; name: string }
  | { op: "read"; name: string; path: string }
  | { op: "install"; files: SkillFileInput[] }
  | { op: "enable"; name: string; enabled: boolean }
  | { op: "remove"; name: string };
export type SkillMutation = "install" | "enable" | "remove";
type Result = {
  list: SkillMetadata[];
  get: { metadata: SkillMetadata; skillMd: string } | null;
  read: string | null;
  install: SkillMetadata;
  enable: boolean;
  remove: boolean;
};
export function privateSkillShard(scope: SkillScope) {
  return JSON.stringify(["private-skills-v1", scope.tenant, scope.userId]);
}
export function skillMutation(op: SkillOperation): SkillMutation | undefined {
  return op.op === "install" || op.op === "enable" || op.op === "remove" ? op.op : undefined;
}
export function skillNamespace(dispatch: (op: SkillOperation) => Promise<unknown>): SkillsNamespace {
  const request = <T extends SkillOperation>(op: T) => dispatch(op) as Promise<Result[T["op"]]>;
  return {
    list: options => request({ op: "list", includeDisabled: options?.includeDisabled }),
    get: name => request({ op: "get", name }),
    readFile: (name, path) => request({ op: "read", name, path }),
    install: files => request({ op: "install", files }),
    setEnabled: (name, enabled) => request({ op: "enable", name, enabled }),
    remove: name => request({ op: "remove", name }),
  };
}

const MAX_FILES = 64;
const MAX_BYTES = 256 * 1024;
const MAX_SKILLS = 64;
function validName(name: unknown): name is string {
  return typeof name === "string" && name.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name);
}
function validPath(path: unknown): path is string {
  return typeof path === "string" && path.length <= 512 && path.length > 0 &&
    !/[\\:\x00-\x1f\x7f]/.test(path) && path.split("/").every(part => !!part && part !== "." && part !== "..");
}
function validateFiles(input: unknown): { metadata: SkillMetadata; files: SkillFileInput[] } {
  if (!Array.isArray(input) || !input.length || input.length > MAX_FILES) throw Error("Invalid skill file set");
  const paths = new Set<string>();
  const files: SkillFileInput[] = [];
  let size = 0;
  for (const file of input) {
    if (!file || !validPath(file.path) || typeof file.content !== "string" || paths.has(file.path))
      throw Error("Invalid or duplicate skill path");
    paths.add(file.path);
    size += new TextEncoder().encode(file.path).byteLength + new TextEncoder().encode(file.content).byteLength;
    if (size > MAX_BYTES) throw Error("Skill byte cap exceeded");
    files.push({ path: file.path, content: file.content });
  }
  for (const path of paths) {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++)
      if (paths.has(parts.slice(0, i).join("/"))) throw Error("Skill file/directory collision");
  }
  const main = files.find(file => file.path === "SKILL.md");
  const frontmatter = main?.content.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];
  if (!frontmatter || frontmatter.length > 16_384) throw Error("SKILL.md frontmatter required");
  let metadata: unknown;
  try {
    const doc = parseDocument(frontmatter, { schema: "core", uniqueKeys: true });
    if (doc.errors.length || doc.warnings.length) throw Error("Invalid YAML");
    metadata = doc.toJS({ mapAsMap: true, maxAliasCount: 0 });
  } catch { throw Error("Invalid SKILL.md YAML frontmatter"); }
  if (!(metadata instanceof Map)) throw Error("Invalid SKILL.md frontmatter");
  const name = metadata.get("name");
  const description = metadata.get("description");
  const version = metadata.get("version");
  if (!validName(name) || typeof description !== "string" || !description.trim() || description.length > 1024 ||
      version !== undefined && (typeof version !== "string" || version.length > 128))
    throw Error("Invalid skill name, description or version");
  return { metadata: { name, description: description.trim(), ...(version === undefined ? {} : { version }),
    enabled: true, files: [...paths].sort(), updatedAt: Math.floor(Date.now() / 1000) }, files };
}

// This store belongs exclusively to a named owner-library Durable Object.
// It never resolves a caller-selected principal or a thread's file paths.
export class SqliteSkillLibrary {
  constructor(private readonly storage: DurableObjectStorage) {
    this.storage.sql.exec("CREATE TABLE IF NOT EXISTS sa_private_skills(name TEXT PRIMARY KEY, metadata TEXT NOT NULL, files TEXT NOT NULL)");
  }
  async execute(operation: SkillOperation): Promise<unknown> {
    const sql = this.storage.sql;
    if (operation.op === "list") {
      if (operation.includeDisabled !== undefined && typeof operation.includeDisabled !== "boolean") throw Error("Invalid skill filter");
      return sql.exec<{ metadata: string }>("SELECT metadata FROM sa_private_skills ORDER BY name").toArray()
        .map(row => JSON.parse(row.metadata) as SkillMetadata).filter(row => operation.includeDisabled || row.enabled);
    }
    if (operation.op === "install") {
      const next = validateFiles(operation.files);
      const saved = this.storage.transactionSync(() => {
        const previous = sql.exec<{ metadata: string }>("SELECT metadata FROM sa_private_skills WHERE name=?", next.metadata.name).toArray()[0];
        if (previous) next.metadata.enabled = (JSON.parse(previous.metadata) as SkillMetadata).enabled;
        else if (sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM sa_private_skills").one().count >= MAX_SKILLS)
          throw Error("Private skill count cap exceeded");
        sql.exec("INSERT OR REPLACE INTO sa_private_skills VALUES(?,?,?)",
          next.metadata.name, JSON.stringify(next.metadata), JSON.stringify(next.files));
        return next.metadata;
      });
      await this.storage.sync();
      return saved;
    }
    if (!validName(operation.name)) throw Error("Invalid skill name");
    if (operation.op === "get" || operation.op === "read") {
      if (operation.op === "read" && !validPath(operation.path)) throw Error("Invalid skill path");
      const row = sql.exec<{ metadata: string; files: string }>("SELECT metadata, files FROM sa_private_skills WHERE name=?", operation.name).toArray()[0];
      if (!row) return null;
      const files = JSON.parse(row.files) as SkillFileInput[];
      if (operation.op === "read") return files.find(file => file.path === operation.path)?.content ?? null;
      return { metadata: JSON.parse(row.metadata) as SkillMetadata, skillMd: files.find(file => file.path === "SKILL.md")!.content };
    }
    if (operation.op !== "enable" && operation.op !== "remove") throw Error("Invalid skill operation");
    if (operation.op === "enable" && typeof operation.enabled !== "boolean") throw Error("Invalid skill enabled flag");
    const changed = this.storage.transactionSync(() => {
      const row = sql.exec<{ metadata: string }>("SELECT metadata FROM sa_private_skills WHERE name=?", operation.name).toArray()[0];
      if (!row) return false;
      if (operation.op === "remove") sql.exec("DELETE FROM sa_private_skills WHERE name=?", operation.name);
      else {
        const metadata = JSON.parse(row.metadata) as SkillMetadata;
        sql.exec("UPDATE sa_private_skills SET metadata=? WHERE name=?", JSON.stringify({ ...metadata, enabled: operation.enabled }), operation.name);
      }
      return true;
    });
    await this.storage.sync();
    return changed;
  }
}
