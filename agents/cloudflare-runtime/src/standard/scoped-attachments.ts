import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import type { AttachmentRef, FileRecord } from "@standardagents/spec";
import type { SqliteThreadFiles } from "./files";
import { subPromptAttachments } from "./prompt-attachments";

export type ScopedFileBinding = { path: string; fingerprint: string };
const limit = { count: 8, bytes: 4 * 1024 * 1024 };

export function snapshotScopedFiles(files: SqliteThreadFiles, input: unknown): ScopedFileBinding[] {
  const values = input === undefined ? [] : Array.isArray(input) ? input : [input];
  if (values.length > limit.count) throw Error("Too many deferred child files");
  const records = subPromptAttachments(values, files, "Deferred child attachment");
  if (records.some((file, i) => file.storage !== "local" || file.path !== values[i]) ||
      records.reduce((sum, file) => sum + file.size, 0) > limit.bytes)
    throw Error("Invalid deferred child file scope or size");
  return records.map(file => {
    const bytes = files.readFile(file.path);
    if (!bytes || bytes.byteLength !== file.size) throw Error("Deferred child file unavailable");
    return { path: file.path, fingerprint: createHash("sha256")
      .update(JSON.stringify(file)).update("\0").update(Buffer.from(bytes)).digest("hex") };
  });
}

// Call before making the child, in the same synchronous transaction that
// copies these paths and commits the initial queue and one-use receipt.
export function matchScopedFiles(files: SqliteThreadFiles, bindings: ScopedFileBinding[]) {
  try {
    const current = snapshotScopedFiles(files, bindings.map(file => file.path));
    return current.every((file, i) => file.fingerprint === bindings[i]?.fingerprint);
  } catch {
    return false;
  }
}

export function importScopedFiles(source: SqliteThreadFiles, destination: SqliteThreadFiles,
  bindings: ScopedFileBinding[]): AttachmentRef[] {
  return bindings.map(({ path }) => attachment(destination.importFrom(source.root, path)));
}

function attachment(file: FileRecord): AttachmentRef {
  return { id: file.path, type: "file", path: file.path, name: file.name, size: file.size, mimeType: file.mimeType,
    ...(file.width !== undefined && { width: file.width }), ...(file.height !== undefined && { height: file.height }) };
}
