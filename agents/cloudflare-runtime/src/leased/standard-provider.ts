import { z } from "zod";
import { readJson } from "../contracts";
import { containsLiteral, headerCredential } from "./credential";

const systemMessage = z.strictObject({ role: z.literal("system"), content: z.string().min(1) });
const userMessage = z.strictObject({ role: z.literal("user"), content: z.string().min(1) });
const name = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const callId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const jsonObject = z.record(z.string(), z.json());
export const standardLocalCall = z.strictObject({ id: callId, name, arguments: jsonObject });
const assistantCall = z.strictObject({ role: z.literal("assistant"), content: z.union([z.null(), z.literal("")]),
  toolCalls: z.tuple([standardLocalCall]) });
const toolMessage = z.strictObject({ role: z.literal("tool"), toolCallId: callId, toolName: name,
  content: z.string().min(1) });
const localTool = z.strictObject({ type: z.literal("function"), function: z.strictObject({
  name, description: z.string(), parameters: jsonObject,
}), executionMode: z.literal("local").optional() });

/** The basic profile remains one system + one text user message. */
export const standardChatRequest = z.strictObject({ messages: z.tuple([systemMessage, userMessage]) });
/** Explicitly configured trusted local function, one paired call/result. */
export const standardToolRequest = z.strictObject({
  messages: z.union([z.tuple([systemMessage, userMessage]),
    z.tuple([systemMessage, userMessage, assistantCall, toolMessage])]),
  tools: z.tuple([localTool]),
});
const tokens = z.number().int().nonnegative().safe();
const usageSchema = z.strictObject({ promptTokens: tokens, completionTokens: tokens, totalTokens: tokens });
export const standardChatResponse = z.strictObject({ content: z.string().min(1), usage: usageSchema });
export const standardToolResponse = z.strictObject({ toolCalls: z.tuple([standardLocalCall]), usage: usageSchema });
const wireCall = z.object({ id: callId, type: z.literal("function"),
  function: z.object({ name, arguments: z.string().min(1) }) });

export function createOpenRouterStandardProvider(model: string, localToolName?: string) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_./:-]{0,127}$/.test(model)) throw Error("invalid_model");
  if (localToolName !== undefined) name.parse(localToolName);
  return async (credential: Uint8Array<ArrayBuffer>, request: string, signal: AbortSignal) => {
    const value = headerCredential(credential);
    if (!value) throw Error("provider_rejected");
    const decodedRequest = JSON.parse(request);
    if (containsLiteral(decodedRequest, value)) throw Error("provider_rejected");
    const withTool = Object.hasOwn(decodedRequest, "tools");
    const toolRequest = withTool ? standardToolRequest.parse(decodedRequest) : undefined;
    if (toolRequest && toolRequest.tools[0].function.name !== localToolName) throw Error("provider_rejected");
    const first = toolRequest?.messages.length === 2;
    let messages: unknown[];
    if (toolRequest) {
      messages = toolRequest.messages.slice(0, 2);
      if (toolRequest.messages.length === 4) {
        const [,, callMessage, result] = toolRequest.messages;
        const call = callMessage.toolCalls[0];
        if (call.name !== localToolName || result.toolName !== call.name || result.toolCallId !== call.id)
          throw Error("provider_rejected");
        const toolResult = await readJson(new Response(result.content), 16_000, true);
        if (containsLiteral(toolResult, value)) throw Error("provider_rejected");
        messages.push({ role:"assistant", content:null, tool_calls:[{ id:call.id, type:"function",
          function:{ name:call.name, arguments:JSON.stringify(call.arguments) } }] },
          { role:"tool", tool_call_id:result.toolCallId, content:result.content });
      }
    } else messages = standardChatRequest.parse(decodedRequest).messages;
    const body = JSON.stringify({ model, messages, max_completion_tokens: 800,
      ...(!first ? { response_format: { type: "json_object" } } : {}),
      ...(toolRequest ? { tools: toolRequest.tools.map(t => ({type:t.type,function:t.function})),
        tool_choice: first ? {type:"function",function:{name:localToolName}} : "none", parallel_tool_calls:false } : {}) });
    if (body.includes(value) || new TextEncoder().encode(body).length > 24_000) throw Error("provider_rejected");
    const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST", redirect: "manual", signal,
      headers: { Authorization: "Bearer " + value, "Content-Type": "application/json" }, body,
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw Error("provider_rejected");
    }
    const raw = await readJson(response, 32_000, true) as {
      choices?: { finish_reason?: unknown; message?: { content?: unknown; tool_calls?: unknown } }[];
      usage?: { prompt_tokens?: unknown; completion_tokens?: unknown; total_tokens?: unknown };
    };
    const choice = raw?.choices?.[0];
    if (raw?.choices?.length !== 1 || !choice?.message || containsLiteral(raw, value)) throw Error("provider_rejected");
    const usage = usageSchema.parse({ promptTokens:raw.usage?.prompt_tokens,
      completionTokens:raw.usage?.completion_tokens, totalTokens:raw.usage?.total_tokens });
    if (first) {
      if (choice.finish_reason !== "tool_calls" || (choice.message.content != null && choice.message.content !== ""))
        throw Error("provider_rejected");
      const [call] = z.tuple([wireCall]).parse(choice.message.tool_calls);
      if (call.function.name !== localToolName) throw Error("provider_rejected");
      const args = jsonObject.parse(await readJson(new Response(call.function.arguments), 4_096, true));
      if (containsLiteral(args, value)) throw Error("provider_rejected");
      return JSON.stringify(standardToolResponse.parse({toolCalls:[{id:call.id,name:call.function.name,arguments:args}],usage}));
    }
    if (choice.finish_reason !== "stop" || typeof choice.message.content !== "string" ||
        choice.message.tool_calls != null || new TextEncoder().encode(choice.message.content).length > 16_000)
      throw Error("provider_rejected");
    const decoded = await readJson(new Response(choice.message.content), 16_000, true);
    if (decoded === null || typeof decoded !== "object" || Array.isArray(decoded) || containsLiteral(decoded, value))
      throw Error("provider_rejected");
    return JSON.stringify(standardChatResponse.parse({ content: choice.message.content, usage }));
  };
}
