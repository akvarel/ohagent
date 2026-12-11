import { z } from "zod";
import type { Message, ThreadStatus, ThreadUser } from "@standardagents/spec";
import type { RuntimeEvent } from "./.engine/contract.js";
import { clientMessage } from "./client-messages";
import { HttpError, parse, readJson } from "../contracts";
import { endpointError } from "./endpoints";

const TTL_S = 45;
const ticketRequest = z.object({ pathname: z.string().max(2048) });

export async function ticketPath(req: Request, prefix: string) {
  const { pathname } = parse(ticketRequest, await readJson(req, 4096, true));
  if (!pathname.startsWith(prefix + "/") || /[?#\\\x00-\x20\x7f]|%2e|%2f|%5c/i.test(pathname) ||
      pathname.slice(1).split("/").some(part => !part || part === "." || part === "..") ||
      new URL(pathname, "https://runtime.invalid").pathname !== pathname) {
    throw new HttpError(400, "invalid_ticket_path");
  }
  return pathname;
}

async function digest(ticket: string) {
  const value = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ticket));
  return Array.from(new Uint8Array(value), byte => byte.toString(16).padStart(2, "0")).join("");
}

export class StreamTickets {
  constructor(private readonly sql: SqlStorage) {
    sql.exec("CREATE TABLE IF NOT EXISTS sa_stream_tickets (token TEXT PRIMARY KEY, path TEXT NOT NULL, expires INTEGER NOT NULL, caller TEXT NOT NULL)");
    sql.exec("CREATE INDEX IF NOT EXISTS sa_stream_tickets_expiry ON sa_stream_tickets(expires)");
  }

  async issue(pathname: string, caller: ThreadUser) {
    const ticket = crypto.randomUUID() + "." + crypto.randomUUID();
    const token = await digest(ticket);
    const now = Date.now();
    this.sql.exec("DELETE FROM sa_stream_tickets WHERE expires <= ?", now);
    this.sql.exec("INSERT INTO sa_stream_tickets VALUES(?,?,?,?)", token, pathname, now + TTL_S * 1000, JSON.stringify(caller));
    return { ticket, expires_in: TTL_S };
  }

  async redeem(ticket: string, pathname: string): Promise<ThreadUser | null> {
    if (!/^[\da-f-]{36}\.[\da-f-]{36}$/.test(ticket)) return null;
    const token = await digest(ticket);
    // One SQLite statement consumes this credential before upgrading. An
    // incorrect path does not consume the ticket on behalf of its holder.
    const row = this.sql.exec<{ caller: string }>(
      "DELETE FROM sa_stream_tickets WHERE token=? AND path=? AND expires>? RETURNING caller",
      token, pathname, Date.now(),
    ).toArray()[0];
    return row ? JSON.parse(row.caller) as ThreadUser : null;
  }
}

export function wantsUpgrade(req: Request) {
  return req.method === "GET" && req.headers.get("Upgrade")?.toLowerCase() === "websocket";
}

type Subscription = { depth: number; includeSilent: boolean; reasoning: boolean };
function subscription(url: URL): Subscription {
  const raw = url.searchParams.get("depth") ?? "0";
  const depth = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(depth)) throw new HttpError(400, "invalid_stream_depth");
  const reasoning = url.searchParams.get("reasoning") ?? "";
  return { depth, includeSilent: url.searchParams.get("includeSilent") === "true",
    reasoning: !["", "0", "false"].includes(reasoning) };
}

function statusFrame(status: ThreadStatus) { return { type: "thread_status", status }; }

export function upgradeStream(ctx: DurableObjectState, req: Request, threadId: string, status: ThreadStatus) {
  let prefs: Subscription;
  try { prefs = subscription(new URL(req.url)); }
  catch { return endpointError(400, "invalid_stream_depth", "Invalid stream depth"); }
  const { 0: client, 1: server } = new WebSocketPair();
  ctx.acceptWebSocket(server, [threadId]);
  server.serializeAttachment(prefs);
  server.send(JSON.stringify(statusFrame(status)));
  return new Response(null, { status: 101, webSocket: client });
}

function send(ctx: DurableObjectState, threadId: string, frame: unknown,
  receives: (prefs: Subscription) => boolean = () => true) {
  let raw: string;
  try { raw = JSON.stringify(frame); }
  catch { return; } // A package can emit non-JSON data; do not corrupt its execution.
  for (const socket of ctx.getWebSockets(threadId)) {
    const prefs = socket.deserializeAttachment() as Subscription;
    if (receives(prefs)) {
      try { socket.send(raw); }
      catch { try { socket.close(1011, "Stream delivery failed"); } catch { /* already closed */ } }
    }
  }
}

export function publishMessage(ctx: DurableObjectState, threadId: string, message: Message) {
  const data = clientMessage(message);
  const depth = data.depth ?? 0;
  send(ctx, threadId, { type: "message_data", message_id: data.id, depth, data },
    prefs => depth <= prefs.depth && (prefs.includeSilent || !data.silent));
}

export function publishRuntimeEvent(ctx: DurableObjectState, event: RuntimeEvent) {
  if (event.type === "status") send(ctx, event.threadId, statusFrame(event.status));
  else if (event.type === "message" || event.type === "message_updated") publishMessage(ctx, event.threadId, event.message);
  else if (event.type === "model_chunk") send(ctx, event.threadId, {
    type: event.kind === "content" ? "message_chunk" : "reasoning_chunk",
    message_id: event.messageId, depth: event.depth, chunk: event.chunk,
  }, prefs => event.depth <= prefs.depth && (event.kind === "content" || prefs.reasoning));
  else if (event.type === "event") send(ctx, event.threadId, {
    type: "event", eventType: event.event, timestamp: Date.now(), data: event.data ?? null,
  });
}
