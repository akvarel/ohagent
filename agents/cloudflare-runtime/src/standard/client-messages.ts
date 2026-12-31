import { z } from "zod";
import type { AttachmentRef, Message } from "@standardagents/spec";
import { HttpError, parse, readJson } from "../contracts";
import type { Thread } from "./.engine/thread.js";
import { triggerSideFor } from "./.engine/thread.js";
import type { SqliteThreadStore } from "./store";
import { endpointError } from "./endpoints";

const mimeType = z.string().max(255).regex(/^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+(?:[ \t]*;[\x20-\x7e]*)?$/);
const upload = z.object({
  name: z.string().min(1).max(255).refine(name => name !== "." && name !== ".." && !/[/\\\u0000-\u001f\u007f]/.test(name)),
  mimeType, data: z.string(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  thumbnail: z.string().optional(),
});
const send = z.object({
  role: z.enum(["user", "assistant", "system"]),
  content: z.string().optional(),
  attachments: z.array(upload).max(32).optional(),
}).refine(value => Boolean(value.content?.trim() || value.attachments?.length));

function decode(value: string) {
  // A decoder alone may silently discard malformed input. Require canonical
  // standard base64, also accepting its equivalent unpadded form.
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4 === 1 ||
      value.includes("=") && value.length % 4 !== 0) throw new HttpError(400, "invalid_attachment_data");
  try {
    const bytes = atob(value);
    const canonical = btoa(bytes);
    if (canonical !== value && canonical.replace(/=+$/, "") !== value)
      throw new HttpError(400, "invalid_attachment_data");
    return Uint8Array.from(bytes, c => c.charCodeAt(0)).buffer;
  } catch {
    throw new HttpError(400, "invalid_attachment_data");
  }
}

export function clientMessage(record: Message): Message {
  return { ...record, attachments: record.attachments ?? null, silent: Boolean(record.silent) };
}

function integer(query: URLSearchParams, name: string, fallback: number) {
  const value = query.get(name);
  if (value === null) return fallback;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new HttpError(400, "invalid_query");
  return Number(value);
}

function listMessages(store: SqliteThreadStore, thread: string, url: URL) {
  const query = url.searchParams;
  const limit = integer(query, "limit", 100), offset = integer(query, "offset", 0), depth = integer(query, "depth", 0);
  const order = query.get("order") ?? "desc";
  if (order !== "asc" && order !== "desc") throw new HttpError(400, "invalid_query");
  const includeSilent = query.get("includeSilent") === "true";
  const sorted = store.loadMessages(thread).filter(m => (includeSilent || !m.silent) && (m.depth ?? 0) <= depth)
    .sort((a, b) => a.created_at - b.created_at);
  const start = order === "asc" ? offset : Math.max(0, sorted.length - offset - limit);
  const end = order === "asc" ? offset + limit : Math.max(0, sorted.length - offset);
  const messages = sorted.slice(start, end).map(clientMessage);
  return Response.json({ messages, total: sorted.length, hasMore: offset + messages.length < sorted.length });
}

function readFile(store: SqliteThreadStore, thread: string, path: readonly string[]) {
  const name = "/" + path.join("/");
  const files = store.files(thread);
  const entry = files.statFile(name);
  if (!entry || entry.isDirectory) throw new HttpError(404, "file_not_found");
  const body = files.readFile(name);
  if (!body) throw new HttpError(404, "file_not_found");
  const type = mimeType.safeParse(entry.mimeType).success ? entry.mimeType : "application/octet-stream";
  const headers = new Headers({ "content-type": type, "x-content-type-options": "nosniff", "cache-control": "private, no-store" });
  if (["text/html", "image/svg+xml", "application/xhtml+xml"].includes(type.split(";")[0]!.trim().toLowerCase())) {
    headers.set("content-disposition", "attachment");
    headers.set("content-security-policy", "sandbox; default-src 'none'");
  }
  return new Response(body, { headers });
}

