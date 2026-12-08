import { readJson } from "../contracts";

const URL = "https://openrouter.ai/api/v1/chat/completions";

/** Creates a provider with an operator-pinned model, not request-supplied configuration. */
export function createOpenRouterProvider(model: string) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_./:-]{0,127}$/.test(model)) throw new Error("invalid_model");
  return async (credential: Uint8Array<ArrayBuffer>, request: string, signal: AbortSignal): Promise<string> => {
    const value = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(credential);
    // For transport, an API credential must be a printable header value.
    if (!/^[\x21-\x7e]{1,2048}$/.test(value)) throw new Error("provider_rejected");
    const response = await fetch(URL, {
      method: "POST",
      redirect: "manual",
      signal,
      headers: { Authorization: "Bearer " + value, "Content-Type": "application/json" },
      body: JSON.stringify({ model, messages: [{ role: "user", content: request }], max_completion_tokens: 800 }),
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw new Error("provider_rejected");
    }
    const result = await readJson(response, 32_000) as {
      choices?: { finish_reason?: unknown; message?: { content?: unknown } }[];
    };
    const choice = result?.choices?.[0];
    const output = choice?.message?.content;
    if (choice?.finish_reason !== "stop" || typeof output !== "string" ||
        output.includes(value) || new TextEncoder().encode(output).length > 16_000) throw new Error("provider_rejected");
    return output;
  };
}
