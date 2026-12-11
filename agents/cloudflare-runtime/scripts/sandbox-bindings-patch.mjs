/** Standard 0.2.0 §14.1–2: load host-authored bindings before any guest module. */
export function sandboxBindingsPatch(source, replace) {
  source = replace(source,
    "/** Channel for module-scope globals; removed before the entry module suspends. */\nconst BINDINGS = '__runCodeBindings';\n/** Channel for marshaled import namespaces; emptied as each synthetic module reads it. */\nconst MODULE_CHANNEL = '__runCodeModules';",
    "/** Temporary channel for trusted binding-module initialization only. */\nconst BINDINGS = '__runCodeBindings';");
  const head = source.indexOf("/** §14.2: a bare specifier is a synthetic module");
  const middle = source.indexOf("        const source = modules.get(name);", head);
  if (head < 0 || middle < 0) throw Error("Unexpected sandbox binding boundary");
  source = source.slice(0, head) + `/** Register a host-authored module, then remove its temporary setup binding. */
const preloadModule = (context, identifier, label, keys, bindings) => {
    const lines = [
        'import.meta.url = ' + JSON.stringify(moduleUrl(label)) + ';',
        'const bindings = globalThis.' + BINDINGS + ';',
        ...keys.map((key, index) =>
            'const binding' + index + ' = bindings[' + JSON.stringify(key) + ']; ' +
            'export { binding' + index + ' as ' + JSON.stringify(key) + ' };'),
    ];
    context.setProp(context.global, BINDINGS, bindings);
    try {
        context.unwrapResult(context.evalCode(lines.join('\\n'), identifier, { type: 'module' })).dispose();
    }
    finally {
        context.unwrapResult(context.evalCode('delete globalThis.' + BINDINGS)).dispose();
    }
};
const isBare = name => name.length > 0 && !name.startsWith('.') && !name.startsWith('/') &&
    !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(name);
/** Bare modules are already in this isolate's registry; only relative source is loaded lazily. */
const installModuleGraph = (runtime, options, parserFailures, entryModule, scopeModule) => {
    const language = options.language ?? 'typescript';
    const modules = new Map(Object.entries(options.modules ?? {}).map(([specifier, source]) => [canonicalSpecifier(specifier), source]));
    runtime.setModuleLoader(name => {
        if (!name.startsWith('.'))
            throw loadFailure(name);
` + source.slice(middle);
  source = replace(source, "    }, resolveSpecifier);\n    return namespaces;",
    `    }, (base, requested) => {
        if (requested === scopeModule && base !== entryModule)
            throw loadFailure(requested);
        return resolveSpecifier(base, requested);
    });`);
  source = replace(source, "    const namespaces = installModuleGraph(runtime, options, parserFailures);",
    `    const entryModule = moduleUrl(filename);
    const scopeModule = 'sandbox:ohagent-bindings:' + crypto.randomUUID();
    installModuleGraph(runtime, options, parserFailures, entryModule, scopeModule);`);
  source = replace(source, "        for (const namespace of namespaces.values())\n            namespace.dispose();\n", "");
  source = replace(source, "            namespaces,\n            parserFailures,",
    "            entryModule,\n            scopeModule,\n            parserFailures,");
  source = replace(source, "codec, namespaces, parserFailures, code, options, filename, logs",
    "codec, entryModule, scopeModule, parserFailures, code, options, filename, logs");
  const prep = source.indexOf("    // §14.2: import namespaces are marshaled before the entry module runs");
  const binding = source.indexOf("    if (names.length) {", prep);
  if (prep < 0 || binding < 0) throw Error("Unexpected sandbox preparation boundary");
  source = source.slice(0, prep) + `    // Do not link or evaluate package-authored code until configured
    // namespaces and entry globals are installed in the guest module registry.
    for (const [name, namespace] of Object.entries(imports)) {
        if (!isBare(name)) continue;
        const bindings = marshalIn(context, codec, namespace ?? {});
        try {
            preloadModule(context, name, name, Object.keys(namespace ?? {}), bindings);
        }
        finally {
            bindings.dispose();
        }
    }
` + source.slice(binding);
  source = replace(source, "            context.setProp(context.global, BINDINGS, bindings);",
    "            preloadModule(context, scopeModule, scopeModule, names, bindings);");
  source = replace(source, "        names.length ? `const { ${names.join(', ')} } = ${BINDINGS};` : '',",
    "        names.length ? `import { ${names.join(', ')} } from ${JSON.stringify(scopeModule)};` : '',");
  return replace(source, `    const outcome = context.evalCode(prefix + code, moduleUrl(filename), { type: 'module' });
    if (names.length)
        context.unwrapResult(context.evalCode(\`delete globalThis.\${BINDINGS}\`)).dispose();
    if (Object.keys(imports).length) {
        context.unwrapResult(context.evalCode(\`delete globalThis.\${MODULE_CHANNEL}\`)).dispose();
    }`, "    const outcome = context.evalCode(prefix + code, entryModule, { type: 'module' });");
}
