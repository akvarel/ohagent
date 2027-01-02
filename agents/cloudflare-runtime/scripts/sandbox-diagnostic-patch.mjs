// Adapt parser diagnostics to the version of Sucrase and QuickJS pinned in this Worker.
export function sandboxDiagnosticPatch(source, replace) {
  source = replace(source, "const installModuleGraph = (runtime, options) => {",
    "const installModuleGraph = (runtime, options, parserFailures) => {");
  source = replace(source, "            throw loadFailure(name, thrown instanceof Error ? thrown.message : String(thrown));",
    `            if (thrown instanceof SyntaxError)
                parserFailures.set(name, { ...eraseFailure(thrown, name), specifier: name });
            throw loadFailure(name, thrown instanceof Error ? thrown.message : String(thrown));`);
  source = replace(source, "    const namespaces = installModuleGraph(runtime, options);",
    "    const parserFailures = new Map();\n    const namespaces = installModuleGraph(runtime, options, parserFailures);");
  source = replace(source, "            namespaces,\n            code,",
    "            namespaces,\n            parserFailures,\n            code,");
  source = replace(source, "codec, namespaces, code, options, filename, logs",
    "codec, namespaces, parserFailures, code, options, filename, logs");
  const runtimeStart = source.indexOf("const sandboxError = (dumped, filename, lineOffset) => {");
  const runtimeEnd = source.indexOf("/** The eraser reports", runtimeStart);
  if (runtimeStart < 0 || runtimeEnd < 0 || !source.slice(runtimeStart, runtimeEnd).trimEnd().endsWith("return error;\n};"))
    throw Error("Unexpected QuickJS runtime error boundary");
  // Only accept frames naming known guest source units. Entry and relative
  // modules have different generated prefixes. A lowered TS frame does not
  // reliably identify an original line/column without a source map.
  source = source.slice(0, runtimeStart) + String.raw`const sandboxError = (dumped, filename, lineOffset, units) => {
    const error = { name: dumped.name, message: dumped.message, filename };
    if (typeof dumped.stack !== 'string') return error;
    const frames = [];
    for (const raw of dumped.stack.split('\n')) {
        const frame = raw.trim();
        if (!frame.startsWith('at ')) continue;
        const wrapped = frame.endsWith(')');
        const open = wrapped ? frame.indexOf(' (') : -1;
        if (wrapped && open < 0) continue;
        const location = frame.slice(wrapped ? open + 2 : 3, wrapped ? -1 : undefined);
        const match = /:(\d+):(\d+)$/.exec(location);
        if (!match) continue;
        const label = location.slice(0, match.index);
        const unit = units.get(label);
        if (!unit) continue;
        const line = Number(match[1]) - (unit.entry ? lineOffset : 1);
        const column = Number(match[2]);
        if (!Number.isSafeInteger(line) || line < 1 || !Number.isSafeInteger(column) || column < 1) continue;
        const exact = unit.exact;
        if (!frames.length) {
            error.filename = unit.filename;
            if (exact) { error.line = line; error.column = column; }
        }
        const prefix = wrapped ? frame.slice(0, open + 2) : 'at ';
        frames.push('    ' + prefix + label + (exact ? ':' + line + ':' + column : '') + (wrapped ? ')' : ''));
    }
    if (frames.length) error.stack = frames.join('\n') + '\n';
    return error;
};
` + source.slice(runtimeEnd);
  const eraseStart = source.indexOf("/** The eraser reports a source location only in the stack's code frame. */");
  const eraseEnd = source.indexOf("/** Pump guest jobs", eraseStart);
  if (eraseStart < 0 || eraseEnd < 0) throw Error("Unexpected sandbox diagnostics boundary");
  source = source.slice(0, eraseStart) + `/** Sucrase reports a 1-based position in the original TypeScript source. */
const eraseFailure = (thrown, filename) => {
    const { line, column } = thrown.loc ?? {};
    return {
        name: thrown.name || 'SyntaxError',
        message: String(thrown.message ?? thrown),
        filename,
        ...(Number.isInteger(line) && line > 0 ? { line } : {}),
        ...(Number.isInteger(column) && column > 0 ? { column } : {}),
    };
};
/** Native QuickJS parser errors identify their compilation unit and location. */
const parserFailure = (dumped, filename, lineOffset, options) => {
    const { fileName, lineNumber, stack } = dumped;
    if (dumped.name !== 'SyntaxError' || typeof fileName !== 'string' ||
        !Number.isInteger(lineNumber) || lineNumber < 1)
        return undefined;
    // The pinned parser supplies a bare first frame and a matching filename
    // and line, unlike a SyntaxError thrown while running module code.
    const marker = 'at ' + fileName + ':' + lineNumber;
    const frame = String(stack ?? '').split('\\n', 1)[0].trim();
    if (frame !== marker && !frame.startsWith(marker + ':'))
        return undefined;
    const column = Number(frame.slice(marker.length + 1));
    const matches = (label) => fileName === label || fileName === moduleUrl(label);
    const isEntry = matches(filename);
    const dependency = isEntry ? undefined :
        Object.keys(options.modules ?? {}).map(canonicalSpecifier).find(matches);
    if (!isEntry && dependency === undefined)
        return undefined;
    const line = lineNumber - (dependency === undefined ? lineOffset : 1);
    return {
        name: dumped.name,
        message: dumped.message,
        filename: dependency ?? filename,
        ...(dependency === undefined ? {} : { specifier: dependency }),
        // Do not guess original positions for diagnostics after TS lowering.
        ...(options.language === 'javascript' && line > 0 ? {
            line, ...(Number.isInteger(column) && column > 0 ? { column } : {}),
        } : {}),
    };
};
` + source.slice(eraseEnd);
  source = replace(source, "            return finish('error', { error: eraseFailure(thrown, filename) });",
    "            return finish(thrown instanceof SyntaxError ? 'link_error' : 'error', { error: eraseFailure(thrown, filename) });");
  source = replace(source, `        const link = linkFailure(dumped, filename);
        return link ? finish('link_error', { error: link }) : finish('error', { error: sandboxError(dumped, filename, lineOffset) });`,
    `        const parser = parserFailure(dumped, filename, lineOffset, options);
        if (parser)
            return finish('link_error', { error: parser });
        const link = linkFailure(dumped, filename);
        if (link)
            return finish('link_error', { error: parserFailures.get(link.specifier) ?? link });
        return finish('error', { error: sandboxError(dumped, filename, lineOffset) });`);
  const call = "sandboxError(dumped, filename, lineOffset)";
  if (source.split(call).length !== 3) throw Error("Unexpected QuickJS error call sites");
  return source.replaceAll(call, "sandboxError(dumped, filename, lineOffset, sourceUnits)");
}

