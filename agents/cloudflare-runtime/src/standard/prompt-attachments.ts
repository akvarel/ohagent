import { Buffer } from "node:buffer";
import type { ContentPart, FileRecord, ProviderUserMessage } from "@standardagents/spec";

type Attachment = Pick<FileRecord, "path" | "name" | "mimeType">;
type Files = { statFile(path: string): FileRecord | null; readFile(path: string): ArrayBuffer | null };

// Project ordinary thread messages and the fresh initial sub-prompt message
// consistently. There is no model capability flag for non-image file bytes.
export function projectAttachments(
  text: string, attachments: Attachment[], files: Files, includeImageBytes: boolean,
): ProviderUserMessage["content"] {
  if (!attachments.length) return text;
  const parts: ContentPart[] = text ? [{ type: "text", text }] : [];
  for (const attachment of attachments) {
    const isImage = attachment.mimeType?.startsWith("image/");
    if (isImage && includeImageBytes) {
      const data = files.readFile(attachment.path);
      if (data) {
        parts.push({ type: "image", data: Buffer.from(data).toString("base64"), mediaType: attachment.mimeType });
        continue;
      }
    }
    parts.push({ type: "text", text: `[${isImage ? "image" : "file"}: ${attachment.name}]` });
  }
  const [first] = parts;
  return parts.length === 1 && first?.type === "text" ? first.text : parts;
}

export function subPromptAttachments(value: unknown, files: Files, label = "Sub-prompt attachment"): FileRecord[] {
  return (value === undefined ? [] : Array.isArray(value) ? value : [value]).map(path => {
    // All paths are names in the invoking thread's virtual file store.
    // URLs, path traversal and cross-thread attachment objects aren't locators.
    if (typeof path !== "string" || !path.trim() || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(path) ||
        /[\0\\]/.test(path) || path.split("/").includes(".."))
      throw Error(label + " has an invalid path");
    const file = files.statFile(path);
    if (!file || file.isDirectory) throw Error(label + " is not a thread file");
    return file;
  });
}
