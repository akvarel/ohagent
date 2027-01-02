import { posix } from "node:path";
import type { FileRecord, FileChunk, GrepResult, WriteFileOptions } from "@standardagents/spec";
import type { SqliteThreadStore } from "./store";

const MiB = 1024 * 1024;
const CHUNK = 256 * 1024;
const MAX_FILE = 16 * MiB;
const MAX_PATH = 1024;
function normalize(path: string) {
  if (path.length > MAX_PATH || /[\0\\]/.test(path) || path.split("/").includes(".."))
    throw Error("Invalid thread file path");
  return posix.normalize("/" + path).replace(/\/+$/, "") || "/";
}
function mime(p: string) {
  const types: Record<string, string> = { ".txt": "text/plain", ".md": "text/markdown", ".json": "application/json",
    ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
    ".pdf": "application/pdf", ".csv": "text/csv", ".html": "text/html" };
  return types[posix.extname(p).toLowerCase()] ?? "application/octet-stream";
}

export class SqliteThreadFiles {
  constructor(private store: SqliteThreadStore, readonly root: string) {}
  private get sql() { return this.store.sql; }
  private writable() {
    if (this.store.deletionRoot(this.root)) throw Error("Thread files are closed to writes");
  }
  private set(record: FileRecord) {
    this.sql.exec("INSERT OR REPLACE INTO sa_files VALUES(?,?,?)", this.root, record.path, JSON.stringify(record));
    return record;
  }
  private all() {
    return this.sql.exec<{ record: string }>("SELECT record FROM sa_files WHERE id=? ORDER BY path", this.root)
      .toArray().map(row => JSON.parse(row.record) as FileRecord);
  }
  statFile(p: string): FileRecord | null {
    const key = normalize(p);
    if (key === "/") return this.make("/", true, 0, {});
    const row = this.sql.exec<{ record: string }>("SELECT record FROM sa_files WHERE id=? AND path=?", this.root, key).toArray()[0];
    return row ? JSON.parse(row.record) as FileRecord : null;
  }
  private make(p: string, dir: boolean, size: number, opts: WriteFileOptions, type?: string): FileRecord {
    const now = Date.now() * 1000;
    return { path: p, name: p === "/" ? "/" : posix.basename(p),
      mimeType: dir ? "inode/directory" : type ?? mime(p), storage: "local", size, isDirectory: dir,
      metadata: opts.metadata ?? {}, createdAt: p === "/" ? 0 : this.statFile(p)?.createdAt ?? now,
      updatedAt: p === "/" ? 0 : now, ...(opts.width && { width: opts.width }), ...(opts.height && { height: opts.height }) };
  }
  mkdirFile(p: string): FileRecord {
    this.writable();
    p = normalize(p);
    const original = this.statFile(p);
    if (original?.isDirectory) return original;
    if (original) throw Error("Thread file already exists");
    this.mkdirFile(posix.dirname(p));
    return this.set(this.make(p, true, 0, {}));
  }
  writeFile(p: string, value: string | ArrayBuffer, type?: string, opts: WriteFileOptions = {}) {
    this.writable();
    p = normalize(p);
    const bytes = typeof value === "string" ? new TextEncoder().encode(value) : new Uint8Array(value);
    if (bytes.length > MAX_FILE) throw Error("Thread file exceeds limit");
    return this.store.storage.transactionSync(() => {
      if (this.statFile(p)?.isDirectory) throw Error("Cannot replace the directory");
      this.mkdirFile(posix.dirname(p));
      this.sql.exec("DELETE FROM sa_file_parts WHERE id=? AND path=?", this.root, p);
      for (let k = 0; k < bytes.length; k += CHUNK) {
        this.sql.exec("INSERT INTO sa_file_parts VALUES(?,?,?,?)", this.root, p, k / CHUNK, bytes.slice(k, k + CHUNK).buffer);
      }
      return this.set(this.make(p, false, bytes.length, opts, type));
    });
  }
  // Check the entire layout before exposing bytes, including to a streaming
  // reader. Keep the preflight bounded and avoid loading all blobs into JS.
  private checkParts(record: FileRecord) {
    if (!Number.isSafeInteger(record.size) || record.size < 0 || record.size > MAX_FILE)
      throw Error("Invalid thread file size");
    const count = Math.ceil(record.size / CHUNK);
    let next = 0;
    for (const row of this.sql.exec<{ part: number; size: number; kind: string }>(
      "SELECT part,length(data) AS size,typeof(data) AS kind FROM sa_file_parts WHERE id=? AND path=? ORDER BY part LIMIT ?",
      this.root, record.path, count + 1,
    )) {
      if (next >= count || row.part !== next || row.kind !== "blob" ||
          row.size !== Math.min(CHUNK, record.size - next * CHUNK))
        throw Error("Invalid thread file part");
      next++;
    }
    if (next !== count) throw Error("Incomplete thread file");
    return count;
  }
  readFile(p: string): ArrayBuffer | null {
    const record = this.statFile(p);
    if (!record || record.isDirectory) return null;
    this.checkParts(record);
    const out = new Uint8Array(record.size);
    for (const row of this.sql.exec<{ part: number; data: ArrayBuffer }>(
      "SELECT part,data FROM sa_file_parts WHERE id=? AND path=? ORDER BY part", this.root, record.path,
    )) out.set(new Uint8Array(row.data), row.part * CHUNK);
    return out.buffer;
  }
  async *readFileStream(p: string, opts: { signal?: AbortSignal } = {}): AsyncGenerator<FileChunk> {
    const record = this.statFile(p);
    if (!record || record.isDirectory) throw Error("Thread file not found");
    if (opts.signal?.aborted) return;
    const totalChunks = Math.max(1, this.checkParts(record));
    for (let index = 0; index < totalChunks; index++) {
      if (opts.signal?.aborted) return;
      const row = this.sql.exec<{ data: ArrayBuffer }>("SELECT data FROM sa_file_parts WHERE id=? AND path=? AND part=?",
        this.root, record.path, index).toArray()[0];
      // The consumer may have yielded control since the layout check.
      if (record.size && (!(row?.data instanceof ArrayBuffer) ||
          row.data.byteLength !== Math.min(CHUNK, record.size - index * CHUNK)))
        throw Error("Thread file changed during streaming");
      yield { data: new Uint8Array(row?.data ?? new ArrayBuffer(0)), index, totalChunks, isLast: index + 1 === totalChunks };
    }
  }
  importFrom(sourceRoot: string, sourcePath: string) {
    const source = new SqliteThreadFiles(this.store, sourceRoot);
    const file = source.statFile(sourcePath);
    const body = source.readFile(sourcePath);
    if (!file || !body) throw Error("Thread file not found");
    // Neither a destination file at the same path nor a previous delivery
    // should change when a thread forwards another version of an attachment.
    const root = `/attachments/${crypto.randomUUID()}/`;
    const path = root + (root.length + file.name.length <= MAX_PATH ? file.name : "attachment");
    const copy = this.writeFile(path, body, file.mimeType, { metadata: file.metadata, width: file.width, height: file.height });
    return { ...copy, name: file.name };
  }
  readdirFile(p: string) {
    p = normalize(p);
    return { entries: this.all().filter(x => posix.dirname(x.path) === p) };
  }
  unlinkFile(p: string) {
    this.writable();
    const found = this.statFile(p);
    if (found?.isDirectory) throw Error("Not a file");
    this.store.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM sa_files WHERE id=? AND path=?", this.root, normalize(p));
      this.sql.exec("DELETE FROM sa_file_parts WHERE id=? AND path=?", this.root, normalize(p));
    });
  }
  rmdirFile(p: string) {
    this.writable();
    const record = this.statFile(p);
    if (!record?.isDirectory || record.path === "/" || this.readdirFile(p).entries.length)
      throw Error("Cannot remove thread directory");
    this.sql.exec("DELETE FROM sa_files WHERE id=? AND path=?", this.root, record.path);
  }
  moveFile(source: string, target: string): FileRecord {
    this.writable();
    source = normalize(source); target = normalize(target);
    if (source === "/" || !this.statFile(source) || this.statFile(target) || target.startsWith(source + "/"))
      throw Error("Invalid thread file move");
    return this.store.storage.transactionSync(() => {
      this.mkdirFile(posix.dirname(target));
      for (const file of this.all().filter(x => x.path === source || x.path.startsWith(source + "/"))) {
        const path = target + file.path.slice(source.length);
        this.sql.exec("UPDATE sa_file_parts SET path=? WHERE id=? AND path=?", path, this.root, file.path);
        this.sql.exec("DELETE FROM sa_files WHERE id=? AND path=?", this.root, file.path);
        this.set({ ...file, path, name: posix.basename(path), updatedAt: Date.now() * 1000 });
      }
      return this.statFile(target)!;
    });
  }
  renameFile(path: string, newName: string) {
    if (!newName || newName === "." || newName === ".." || /[/\\]/.test(newName)) throw Error("Invalid name");
    return this.moveFile(path, posix.join(posix.dirname(normalize(path)), newName));
  }
  getFileStats() {
    let fileCount = 0, directoryCount = 0, totalSize = 0;
    for (const row of this.all()) {
      if (row.isDirectory) directoryCount++; else { fileCount++; totalSize += row.size; }
    }
    return { fileCount, directoryCount, totalSize };
  }
  grepFiles(pattern: string): GrepResult[] {
    const matcher = new RegExp(pattern);
    return this.all().filter(x => !x.isDirectory && x.size <= 2 * MiB).flatMap(x => {
      const bytes = this.readFile(x.path);
      if (!bytes) return [];
      let content: string;
      try { content = new TextDecoder("utf8", { fatal: true, ignoreBOM: false }).decode(bytes); } catch { return []; }
      if (content.includes("\0")) return [];
      const matches = content.split("\n").flatMap((line, i) => matcher.test(line) ? [{ line: i + 1, content: line }] : []);
      return matches.length ? [{ path: x.path, matches }] : [];
    });
  }
  findFiles(pattern: string) {
    const regex = new RegExp("^" + pattern.split("").map(c =>
      c === "*" ? ".*" : c === "?" ? "." : "\\.^$+{}()[]|".includes(c) ? "\\" + c : c,
    ).join("") + "$");
    return { paths: this.all().filter(x => regex.test(x.path) || regex.test(x.name)).map(x => x.path) };
  }
  getFileThumbnail(_p: string) { return null; }
}
