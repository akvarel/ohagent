import releaseSync from "@jitl/quickjs-wasmfile-release-sync";
import wasmModule from "./.engine/quickjs.wasm";
import { newQuickJSWASMModuleFromVariant, newVariant } from "quickjs-emscripten-core";
import { transform } from "sucrase";

export function getQuickJS() {
  // Start initialization inside this request context. No global unresolved
  // promise may hold I/O owned by a different Worker request.
  return newQuickJSWASMModuleFromVariant(newVariant(releaseSync, { wasmModule }));
}

export function stripTypeScriptTypes(source: string, _options: { mode: "strip" }): string {
  return transform(source, { transforms: ["typescript"], keepUnusedImports: true,
    disableESTransforms: true, production: true }).code;
}
