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
  return replace(source, `        const link = linkFailure(dumped, filename);
        return link ? finish('link_error', { error: link }) : finish('error', { error: sandboxError(dumped, filename, lineOffset) });`,
    `        const parser = parserFailure(dumped, filename, lineOffset, options);
        if (parser)
            return finish('link_error', { error: parser });
        const link = linkFailure(dumped, filename);
        if (link)
            return finish('link_error', { error: parserFailures.get(link.specifier) ?? link });
        return finish('error', { error: sandboxError(dumped, filename, lineOffset) });`);
}
