import type { CodeExecutionOptions } from "@standardagents/spec";

const optionKeys = new Set<keyof CodeExecutionOptions>([
  "execute", "imports", "modules", "globals", "language", "memoryLimitBytes", "filename", "report",
]);
const executeKeys = new Set(["fn", "args"]);

function asObject(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new TypeError(label + " must be an object");
  return value as Record<string, unknown>;
}

function controls(value: unknown, keys: ReadonlySet<string>, label: string) {
  const source = asObject(value, label);
  if (Object.getOwnPropertySymbols(source).length)
    throw new TypeError(label + " does not accept symbol keys");
  const names = Object.getOwnPropertyNames(source);
  for (const key of names)
    if (!keys.has(key)) throw new TypeError(label + " has an unknown option " + JSON.stringify(key));
  // Take only validated own controls. Keys inside the three application maps
  // are not options and are left to the existing linker or value codec.
  const snapshot: Record<string, unknown> = Object.create(null);
  for (const key of names) snapshot[key] = source[key];
  return snapshot;
}

/** Standard 0.2.0 Code Execution §3, before a guest is initialized. */
export function readCodeOptions(value: unknown): CodeExecutionOptions {
  const options = controls(value, optionKeys, "runCode options");
  if (options.execute !== undefined) {
    const execute = controls(options.execute, executeKeys, "runCode options.execute");
    if (execute.fn !== undefined && typeof execute.fn !== "string")
      throw new TypeError("runCode options.execute.fn must be a string");
    if (execute.args !== undefined && !Array.isArray(execute.args))
      throw new TypeError("runCode options.execute.args must be an array");
    options.execute = execute;
  }
  if (options.language !== undefined && options.language !== "javascript" && options.language !== "typescript")
    throw new TypeError("runCode options.language must be javascript or typescript");
  if (options.filename !== undefined && typeof options.filename !== "string")
    throw new TypeError("runCode options.filename must be a string");
  if (options.report !== undefined && typeof options.report !== "function")
    throw new TypeError("runCode options.report must be a function");
  if (options.memoryLimitBytes !== undefined && typeof options.memoryLimitBytes !== "number")
    throw new TypeError("runCode options.memoryLimitBytes must be a number");
  if (options.globals !== undefined) asObject(options.globals, "runCode options.globals");
  if (options.modules !== undefined &&
      Object.values(asObject(options.modules, "runCode options.modules")).some(source => typeof source !== "string"))
    throw new TypeError("runCode options.modules must contain source strings");
  if (options.imports !== undefined)
    for (const namespace of Object.values(asObject(options.imports, "runCode options.imports")))
      asObject(namespace, "runCode options.imports namespace");
  return options as CodeExecutionOptions;
}
