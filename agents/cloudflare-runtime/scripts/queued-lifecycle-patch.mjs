/** Runtime §7.3: code can queue hidden relationships; model calls cannot. */
export function queuedLifecyclePatch(part, source, replace) {
  if (part !== "runtime") return source;
  source = replace(source, "import { ProviderError } from '@standardagents/spec';",
    "import { ProviderError, parseQualifiedName } from '@standardagents/spec';");
  source = replace(source, "    globalToolSpec(name) {", `    queuedToolSpec(name) {
        // Reserved lifecycle commands are not packaged tools. Only an
        // actual queued code invocation may opt out of the model visibility
        // filter. Never add these to global/model-facing alias lookup.
        if (LIFECYCLE_TOOLS.has(name))
            return { name, kind: 'lifecycle', lifecycle: name, queuedLifecycle: true };
        return this.globalToolSpec(name);
    }
    globalToolSpec(name) {`);
  source = replace(source, "this.runtime.globalToolSpec(entry.name), draft);",
    "this.runtime.queuedToolSpec(entry.name), draft);");
  source = replace(source, "            return execution.runLifecycleTool(spec.lifecycle, args, true);",
    `            if (spec.queuedLifecycle) {
                // Relationship names are declared by the thread's current
                // owner, not the package that submitted the queued command.
                return this.withQueuedToolNamespace(parseQualifiedName(thread.data.agent_id)[0],
                    () => execution.runLifecycleTool(spec.lifecycle, args, false, side));
            }
            return execution.runLifecycleTool(spec.lifecycle, args, true);`);
  source = replace(source, `    async runLifecycleTool(name, args, modelCall = false) {
        const side = this.currentSide;`,
    `    async runLifecycleTool(name, args, modelCall = false, side = this.currentSide) {`);
  return source;
}
