// Opaque continuation data is provider-specific. Track the actual successful
// dispatch, not the prompt's preferred model or provider-returned metadata.
export function nestedReasoningProvenancePatch(part, source, replace) {
  if (part !== "runtime") return source;
  source = `const responseOrigins = new WeakMap();
const nestedOrigins = new WeakMap();
function cloneNestedMessages(messages) {
    return messages.map(message => {
        const row = structuredClone(message);
        const origin = nestedOrigins.get(message);
        if (origin) nestedOrigins.set(row, { ...origin, snapshot: JSON.stringify(row) });
        return row;
    });
}
function nestedProviderMessages(messages, model, provider) {
    return messages.map(message => {
        if (message.role !== 'assistant') return message;
        const origin = nestedOrigins.get(message);
        if (origin?.model === model && origin?.provider === provider &&
            origin.snapshot === JSON.stringify(message)) return message;
        // An unknown or changed row may have been introduced by a history
        // hook. Preserve portable text, call identity, arguments and results,
        // but never send unverifiable provider-specific continuation data.
        const { reasoningDetails, ...portable } = message;
        if (portable.toolCalls) portable.toolCalls = portable.toolCalls.map(call => {
            const { extraContent, ...standard } = call;
            return standard;
        });
        return portable;
    });
}
` + source;
  source = replace(source, "async callModel(thread, prompt, request, draft)",
    "async callModel(thread, prompt, request, draft, nested = false)");
  source = replace(source, "                        ...request,\n                        model: model.model,",
    "                        ...request,\n                        ...(nested ? { messages: nestedProviderMessages(request.messages, model, provider) } : {}),\n                        model: model.model,");
  source = replace(source, "                    return response;",
    "                    responseOrigins.set(response, { model, provider });\n                    return response;");
  source = replace(source, "                }, draft);\n            }\n            catch (error) {\n                if (!lineageLive())",
    "                }, draft, true);\n            }\n            catch (error) {\n                if (!lineageLive())");
  source = replace(source, "            messages.push(assistant);",
    "            const origin = responseOrigins.get(response);\n            if (origin) nestedOrigins.set(assistant, origin);\n            messages.push(assistant);");
  source = replace(source, "...(nestedMessages ? structuredClone(nestedMessages) : []),",
    "...(nestedMessages ? cloneNestedMessages(nestedMessages) : []),");
  return source;
}