// Run after the binding patch establishes the final module loader signature.
// Record only loaded source units and keep coordinates when erasure is a no-op.
export function sandboxSourceUnitsPatch(source, replace) {
  source = replace(source, "const installModuleGraph = (runtime, options, parserFailures, entryModule, scopeModule) => {",
    "const installModuleGraph = (runtime, options, parserFailures, entryModule, scopeModule, sourceUnits) => {");
  const erase = "            const erased = language === 'typescript' ? stripTypeScriptTypes(source, { mode: 'strip' }) : source;";
  source = replace(source, erase, erase + "\n            sourceUnits.set(name, { filename: name, exact: erased === source });");
  source = replace(source, "    installModuleGraph(runtime, options, parserFailures, entryModule, scopeModule);",
    `    const sourceUnits = new Map([[entryModule, { filename, entry: true, exact: code === source }]]);
    installModuleGraph(runtime, options, parserFailures, entryModule, scopeModule, sourceUnits);`);
  source = replace(source, "            scopeModule,\n            parserFailures,",
    "            scopeModule,\n            sourceUnits,\n            parserFailures,");
  return replace(source, "codec, entryModule, scopeModule, parserFailures, code, options, filename, logs",
    "codec, entryModule, scopeModule, sourceUnits, parserFailures, code, options, filename, logs");
}
