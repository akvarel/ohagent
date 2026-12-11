/** Keep the prompt-side turn boundary stable and join calls to returned results. */
export function providerHistoryPatch(part, source, replace) {
  if (part !== "runtime") return source;
  source = 'import { pairToolResults } from "../provider-history.ts";\n' + source;
  source = replace(source, "        const omittedHistory = new Set();",
    "        const turnTools = { pastIds: null };\n        const omittedHistory = new Set();");
  source = replace(source, "await this.buildRequest(prompt, side, omittedHistory);",
    "await this.buildRequest(prompt, side, omittedHistory, turnTools);");
  source = replace(source, "async buildRequest(prompt, side, omittedHistory) {",
    "async buildRequest(prompt, side, omittedHistory, turnTools) {");
  source = replace(source, "let snapshot = structuredClone(this.eligibleHistory(prompt, omittedHistory));",
    `let snapshot = structuredClone(this.eligibleHistory(prompt, omittedHistory));
        if (turnTools.pastIds === null) {
            // New inputs during this side's turn belong in the next snapshot
            // without redefining still-active tool calls as past exchanges.
            const lastOpposite = snapshot.findLastIndex(message => message.role !== 'system' &&
                sideOfMessage(message) !== side);
            turnTools.pastIds = new Set(snapshot.slice(0, lastOpposite + 1).map(message => message.id));
        }`);
  source = replace(source, "this.toProviderMessages(prompt, side, snapshot, model)",
    "this.toProviderMessages(prompt, side, snapshot, model, turnTools.pastIds)");
  source = replace(source, `    async toProviderMessages(prompt, side, rows, model) {
        const includePastTools = prompt.includePastTools ?? false;
        // Past tools off keeps every call and result of the turn in progress, which
        // starts after the newest message from the other side. Cutting at the last
        // call instead makes the model redo work it already did (measured live:
        // five record calls, no answer), and an exchange is kept or dropped whole,
        // since a call without its results is a provider error.
        const turnStart = rows.reduce((start, message, index) => (message.role !== 'system' && sideOfMessage(message) !== side ? index + 1 : start), 0);
        const keepsTools = (index) => includePastTools || index >= turnStart;`,
    `    async toProviderMessages(prompt, side, rows, model, pastToolIds) {
        const includePastTools = prompt.includePastTools ?? false;
        const keepsTools = message => includePastTools || !pastToolIds.has(message.id);`);
  source = replace(source, "if (!own || !keepsTools(index))", "if (!own || !keepsTools(message))");
  source = replace(source, "const calls = keepsTools(index) ? parseToolCalls(message.tool_calls) : [];",
    "const calls = keepsTools(message) ? parseToolCalls(message.tool_calls) : [];");
  source = replace(source, `        // Provider messages must be strictly alternating tool calls with results; drop orphan tool rows.
        const cleaned = [];
        for (const row of out) {
            if (row.role === 'tool' &&
                !cleaned.some((prev) => Array.isArray(prev.toolCalls) &&
                    prev.toolCalls.some((call) => call.id === row.toolCallId))) {
                continue;
            }
            cleaned.push(row);
        }
        return cleaned;`, "        return pairToolResults(out);");
  return source;
}
