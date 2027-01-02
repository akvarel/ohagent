import { publicAgentId } from "./registry";
import { parseQualifiedName } from "@standardagents/spec";
import type { AgentDefinition, Message } from "@standardagents/spec";
import { z } from "zod";
import { HttpError } from "../contracts";
import type { ThreadRecord } from "./.engine/store.js";

export const threadTags = z.array(z.string());
export const clientCreateThread = z.object({
  agent_id: z.string(),
  tags: threadTags.optional(),
  env: z.record(z.string(), z.string()).optional(),
});
export const clientUpdateThread = z.object({ tags: threadTags });
type AgentSide = AgentDefinition["sideA"];
const backing = (side: AgentSide) => "handler" in side && side.handler ? "handler" as const :
  "prompt" in side && side.prompt ? "prompt" as const : "human" as const;

export function describeAgent(id: string, agent: AgentDefinition) {
  return { id, name: agent.name, title: agent.title ?? agent.name, description: agent.description ?? null,
    icon: agent.icon ?? null, primary: agent.primary !== false, side_a_backing: backing(agent.sideA), side_b_backing: backing(agent.sideB) };
}

export function readAgent(id: string, agent: AgentDefinition) {
  const d = describeAgent(id, agent);
  return { id, title: d.title, ...(d.description !== null && { description: d.description }),
    ...(d.icon !== null && { icon: d.icon }), side_a_backing: d.side_a_backing, side_b_backing: d.side_b_backing };
}

export function threadSummary(record: ThreadRecord, tags: string[]) {
  return { id: record.id, agent_id: publicAgentId(record.agent_id), user_id: record.user_id,
    tags, created_at: Math.floor(record.created_at / 1e6) };
}

export function threadListEntry(record: ThreadRecord, tags: string[], listedAt: number, last: Message | undefined,
  agent: AgentDefinition | undefined) {
  const lastAt = last?.created_at ?? 0;
  const desc = agent ? readAgent(publicAgentId(record.agent_id), agent) : null;
  const name = agent?.name ?? parseQualifiedName(record.agent_id)[1];
  return { ...threadSummary(record, tags), parent: record.parent_id, terminated: record.terminated,
    last_activity_at: Math.floor(Math.max(record.created_at, record.status.since, record.terminated ?? 0, listedAt, lastAt) / 1e6),
    last_message_preview: last?.content?.slice(0, 180) ?? null,
    last_message_at: last ? Math.floor(lastAt / 1e6) : null,
    status: record.status.state, status_reason: record.status.state === "failed" ? record.status.reason : null,
    agent: { name, title: desc?.title ?? name,
      ...(desc?.description && { description: desc.description }), ...(desc?.icon && { icon: desc.icon }),
      ...(desc && { side_a_backing: desc.side_a_backing, side_b_backing: desc.side_b_backing }) },
  };
}

export function threadPagination(query: URLSearchParams) {
  const int = (name: string, fallback: number) => {
    const raw = query.get(name);
    if (raw === null) return fallback;
    const value = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value)) throw new HttpError(400, "invalid_query");
    return value;
  };
  return { limit: int("limit", 50), offset: int("offset", 0), agent: query.get("agent_id") };
}
