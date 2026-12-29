import { z } from "zod";
import { readJson } from "../contracts";
import { containsLiteral, headerCredential } from "./credential";

/** Deliberately narrow transport profile: one system + one text user
 * message to a pinned model, with JSON object output. No tool/attachment,
 * fallback, per-request routing, or package-selected connection options. */
export const standardChatRequest = z.strictObject({
  messages: z.tuple([
    z.strictObject({ role: z.literal("system"), content: z.string().min(1) }),
    z.strictObject({ role: z.literal("user"), content: z.string().min(1) }),
  ]),
});
const tokens = z.number().int().nonnegative().safe();
export const standardChatResponse = z.strictObject({
  content: z.string().min(1),
  usage: z.strictObject({ promptTokens: tokens, completionTokens: tokens, totalTokens: tokens }),
});

export function createOpenRouterStandardProvider(model: string) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_./:-]{0,127}$/.test(model)) throw Error("invalid_model");
  return async (credential: Uint8Array<ArrayBuffer>, request: string, signal: AbortSignal) => {
    const value = headerCredential(credential);
    if (!value) throw Error("provider_rejected");
    const { messages } = standardChatRequest.parse(JSON.parse(request));
    if (messages.some(m => m.content.includes(value))) throw Error("provider_rejected");
    const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST", redirect: "manual", signal,
      headers: { Authorization: "Bearer " + value, "Content-Type": "application/json" },
      body: JSON.stringify({ model, messages, max_completion_tokens: 800, response_format: { type: "json_object" } }),
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw Error("provider_rejected");
    }
    const raw = await readJson(response, 32_000) as {
      choices?: { finish_reason?: unknown; message?: { content?: unknown; tool_calls?: unknown } }[];
      usage?: { prompt_tokens?: unknown; completion_tokens?: unknown; total_tokens?: unknown };
    };
    const choice = raw?.choices?.[0];
    if (raw.choices?.length !== 1 || choice?.finish_reason !== "stop" ||
        typeof choice?.message?.content !== "string" || choice.message.tool_calls != null ||
        choice.message.content.includes(value) || new TextEncoder().encode(choice.message.content).length > 16_000)
      throw Error("provider_rejected");
    const decoded = await readJson(new Response(choice.message.content), 16_000, true);
    if (decoded === null || typeof decoded !== "object" || Array.isArray(decoded) || containsLiteral(decoded, value))
      throw Error("provider_rejected");
    return JSON.stringify(standardChatResponse.parse({ content: choice.message.content,
      usage: { promptTokens: raw.usage?.prompt_tokens, completionTokens: raw.usage?.completion_tokens, totalTokens: raw.usage?.total_tokens } }));
  };
}
