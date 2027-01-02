import releaseSync from "@jitl/quickjs-wasmfile-release-sync";
import wasmModule from "./.engine/quickjs.wasm";
import { newQuickJSWASMModuleFromVariant, newVariant } from "quickjs-emscripten-core";
import { transform } from "sucrase";
import { getCompiler } from "./.engine/guest-ts.js";

export function getQuickJS() {
  // Start initialization inside this request context. No global unresolved
  // promise may hold I/O owned by a different Worker request.
  return newQuickJSWASMModuleFromVariant(newVariant(releaseSync, { wasmModule }));
}

export function stripTypeScriptTypes(source: string, _options: { mode: "strip" }): string {
  // Sucrase drops even value-bearing namespaces. Let the compiler lower
  // those modules as a unit (including declaration merging and enum scope).
  if (/\b(?:namespace|module)\b/.test(source)) {
    const ts = getCompiler();
    // A keyword inside a string or comment must not change JS semantics
    // or invalidate exact source locations for otherwise unchanged input.
    const tree = ts.createSourceFile("guest.ts", source, ts.ScriptTarget.ESNext);
    if (!tree.statements.some(ts.isModuleDeclaration)) return erase(source);
    const result = ts.transpileModule(source, {
      fileName: "guest.ts",
      reportDiagnostics: true,
      compilerOptions: {
        target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext,
        verbatimModuleSyntax: true, noCheck: true,
      },
    });
    const error = result.diagnostics?.find(d => d.category === ts.DiagnosticCategory.Error);
    if (error) {
      const pos = error.file && error.start !== undefined
        ? error.file.getLineAndCharacterOfPosition(error.start) : undefined;
      throw Object.assign(new SyntaxError(ts.flattenDiagnosticMessageText(error.messageText, "\n")),
        pos ? { loc: { line: pos.line + 1, column: pos.character + 1 } } : {});
    }
    return result.outputText;
  }
  return erase(source);
}

function erase(source: string): string {
  return transform(source, { transforms: ["typescript"], keepUnusedImports: true,
    disableESTransforms: true, production: true }).code;
}
