/** Tools §3: a required variable must resolve before executing its definition. */
export function requiredEnvPatch(part, source, replace) {
  if (part !== "runtime") return source;
  source = replace(source, "    async renderPrompt(thread, prompt, seen) {", `    async missingRequiredVariables(thread, definition) {
        const missing = new Set();
        for (const variable of definition.variables ?? []) {
            // An empty string is a resolved string, not an absent variable.
            // Provider-specific credential constraints are independent.
            if (variable.required && typeof (await thread.resolveEnv(variable.name)) !== "string")
                missing.add(variable.name);
        }
        return [...missing].sort();
    }
    async renderPrompt(thread, prompt, seen) {`);
  source = replace(source, "            const request = await this.buildRequest(prompt, side, omittedHistory, turnTools);",
    `            const missing = await this.runtime.missingRequiredVariables(this.thread, prompt);
            if (this.abort.signal.aborted) return { kind: 'turn', reason: this.endReason ?? 'aborted' };
            if (missing.length) {
                // Leave the accepted input in history, but do not render a
                // prompt, run its context hooks, publish a model draft, or
                // call a provider. Report only unresolved variable names.
                this.runtime.emit(this.thread, 'required_variables_missing', { names: missing });
                this.sessionFailed = true;
                this.endReason = 'required_variables_missing';
                this.thread.lastSessionResult = 'Missing required variables: ' + missing.join(', ');
                return { kind: 'session', reason: this.endReason };
            }
            const request = await this.buildRequest(prompt, side, omittedHistory, turnTools);`);
  return source;
}
