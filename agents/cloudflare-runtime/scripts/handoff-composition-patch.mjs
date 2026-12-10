/** Include direct exposed-agent tools in the parent composition (Agents §5–6). */
export function handoffCompositionPatch(part, source, replace) {
  if (part === "hooks") {
    source = replace(source, "/** A relationship is enabled", `export function hasCompatibleHandoff(parent, target) {
    if (target?.exposeAsTool !== true) return false;
    return target.sideA?.human === true && parent.sideA?.human === true ||
        target.sideB?.human === true && parent.sideB?.human === true;
}

function appendHandoffs(registry, parent, promptRef, children, seen) {
    const prompt = promptRef ? registry.prompts.get(promptRef) : null;
    for (const entry of prompt?.tools ?? []) {
        const ref = typeof entry === 'string' ? entry : entry.name;
        // Match execution's function/prompt precedence. Merely loading a
        // package or including another prompt's text is not composition.
        if (['subagents', 'subagent_create', 'subagent_message'].includes(ref) ||
            registry.tools.has(ref) || registry.prompts.has(ref))
            continue;
        const child = registry.agents.get(ref);
        if (!hasCompatibleHandoff(parent, child)) continue;
        const key = registry.qualify(ref);
        if (seen.has(key)) continue;
        seen.add(key);
        children.push({ relationship: { agent: ref }, agent: child });
    }
}

/** A relationship is enabled`);
    source = replace(source, "    const children = [];",
      "    const children = [];\n    const handoffs = new Set();");
    source = replace(source, `        }
    }
    const childHooks =`, `        }
        if (activePrompt)
            appendHandoffs(registry, agent, side?.prompt, children, handoffs);
    }
    // A named prompt running now can contribute its own direct handoffs,
    // but do not traverse included prompts or inactive prompt tools.
    if (activePrompt)
        appendHandoffs(registry, agent, activePrompt, children, handoffs);
    const childHooks =`);
    source = replace(source, "                            agentName: child.name,",
      "                            agentName: child.name,\n                            ...(child.__package ? { package: child.__package } : {}),");
  }
  if (part === "runtime") {
    source = replace(source, 'import { resolveHooks, relationshipEnabled } from "./hooks.js";',
      'import { hasCompatibleHandoff, relationshipEnabled, resolveHooks } from "./hooks.js";');
    source = replace(source, `            const agent = this.runtime.registry.agents.get(name);
            if (agent) {`, `            const agent = this.runtime.registry.agents.get(name);
            if (hasCompatibleHandoff(this.thread.agent, agent)) {`);
    source = replace(source, `            if (!tool) return [];
            return [tool.kind === 'prompt' && typeof entry !== 'string' ? { ...tool, config: entry } : tool];`,
      `            if (!tool) return [];
            if (tool.kind === 'agent') {
                if (!hasCompatibleHandoff(thread.agent, this.registry.agents.get(tool.agentName))) return [];
                const config = typeof entry === 'string' ? {} : entry;
                return [{ ...tool, config, name: packedToolAlias(this.registry, name) }];
            }
            return [tool.kind === 'prompt' && typeof entry !== 'string' ? { ...tool, config: entry } : tool];`);
    source = replace(source, `        const validated = validateArgs(this.agentArgsSchema(agent, spec.agentName), args);`,
      `        if (!hasCompatibleHandoff(thread.agent, agent))
            return { status: 'error', error: 'Handoff target does not match the human side of this thread' };
        const validated = validateArgs(this.agentArgsSchema(agent, spec.agentName), args);`);
  }
  return source;
}
