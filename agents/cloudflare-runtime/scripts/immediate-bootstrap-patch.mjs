/** Keep copied scoped values out of the default prompt renderer and sibling inheritance. */
export function immediateBootstrapPatch(part, source, replace) {
  if (part === "util") {
    return source + `
export function relationshipScopedEnv(relationship) {
    return [...new Set([...(relationship.scopedEnv ?? []),
        ...(typeof relationship.immediate === 'object' ? relationship.immediate.scopedEnv ?? [] : [])])];
}
export function declaredScopedEnv(agent) {
    return new Set([...(agent.sideA.subagents ?? []), ...(agent.sideB.subagents ?? [])].flatMap(relationshipScopedEnv));
}
`;
  }
  if (part === "thread") {
    source = replace(source, 'parseJson, redactEnvValues } from "./util.js";',
      'parseJson, redactEnvValues, declaredScopedEnv } from "./util.js";');
    source = replace(source, "    async resolveEnv(name) {", `    async promptEnv(name) {
        // Only explicitly classified, thread-local text may be rendered.
        // Agent/prompt/instance defaults are secret even when executable
        // code can resolve them. Scoped values remain runtime-only.
        if (this.data.runtimeOnlyEnv?.includes(name) || declaredScopedEnv(this.agent).has(name)
            || !Object.hasOwn(this.data.env, name) || this.data.envTypes[name] !== 'text')
            return undefined;
        return this.data.env[name];
    }
    async resolveEnv(name) {`);
    source = replace(source, "    propagateEnv(name, value, seen) {", `    propagateEnv(name, value, seen) {
        if (this.data.runtimeOnlyEnv?.includes(name) || declaredScopedEnv(this.agent).has(name))
            return;`);
    source = replace(source, "if (this.isScopedFor(record.agent_id, name))",
      "if (record.runtimeOnlyEnv?.includes(name) || this.isScopedFor(record.agent_id, name))");
  }
  if (part === "runtime") {
    source = replace(source, 'nowUs, parseJson } from "./util.js";',
      'nowUs, parseJson, relationshipScopedEnv, declaredScopedEnv } from "./util.js";');
    source = replace(source, "out += await thread.env(part.property);", "out += await thread.promptEnv(part.property) ?? '';");
    source = replace(source, "value = await thread.env(key.slice('env.'.length));",
      "value = await thread.promptEnv(key.slice('env.'.length));");
    source = replace(source, "const name = hints.nameEnv ? thread.data.env[hints.nameEnv] : undefined;",
      `const name = hints.nameEnv ? await thread.resolveEnv(hints.nameEnv) : undefined;
                const description = hints.descriptionEnv ? await thread.resolveEnv(hints.descriptionEnv) : undefined;`);
    source = replace(source, "name: name ?? relationship.as ?? unqualify(relationship.agent),",
      "name: name ?? relationship.as ?? unqualify(relationship.agent),\n                    description,");
    source = replace(source, `        const env = {};
        // \`scopedEnv\` is declared both on the relationship and in the object form of
        // \`immediate\` (Subagents §1); either list transfers values into the child.
        const scopedEnv = [
            ...(relationship.scopedEnv ?? []),
            ...(typeof relationship.immediate === 'object' ? relationship.immediate.scopedEnv ?? [] : []),
        ];`, `        const env = Object.create(null);
        const scopedEnv = relationshipScopedEnv(relationship);
        const privateFromParent = declaredScopedEnv(parent.agent);
        for (const key of parent.data.runtimeOnlyEnv ?? [])
            privateFromParent.add(key);`);
    source = replace(source, "if (!scoped.has(key))", "if (!scoped.has(key) && !privateFromParent.has(key))");
    source = replace(source, "env,\n            parentId: parent.threadId,",
      "env,\n            runtimeOnlyEnv: scopedEnv,\n            parentId: parent.threadId,");
    source = replace(source, "description: relationship.description ?? childAgent.toolDescription",
      "description: options.description ?? relationship.description ?? childAgent.toolDescription");
    // All model-facing lifecycle operations use the same visible grant.
    // Trusted runtime calls keep access to hidden relationships.
    source = replace(source,
      "const relationshipOf = (label) => relationships.find((relationship) => (relationship.as ?? unqualify(relationship.agent)) === label);",
      "const relationshipOf = label => visible.find(relationship => (relationship.as ?? unqualify(relationship.agent)) === label);");
    source = replace(source, "if (!relationship || (modelCall && !visible.includes(relationship))) {",
      "if (!relationship) {");
    source = replace(source,
      ".filter((child) => relationships.some((relationship) => (relationship.as ?? unqualify(relationship.agent)) === child.relationship))",
      ".filter(child => relationshipOf(child.relationship))");
    source = replace(source, `            if (reference)
                child = await this.thread.getChildThread(reference);
            else if (label) {`, `            if (reference) {
                const entry = this.thread.children.find(child => child.reference === reference);
                if (entry && (!modelCall || relationshipOf(entry.relationship)))
                    child = await this.thread.getChildThread(reference);
            }
            else if (label) {`);
  }
  return source;
}