export function hasClientMessageRoute(path: readonly string[]) {
  return path[0] === "messages" || path[0] === "fs";
}

/** Authorized, unfenced reads use the stored snapshot, never a replacement agent. */
export function readClientSnapshot(req: Request, path: readonly string[], id: string, store: SqliteThreadStore) {
  if (path[0] === "fs" && path.length > 1) return readFile(store, id, path.slice(1));
  if (path[0] === "messages" && path.length === 1) return listMessages(store, id, new URL(req.url));
  return endpointError(404, "route_not_found", "Thread client route not found");
}

/** Called only after trusted ingress resolves and authorizes the addressed thread. */
export async function clientMessageResponse(req: Request, path: readonly string[], thread: Thread,
  store: SqliteThreadStore, kick: () => void, pending?: (message: Message) => void) {
  const [route, targetMessageId] = path;
  const id = thread.threadId;
  if (route === "messages" && path.length === 2 && req.method === "DELETE") {
    if (!await thread.deleteMessage(targetMessageId!)) throw new HttpError(404, "message_not_found");
    return Response.json({ success: true });
  }
  if (route !== "messages" || path.length !== 1)
    return endpointError(404, "route_not_found", "Thread client route not found");
  if (req.method !== "POST") return endpointError(404, "route_not_found", "Thread client route not found");

  const input = parse(send, await readJson(req, 8 * 1024 * 1024, true));
  const uploads = (input.attachments ?? []).map(attachment => ({
    ...attachment, bytes: decode(attachment.data),
    ...(attachment.thumbnail !== undefined && { thumbnailBytes: decode(attachment.thumbnail) }),
  }));
  if (store.load(id)?.terminated) throw new HttpError(423, "thread_terminated");

  // Arm recovery before committing any new work. The queue record and all
  // of its files commit or roll back together, without awaiting execution.
  const wake = await store.storage.getAlarm();
  if (wake === null) await store.storage.setAlarm(Date.now() + 1);
  const messageId = crypto.randomUUID();
  const queuedMessage = store.storage.transactionSync(() => {
    const record = store.load(id);
    if (!record) throw new HttpError(404, "thread_not_found");
    if (record.terminated || store.deletionRoot(id)) throw new HttpError(423, "thread_terminated");
    const files = store.files(id);
    const attachments: AttachmentRef[] = uploads.map(attachment => {
      const fileId = crypto.randomUUID();
      const { name, mimeType, width, height, bytes, thumbnailBytes } = attachment;
      const path = "/attachments/" + fileId + "/" + name;
      const thumbnailPath = "/attachment-thumbnails/" + fileId;
      if (thumbnailBytes) files.writeFile(thumbnailPath, thumbnailBytes, "application/octet-stream");
      const file = files.writeFile(path, bytes, mimeType,
        { width, height, ...(thumbnailBytes && { metadata: { thumbnailPath } }) });
      return { id: fileId, type: "file", path, name, mimeType, size: file.size, ...(width && { width }), ...(height && { height }) };
    });
    const queued = store.loadQueue(id);
    const message = { kind: "message" as const, id: messageId, side: triggerSideFor(input.role), role: input.role,
      content: input.content ?? "", silent: false, metadata: {}, attachments, createdAt: Date.now() * 1000 };
    queued.push(message);
    store.saveQueue(id, queued);
    return message;
  });
  pending?.({ id: messageId, role: queuedMessage.role, content: queuedMessage.content, depth: 0,
    created_at: queuedMessage.createdAt, silent: false, metadata: {}, status: "pending",
    name: null, tool_calls: null, tool_call_id: null, tool_status: null, parent_id: null,
    attachments: queuedMessage.attachments.length ? queuedMessage.attachments : null,
    reasoning_content: null, reasoning_details: null, prompt: null });
  kick();
  return Response.json({ status: "queued", messageId }, { status: 202 });
}
