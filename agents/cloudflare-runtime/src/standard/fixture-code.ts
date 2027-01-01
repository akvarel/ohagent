import { defineThreadEndpoint } from "@standardagents/spec";
import type { CodeExecutionOptions } from "@standardagents/spec";
import { Buffer } from "node:buffer";

// Fixed synthetic programs only. Requests cannot supply code or options.
const exportCases: Record<string, readonly [string, CodeExecutionOptions?]> = {
  "ts-namespaces": [`
    import type { Amount } from "./numbers.ts";
    import { Units } from "./numbers.ts";
    namespace Price {
      const multiplier = 3;
      export function calculate<T extends number>(n: T): Amount { return n * multiplier; }
    }
    namespace Price { export const gross = Price.calculate(Units.Kind.Single); }
    const ignored: string = 7;
    export default { gross: Price.gross, name: Units.Kind[2],
      nested: Units.Inner.value, hidden: "multiplier" in Price, ignored } satisfies object;
  `, { modules: { "./numbers.ts": `
    export type Amount = number;
    export namespace Units {
      export enum Kind { Single = 2, Double = 4 }
      export namespace Inner { export const value = Kind.Double as number; }
    }
  ` } }],
  "guest-clone-module": [`
    import { duplicate } from "./copy.ts";
    const original = new TypeError("local");
    original.cause = original;
    const clone = duplicate(original);
    const memory = new Uint8Array([5, 6, 7]);
    let rejected = false;
    try { structuredClone(memory, { transfer: [memory.buffer] }); }
    catch (error) { rejected = error.name === "DataCloneError"; }
    const graph = new Map();
    graph.set(graph, graph);
    const other = duplicate(graph);
    export default { error: clone instanceof TypeError && clone !== original &&
      clone.message === "local" && clone.cause === clone,
      map: other.get(other) === other, rejected, retained: memory.byteLength === 3 && memory[0] === 5 };
  `, { modules: { "./copy.ts": "export const duplicate = <T>(value: T) => structuredClone(value);" } }],
  "guest-clone": [`
    import { probe } from "fixture";
    const source = { n: 1 };
    const buffer = new ArrayBuffer(16);
    const bytes = new Uint8Array(buffer, 3, 5);
    bytes[0] = 9;
    const sparse = new Array(8);
    sparse[5] = source;
    const root = { source, sparse, buffer, bytes, view: new DataView(buffer, 3, 2),
      map: new Map([[source, new Set([source])]]), date: new Date(42), regex: /ok/gi,
      number: -0, big: 42n, absent: undefined, ["__proto__"]: source };
    root.self = root;
    root.regex.lastIndex = 2;
    const copy = structuredClone(root);
    copy.source.n = 7;
    copy.view.setUint8(0, 4);
    const denied = [];
    for (const value of [probe, () => 1, Promise.resolve(1), Symbol("x"), new WeakMap()]) {
      try { structuredClone({ nested: value }); } catch (e) { denied.push(e.name); }
    }
    const marker = new Error("getter");
    let propagated = false;
    try { structuredClone({ get key() { throw marker; } }); } catch (error) { propagated = error === marker; }
    export default {
      graph: copy.self === copy && copy.map.get(copy.source).has(copy.source) && copy.source !== source && source.n === 1,
      binary: copy.bytes.buffer === copy.view.buffer && copy.buffer === copy.bytes.buffer && copy.buffer !== buffer &&
        copy.bytes[0] === 4 && bytes[0] === 9 && copy.bytes.byteOffset === 3 && copy.bytes.length === 5,
      record: Object.hasOwn(copy, "__proto__") && copy.__proto__ === copy.source && Object.getPrototypeOf(copy) === Object.prototype,
      sparse: !(0 in copy.sparse) && copy.sparse[5] === copy.source && copy.sparse.length === 8,
      special: copy.date.getTime() === 42 && copy.regex.flags === "gi" && copy.regex.lastIndex === 0 &&
        Object.is(copy.number, -0) && copy.big === 42n && Object.hasOwn(copy, "absent"),
      denied, propagated, clean: typeof process === "undefined" && typeof fetch === "undefined",
    };
  `, { language: "javascript", imports: { fixture: { probe: () => { throw Error("not callable during clone"); } } } }],
  value: ["export default 42"],
  callable: ["export default function total(a: number, b: number) { return a + b; }", { execute: { args: [20, 22] } }],
  named: ["export const product = (a: number, b: number) => a * b;", { execute: { fn: "product", args: [6, 7] } }],
  promise: ["export default Promise.resolve(42)"],
  async: ["export default async () => 42"],
  thenable: [`
    const base: number = await Promise.resolve(40);
    let reads = 0;
    export default () => ({
      get then() {
        ++reads;
        return (resolve: (value: unknown) => void) => resolve({
          then(inner: (value: number) => void) { inner(base + reads + 1); },
        });
      }
    });
  `],
  "named-undefined": ["export const optional: undefined = undefined;", { execute: { fn: "optional" } }],
  null: ["export default null;"],
  missing: ["export const other = 42;", { execute: { fn: "missing" } }],
  "not-callable": ["export default 42;", { execute: { args: [1] } }],
  "sync-error": ["export default () => { throw new RangeError('sync export fixture'); };"],
  "async-error": ["export default async () => { throw new RangeError('async export fixture'); };"],
  "rejected-thenable": ["export default { get then() { throw new TypeError('then getter fixture'); } };"],
};

const moduleCases: Record<string, readonly [string, CodeExecutionOptions?]> = {
  "nested-modules": [`
    import { bump, label } from "./math.ts";
    const dynamic = await import("./math.ts");
    export default { count: [bump(), dynamic.bump()], entry: import.meta.url, module: label };
  `, {
    filename: "src/main.ts",
    modules: {
      "./src/math.ts": `import { initial } from "../constants.ts";
        let count: number = initial;
        export const bump = () => ++count;
        export const label = import.meta.url;`,
      "./constants.ts": "export const initial: number = 0;",
    },
  }],
  "bare-exports": [`
    import label, { ns, "data-size" as size, "class" as category } from "@fixture/labels";
    import * as labels from "@fixture/labels";
    export default { label: label(), ns, size, category, extensible: Object.isExtensible(labels) };
  `, { language: "javascript", imports: { "@fixture/labels": { default: () => "ready", ns: "sample",
    "data-size": 42, "class": "demo" } } }],
  "missing-static-module": ['import "missing-package"; export default 1;'],
  "missing-dynamic-module": ['export default async () => (await import("./missing.ts")).value;'],
  "missing-named-export": ['import { missing } from "fixture"; export default missing;',
    { imports: { fixture: { available: 1 } } }],
  "url-module": ['export default async () => (await import("https://fixture.invalid/module.js")).value;'],
  "configured-url-module": ['export default async () => (await import("https://fixture.invalid/module.js")).value;',
    { imports: { "https://fixture.invalid/module.js": { value: 42 } } }],
  "configured-relative-import": ['export default async () => (await import("./missing.ts")).value;',
    { imports: { "./missing.ts": { value: 42 } } }],
};

const syntaxCases: Record<string, readonly [string, CodeExecutionOptions]> = {
  "runtime-keyword": ["throw new Error('namespace Example');", { filename: "src/keyword.ts" }],
  "ts-invalid-namespace": ["namespace Broken {\n  export const x = ;\n}", { filename: "src/broken.ts" }],
  "runtime-unchanged": ["throw new Error('unchanged');", { filename: "src/unchanged.ts" }],
  "runtime-js-entry": ["const prefix = 1;\nthrow new Error('entry');",
    { filename: "src/main.js", language: "javascript" }],
  "runtime-js-relative": ['import "./bad.js"; export default 1;',
    { filename: "src/main.js", language: "javascript", modules: { "./src/bad.js": "const n = 1;\nthrow new Error('relative');" } }],
  "runtime-js-nested": ['import { fail } from "./a.js";\nexport default () => fail();',
    { filename: "src/main.js", language: "javascript", modules: {
      "./src/a.js": 'export { fail } from "./lib/b.js";',
      "./src/lib/b.js": "export function fail() {\n  const n = 1;\n  throw new RangeError('nested');\n}",
    } }],
  "runtime-js-dynamic": ['export default async () => await import("./bad.js");',
    { filename: "src/main.js", language: "javascript", modules: { "./src/bad.js": "throw new Error('dynamic');" } }],
  "runtime-ts-relative": ['import { fail } from "./a.ts"; export default () => fail();',
    { filename: "src/main.ts", modules: { "./src/a.ts": "export function fail(): never { throw new Error('typed'); }" } }],
  "runtime-js-bridge": ['import { fail } from "api";\nexport default () => fail();',
    { filename: "src/main.js", language: "javascript", imports: { api: { fail() {
      const error = new Error("bridge");
      error.stack = "private-host-frame";
      throw error;
    } } } }],
  "syntax-js-entry": ["const prefix = 1;\nexport const value = ;",
    { filename: "src/main.js", language: "javascript" }],
  "syntax-ts-entry": ["const prefix: number = 1;\nexport const value: number = ;",
    { filename: "src/main.ts" }],
  "syntax-js-relative": ['import "./bad.js"; export default 1;',
    { filename: "src/main.js", language: "javascript", modules: { "./src/bad.js": "export const value = ;" } }],
  "syntax-js-dynamic": ['export default async () => await import("./bad.js");',
    { filename: "src/main.js", language: "javascript", modules: { "./src/bad.js": "export const value = ;" } }],
  "syntax-ts-relative": ['import "./bad.ts"; export default 1;',
    { filename: "src/main.ts", modules: { "./src/bad.ts": "export const value: number = ;" } }],
  "syntax-after-ts-erasure": ["const total: number = 1;\nconst total: number = 2;\nexport default total;",
    { filename: "src/duplicate.ts" }],
  "syntax-thrown-entry": ["throw new SyntaxError('executing entry'); export default 1;",
    { filename: "src/main.js", language: "javascript" }],
  "syntax-thrown-export": ["export default async () => { throw new SyntaxError('executing export'); };",
    { filename: "src/main.js", language: "javascript" }],
  "syntax-unused-module": ["export default 42;",
    { filename: "src/main.js", language: "javascript", modules: { "./src/unused.js": "export const value = ;" } }],
};

const allocation = "new Uint8Array(512 * 1024).byteLength";
const memoryCases: Record<string, readonly [string, number]> = {
  "memory-under": [`export default ${allocation};`, 2 * 1024 * 1024],
  "memory-entry": [`export default ${allocation};`, 256 * 1024],
  "memory-sync-export": [`export default () => ${allocation};`, 256 * 1024],
  "memory-async-export": [`export default async () => { await Promise.resolve(); return ${allocation}; };`, 256 * 1024],
  "memory-zero": ["export default 42", 0],
  "memory-tiny": ["export default 42", 1],
  "memory-small": ["export default 42", 32 * 1024],
  "memory-negative": ["export default 42", -1],
  "memory-fractional": ["export default 42", 1.5],
  "memory-nonfinite": ["export default 42", Number.NaN],
};

const optionCases = {
  "unknown": { typo: true },
  "deadline": { timeoutMs: 1 },
  "unknown-nested": { execute: { fn: "default", values: [] } },
  "non-enumerable": Object.defineProperty({}, "other", { value: true }),
  "symbol": { [Symbol("fixture")]: true },
  "null": null,
  "array": [],
  "execute-null": { execute: null },
  "execute-args": { execute: { args: "not-an-array" } },
  "execute-fn": { execute: { fn: 3 } },
  "filename": { filename: 3 },
  "memory-type": { memoryLimitBytes: "1048576" },
  "language": { language: "python" },
  "report": { report: 3 },
  "module-source": { modules: { "./fixture.js": 7 } },
  "import-namespace": { imports: { fixture: ["not-a-namespace"] } },
  "valid": { execute: { fn: "default", args: [] } },
} satisfies Record<string, unknown>;

export const codeFixture = defineThreadEndpoint(async (_req, state, params) => {
  const scenario = params.scenario ?? "";
  if (Object.hasOwn(exportCases, scenario)) {
    const [source, options] = exportCases[scenario]!;
    const outcome = await state.runCode(source, options);
    return Response.json({ ...outcome, hasResult: Object.hasOwn(outcome, "result") });
  }
  if (Object.hasOwn(moduleCases, scenario)) {
    const [source, options] = moduleCases[scenario]!;
    return Response.json(await state.runCode(source, options));
  }
  if (Object.hasOwn(syntaxCases, scenario)) {
    const [source, options] = syntaxCases[scenario]!;
    return Response.json(await state.runCode(source, options));
  }
  if (Object.hasOwn(memoryCases, scenario)) {
    const [source, memoryLimitBytes] = memoryCases[scenario]!;
    const run = state.runCode(source, { language: "javascript", memoryLimitBytes });
    const outcome = await run;
    return Response.json({ ...outcome, running: run.running });
  }
  if (scenario.startsWith("memory-input-")) {
    const [, , path, budget] = scenario.split("-");
    const bytes = 512 * 1024;
    const label = "x".repeat(bytes);
    const memoryLimitBytes = budget === "high" ? 2 * 1024 * 1024 : 256 * 1024;
    let started = 0;
    const markStarted = () => { started++; };
    const options: CodeExecutionOptions = { language: "javascript", memoryLimitBytes, globals: { markStarted } };
    let source: string;
    if (path === "global") {
      options.globals = { markStarted, label };
      source = "markStarted(); export default label.length;";
    } else if (path === "import") {
      options.imports = { fixture: { label } };
      source = 'import { label } from "fixture"; markStarted(); export default label.length;';
    } else if (path === "args" || path === "decode") {
      const input = path === "decode" ? new Uint16Array(16 * 1024) : label;
      options.execute = { args: [{ prefix: 7 }, input] };
      source = "export default (first, text) => { markStarted(); return first.prefix + text.length; };";
    } else if (path === "invalid") {
      class NonTransferable {}
      options.execute = { args: [{ prefix: 7 }, new NonTransferable()] };
      source = "export default () => { markStarted(); return 42; };";
    } else {
      return Response.json(null, { status: 404 });
    }
    const run = state.runCode(source, options);
    const outcome = await run;
    return Response.json({ ...outcome, started, running: run.running });
  }
  if (scenario.startsWith("memory-output-")) {
    const [, , path, budget] = scenario.split("-");
    const memoryLimitBytes = budget === "high" ? 2 * 1024 * 1024 : 256 * 1024;
    let constructed = 0;
    const markReady = () => { constructed++; };
    const prepareValue = "const value = new Uint16Array(32 * 1024); value.fill(7); markReady();";
    const source = path === "value"
      ? prepareValue + "export default value;"
      : path === "sync"
      ? "export default () => {" + prepareValue + "return value;};"
      : path === "async"
      ? "export default async () => { await Promise.resolve();" + prepareValue + "return value;};"
      : path === "unsupported"
      ? "export default () => { class LocalClass {} const value = new LocalClass(); markReady(); return value; };"
      : null;
    if (source === null) return Response.json(null, { status: 404 });
    const run = state.runCode(source, { language: "javascript", memoryLimitBytes, globals: { markReady } });
    const outcome = await run;
    const { result, ...meta } = outcome;
    const clone = result instanceof Uint16Array ? [result.length, result[0], result.at(-1)] : null;
    return Response.json({ ...meta, clone, hasResult: Object.hasOwn(outcome, "result"), constructed, running: run.running });
  }
  if (scenario.startsWith("option-")) {
    const key = scenario.slice("option-".length) as keyof typeof optionCases;
    if (!Object.hasOwn(optionCases, key)) return Response.json(null, { status: 404 });
    let started = 0;
    const requirements = { globals: { markStarted: () => { started++; } } };
    const options = optionCases[key];
    // Preserve non-enumerable and symbol keys from the fixed malformed inputs.
    const input = options === null || Array.isArray(options) ? options
      : Object.defineProperties(requirements, Object.getOwnPropertyDescriptors(options));
    const run = state.runCode("markStarted(); export default 42;", input as CodeExecutionOptions);
    const outcome = await run;
    return Response.json({ outcome, started, running: run.running });
  }
  if (scenario === "isolate") {
    const source = `
      import { ambient, step } from "./counter.js";
      import { labelPrefix } from "fixture-static";
      const duringEntry = Object.getOwnPropertyNames(globalThis).sort();
      const names = ["fetch", "setTimeout", "console", "process", "require", "fixtureLabel"];
      const outside = names.every(name => !(name in globalThis));
      const hadPrior = Object.hasOwn(Object.prototype, "fixtureProbe") ||
        Object.hasOwn(Array.prototype, "fixtureProbe") || Object.hasOwn(globalThis, "fixtureProbe");
      Object.prototype.fixtureProbe = Array.prototype.fixtureProbe = globalThis.fixtureProbe = true;
      const label = fixtureLabel();
      const { labelSuffix } = await import("fixture-dynamic");
      const imported = labelPrefix + labelSuffix;
      console.info("fixture console", label);
      export default () => {
        delete globalThis.fixtureProbe;
        const afterEntry = Object.getOwnPropertyNames(globalThis).sort();
        return { label, imported, outside, hadPrior, counter: step(),
          entryAmbientStable: JSON.stringify(duringEntry) === JSON.stringify(afterEntry),
          dependencyAmbientStable: JSON.stringify(ambient) === JSON.stringify(afterEntry) };
      };
    `;
    const run = (label: string) => state.runCode(source, { language: "javascript",
      globals: { fixtureLabel: () => label },
      imports: { "fixture-static": { labelPrefix: "fixed-" }, "fixture-dynamic": { labelSuffix: label } },
      modules: { "./counter.js": `let count = 0;
        export const ambient = Object.getOwnPropertyNames(globalThis).sort();
        export const step = () => ++count;` },
    });
    const first = await run("first");
    const [second, third] = await Promise.all([run("second"), run("third")]);
    const hostClean = ![Object.prototype, Array.prototype, globalThis].some(target => Object.hasOwn(target, "fixtureProbe"));
    return Response.json({ first, second, third, hostClean });
  }
  if (scenario === "bridge-error") {
    const outcome = await state.runCode(`
      import { missing } from "fixture";
      export default async () => {
        try { await missing(); } catch (error) {
          return { message: error.message, hostStack: String(error.stack).includes("synthetic-host-frame") };
        }
      };
    `, { imports: { fixture: { async missing() {
      const error = Error("bridge lookup failed");
      error.stack = "synthetic-host-frame";
      throw error;
    } } } });
    return Response.json(outcome);
  }
  if (scenario === "late-bridge") {
    let release!: (value: { value: number }) => void;
    const hostPromise = new Promise<{ value: number }>(resolve => { release = resolve; });
    const outcome = await state.runCode(`
      import { slow } from "fixture";
      export default () => { void slow(); return 42; };
    `, { imports: { fixture: { slow: () => hostPromise } } });
    release({ value: 42 });
    await hostPromise;
    return Response.json(outcome);
  }
  if (scenario.startsWith("reentrant-bridge-heap-")) {
    const [path, budget] = scenario.slice("reentrant-bridge-heap-".length).split("-");
    let loaded = 0, called = 0, continued = 0;
    const sink: unknown[] = [];
    // The getter runs inside the guest codec, not before entering the
    // outer host bridge. Its nested bridge may latch a terminal heap
    // failure while the outer serialization still produces valid JSON.
    const value = "({ get amount() { " + (path === "loop" ? "if (!loadValue()) { for (;;) {} }" : "loadValue();") + " return " +
      (path === "throw" || path === "exportThrow" ? "Symbol('unsupported')" : "7") + "; } })";
    // A guest may also mutate an intrinsic used by the incoming value
    // codec; the async decoder executes while the guest turn is parked.
    const reentrantDecode = path === "decodeSync" || path === "decodeAsync";
    const source = path === "thenAsync" ? `
      export default async () => {
        let nested = false;
        Object.defineProperty(Object.prototype, "then", { configurable: true, get() {
          if (!nested) { nested = true; loadValue(); }
          return undefined;
        } });
        const value = await loadObjectAsync();
        markContinued();
        return value.amount;
      };` : reentrantDecode ? `
      export default async () => {
        const original = JSON.parse; let nested = false;
        JSON.parse = (...args) => {
          if (!nested) { nested = true; loadValue(); }
          return original(...args);
        };
        const value = ${path === "decodeAsync" ? "await loadAsync()" : "loadSmall()"};
        markContinued();
        return value;
      };` : path === "export" || path === "exportThrow" ? "export default " + value :
      "export default () => { const value = " + value + "; " +
      (path === "prefix" ? "console.info('before'); report('before'); " : "") +
      (path === "console" ? "console.info(42, value); " :
        path === "report" ? "report(value); " :
        path === "throw" ? "try { consumeValue(value); } catch {} " : "consumeValue(value, 42); ") +
      "markContinued(); return 42; };";
    const execution = state.runCode(source, { language: "javascript",
      memoryLimitBytes: budget === "high" ? 2 * 1024 * 1024 : 256 * 1024,
      globals: { loadValue() {
          loaded++;
          if (path === "cancel") execution.terminate("nested bridge canceled");
          return "x".repeat(512 * 1024);
        },
        loadSmall() { return 42; },
        loadAsync() { return new Promise<number>(resolve => setTimeout(() => resolve(42), 5)); },
        loadObjectAsync() { return new Promise<{ amount: number }>(resolve => setTimeout(() => resolve({ amount: 42 }), 5)); },
        consumeValue(...args: unknown[]) { called++; return args.length; },
        markContinued() { continued++; } },
      report(value) { sink.push(value); } });
    return Response.json({ ...await execution, loaded, called, continued, sink, running: execution.running });
  }
  if (scenario.startsWith("bridge-arg-heap-")) {
    const mode = scenario.slice("bridge-arg-heap-".length);
    let constructed = 0, called = 0, continued = 0;
    let received: number[] | null = null;
    const value = mode === "unsupported"
      ? "class LocalClass {} const value = new LocalClass();"
      : "const value = new Uint16Array(32 * 1024); value.fill(7);";
    const consoleMode = mode.startsWith("console-");
    const body = value + (consoleMode ? `
      markReady();
      let result = 42;
      try { console.info(42, value); } catch (error) { result = "caught"; }
      console.info("after");
      markContinued();
    ` : `
      markReady();
      let result;
      try { result = consumeValue(42, value); } catch (error) { result = "caught"; }
      markContinued();
    `);
    const source = mode === "top-level"
      ? body + "export default result;"
      : mode === "async-export"
        ? "export default async () => {await Promise.resolve();" + body + "return result;}"
        : "export default () => {" + body + "return result;}";
    const run = state.runCode(source, { language: "javascript",
      memoryLimitBytes: mode.endsWith("high") ? 2 * 1024 * 1024 : 256 * 1024,
      globals: { markReady() { constructed++; }, markContinued() { continued++; },
        consumeValue(prefix: number, input: Uint16Array) {
          called++;
          received = input instanceof Uint16Array ? [prefix, input.length, input[0]!, input.at(-1)!] : null;
          return 42;
        } } });
    const { logs, ...outcome } = await run;
    const captured = logs.map(log => log.args.map(arg => arg instanceof Uint16Array ? [arg.length, arg[0], arg.at(-1)] : arg));
    return Response.json({ ...outcome, captured, constructed, called, continued, received, running: run.running });
  }
  if (scenario.startsWith("sync-bridge-heap-")) {
    const mode = scenario.slice("sync-bridge-heap-".length);
    let loaded = 0, continued = 0;
    const body = `
      let value;
      try { value = loadValue().length; } catch (error) { value = error.message; }
      markContinued();
    `;
    const source = mode === "top-level"
      ? body + "export default value;"
      : mode === "async-export"
        ? "export default async () => {await Promise.resolve();" + body + "return value;}"
        : "export default () => {" + body + "return value;}";
    const execution = state.runCode(source, { language: "javascript",
      memoryLimitBytes: mode === "high" ? 2 * 1024 * 1024 : 256 * 1024,
      globals: { loadValue() {
        loaded++;
        if (mode === "throw") throw new Error("ordinary host error");
        if (mode === "unsupported") return new (class Unsupported {})();
        return "x".repeat(512 * 1024);
      }, markContinued() { continued++; } } });
    return Response.json({ ...await execution, loaded, continued, running: execution.running });
  }
  if (scenario.startsWith("bridge-heap-")) {
    const mode = scenario.slice("bridge-heap-".length);
    let enter!: () => void;
    let release!: (value: string) => void;
    let reject!: (error: Error) => void;
    const ready = new Promise<void>(resolve => { enter = resolve; });
    const waiting = new Promise<string>((resolve, fail) => { release = resolve; reject = fail; });
    let resumed = 0, caught = 0;
    const source = mode === "top-level"
      ? "const value = await loadValue(); markResumed(); export default value.length;"
      : `
      export default async () => {
        try {
          const value = await loadValue();
          markResumed();
          return value.length;
        } catch (error) {
          markCaught();
          return error.message;
        }
      };
    `;
    const execution = state.runCode(source, { language: "javascript", memoryLimitBytes: mode === "high" ? 2 * 1024 * 1024 : 256 * 1024,
      globals: { loadValue() { enter(); return waiting; }, markResumed() { resumed++; }, markCaught() { caught++; } } });
    const parked = await Promise.race([ready.then(() => true), execution.then(() => false)]);
    await new Promise(resolve => setTimeout(resolve, 0));
    if (mode === "cancel") execution.terminate("bridge canceled");
    if (mode === "reject") reject(new Error("ordinary host rejection"));
    else release("x".repeat(512 * 1024));
    const outcome = await execution;
    await new Promise(resolve => setTimeout(resolve, 0));
    return Response.json({ ...outcome, parked, resumed, caught, running: execution.running });
  }
  if (scenario === "cancel") {
    let entered!: () => void;
    let release!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const waiting = new Promise<void>(resolve => { release = resolve; });
    let resumed = false;
    const sink: unknown[] = [];
    const execution = state.runCode(`
      import { wait, resumed } from "fixture";
      report({ phase: "start", ambientReport: typeof globalThis.report });
      report({ phase: "waiting" });
      await wait();
      resumed();
      report({ phase: "resumed" });
      export default 42;
    `, { report: value => { sink.push(value); }, imports: { fixture: {
      wait() { entered(); return waiting; },
      resumed() { resumed = true; },
    } } });
    const parked = await Promise.race([ready.then(() => true), execution.then(() => false)]);
    // Give the guest pump a host turn in which to park before signaling it.
    await new Promise(resolve => setTimeout(resolve, 0));
    const before = { running: execution.running, reports: [...execution.reports] };
    const started = Date.now();
    execution.terminate("fixture canceled at await");
    execution.terminate("must not replace reason");
    const outcome = await execution;
    const elapsedMs = Date.now() - started;
    execution.terminate("must not change settled result");
    release();
    await new Promise(resolve => setTimeout(resolve, 0));
    return Response.json({ parked, before, outcome, elapsedMs, resumed, sink,
      after: { running: execution.running, reports: [...execution.reports] } });
  }
  if (scenario === "bridged-timer") {
    const outcome = await state.runCode(`
      const timers = [typeof setTimeout, typeof globalThis.setTimeout];
      const elapsed: number = await delay(2700);
      export default { elapsed, timers };
    `, { globals: { delay: (ms: number) => new Promise<number>(resolve => {
      const start = Date.now();
      setTimeout(() => resolve(Date.now() - start), ms);
    }) } });
    return Response.json(outcome);
  }
  if (scenario === "cancel-immediately") {
    const execution = state.runCode("export default 42");
    execution.terminate();
    return Response.json(await execution);
  }
  if (scenario === "promise-values") {
    let entered!: () => void;
    let release!: (value: { amount: number }) => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const waiting = new Promise<{ amount: number }>(resolve => { release = resolve; });
    const original = { amount: 40 };
    const error = Error("direct host rejection");
    error.stack = "synthetic-host-frame";
    const rejected = Promise.reject(error);
    // The test owns this already-rejected input independently of the VM.
    void rejected.catch(() => undefined);
    const execution = state.runCode(`
      import { imported, rejected, later, asyncLater } from "fixture";
      export default async arg => {
        const returned = later();
        const asyncReturned = await asyncLater();
        const allPromises = [arg, supplied, imported.value, rejected, returned.value, asyncReturned.value].every(v => v instanceof Promise);
        entered();
        const got = await arg;
        const values = [got.amount, await supplied, await imported.value, await returned.value, await asyncReturned.value];
        got.amount = 99;
        let failure;
        try { await rejected; } catch (e) { failure = { message: e.message, hostStack: String(e.stack).includes("synthetic-host-frame") }; }
        return { allPromises, values, failure, ambient: typeof globalThis.supplied };
      };
    `, { language: "javascript", execute: { args: [waiting] },
      globals: { supplied: Promise.resolve(1), entered },
      imports: { fixture: { imported: { value: Promise.resolve(2) }, rejected,
        later() { return { value: Promise.resolve(3) }; }, async asyncLater() { return { value: Promise.resolve(4) }; } } } });
    const parked = await Promise.race([ready.then(() => true), execution.then(() => false)]);
    release(original);
    return Response.json({ ...await execution, parked, original, running: execution.running });
  }
  if (scenario === "promise-value-late") {
    let release!: () => void;
    let reject!: (error: Error) => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const rejected = new Promise<void>((_, fail) => { reject = fail; });
    // These are held by the test and settle only after VM disposal.
    void rejected.catch(() => undefined);
    const execution = state.runCode(`
      export default () => [pending instanceof Promise, rejected instanceof Promise];
    `, { language: "javascript", globals: { pending, rejected } });
    const outcome = await execution;
    release(); reject(Error("late unused rejection"));
    await new Promise(resolve => setTimeout(resolve, 0));
    return Response.json({ ...outcome, running: execution.running });
  }
  if (scenario.startsWith("promise-value-")) {
    const mode = scenario.slice("promise-value-".length);
    let entered!: () => void;
    let release!: (value: string) => void;
    let reject!: (error: Error) => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const waiting = new Promise<string>((resolve, fail) => { release = resolve; reject = fail; });
    // The fixture owns the native rejection even if setup fails.
    void waiting.catch(() => undefined);
    let resumed = 0, caught = 0;
    const execution = state.runCode(`
      import { pending } from "fixture";
      ${mode === "top-level" ? "async function compute() {" : "export default async function compute() {"}
        if (!(pending instanceof Promise)) throw Error("not a guest promise");
        entered();
        try { const value = await pending; resumed(); return value.length; }
        catch (error) { caught(); return error.message; }
      }
      ${mode === "top-level" ? "export default await compute();" : ""}
    `, { language: "javascript", memoryLimitBytes: mode === "high" || mode === "top-level" ? 2 * 1024 * 1024 : 256 * 1024,
      imports: { fixture: { pending: waiting } }, globals: { entered, resumed() { resumed++; }, caught() { caught++; } } });
    const parked = await Promise.race([ready.then(() => true), execution.then(() => false)]);
    await new Promise(resolve => setTimeout(resolve, 0));
    if (mode === "cancel") execution.terminate("direct promise canceled");
    else if (mode === "reject") reject(Error("ordinary direct rejection"));
    else release("x".repeat(512 * 1024));
    const outcome = await execution;
    if (mode === "cancel") release("x".repeat(512 * 1024));
    await new Promise(resolve => setTimeout(resolve, 0));
    return Response.json({ ...outcome, parked, resumed, caught, running: execution.running });
  }
  if (scenario === "graph-clone") {
    const make = (label: string) => {
      const shared = {label};
      const root: any = {shared, alias:shared, distinct:{label}, array:new Array(5),
        map:new Map(), set:new Set(), date:new Date(42), bytes:new Uint8Array([3,5]).buffer,
        view:new Uint16Array([7,9])};
      root.self=root; root.array[1]=shared; root.array[3]=root.array; root.array.owner=root;
      Object.defineProperty(root,"__proto__",{value:shared,enumerable:true});
      root.map.set(shared,root); root.map.set(root.map,shared); root.map.set(root,root.set);
      root.set.add(root).add(shared).add(root.set).add(root.map);
      root.dateAlias=root.date; root.bytesAlias=root.bytes; root.viewAlias=root.view;
      return root;
    };
    const inspect = (v: any) => ({
      label:v.shared.label, root:v.self===v, aliases:v.shared===v.alias && v.distinct!==v.shared,
      array:v.array.length===5 && !Object.hasOwn(v.array,0) && !Object.hasOwn(v.array,4) &&
        v.array[1]===v.shared && v.array[3]===v.array && v.array.owner===v,
      map:v.map instanceof Map && v.map.size===3 && v.map.get(v.shared)===v &&
        v.map.get(v.map)===v.shared && v.map.get(v)===v.set,
      set:v.set instanceof Set && v.set.size===4 && v.set.has(v) && v.set.has(v.shared) && v.set.has(v.set) && v.set.has(v.map),
      plain:Object.getPrototypeOf(v)===Object.prototype && Object.hasOwn(v,"__proto__") && v.__proto__===v.shared,
      atoms:v.date instanceof Date && v.date.getTime()===42 && v.date===v.dateAlias &&
        v.bytes instanceof ArrayBuffer && v.bytes===v.bytesAlias && new Uint8Array(v.bytes)[1]===5 &&
        v.view instanceof Uint16Array && v.view===v.viewAlias && v.view[1]===9
    });
    const input=make("args"), supplied=make("global"), imported=make("import"), syncValue=make("sync"), asyncValue=make("async");
    const calls: unknown[] = [], reports: unknown[] = [];
    const execution=state.runCode(`
      import { imported, sync, later } from "fixture";
      export default async input => {
        const inspect=v=>({
          label:v.shared.label, root:v.self===v, aliases:v.shared===v.alias && v.distinct!==v.shared,
          array:v.array.length===5 && !Object.hasOwn(v.array,0) && !Object.hasOwn(v.array,4) &&
            v.array[1]===v.shared && v.array[3]===v.array && v.array.owner===v,
          map:v.map instanceof Map && v.map.size===3 && v.map.get(v.shared)===v &&
            v.map.get(v.map)===v.shared && v.map.get(v)===v.set,
          set:v.set instanceof Set && v.set.size===4 && v.set.has(v) && v.set.has(v.shared) && v.set.has(v.set) && v.set.has(v.map),
          plain:Object.getPrototypeOf(v)===Object.prototype && Object.hasOwn(v,"__proto__") && v.__proto__===v.shared,
          atoms:v.date instanceof Date && v.date.getTime()===42 && v.date===v.dateAlias &&
            v.bytes instanceof ArrayBuffer && v.bytes===v.bytesAlias && new Uint8Array(v.bytes)[1]===5 &&
            v.view instanceof Uint16Array && v.view===v.viewAlias && v.view[1]===9
        });
        const observed=[input,supplied,imported].map(inspect);
        const shared={label:"guest"};
        const guest={shared,alias:shared,distinct:{label:"guest"},array:new Array(5),map:new Map(),set:new Set(),
          date:new Date(42),bytes:new Uint8Array([3,5]).buffer,view:new Uint16Array([7,9])};
        guest.self=guest; guest.array[1]=shared; guest.array[3]=guest.array; guest.array.owner=guest;
        Object.defineProperty(guest,"__proto__",{value:shared,enumerable:true});
        guest.map.set(shared,guest); guest.map.set(guest.map,shared); guest.map.set(guest,guest.set);
        guest.set.add(guest).add(shared).add(guest.set).add(guest.map);
        guest.dateAlias=guest.date; guest.bytesAlias=guest.bytes; guest.viewAlias=guest.view;
        const got=sync(guest), other=await later(guest);
        observed.push(inspect(got),inspect(other));
        report(guest); console.log(guest);
        input.shared.label="guest changed input"; got.alias.label="guest changed return";
        return {observed,guest,got,other};
      };
    `, { language:"javascript", execute:{args:[input]}, globals:{supplied}, imports:{fixture:{imported,
      sync(value:any){calls.push(inspect(value));value.alias.label="host changed argument";return syncValue;},
      async later(value:any){calls.push(inspect(value));return asyncValue;}
    }}, report:value=>reports.push(inspect(value)) });
    const outcome=await execution;
    if(outcome.status!=="success") return Response.json({status:outcome.status,error:outcome.error});
    const result=outcome.result as any;
    return Response.json({status:outcome.status,observed:result.observed,
      result:[result.guest,result.got,result.other].map(inspect),calls,reports,
      handleReports:execution.reports.map(inspect),logs:outcome.logs.map(row=>row.args.map(inspect)),
      originals:[input,supplied,imported,syncValue,asyncValue].map(inspect)});
  }
  if (scenario === "argument-wire-reject") {
    let calls=0;
    const outcome=await state.runCode(`
      export default () => {
        const original=JSON.stringify;
        const caught=[];
        for (const malformed of [null, {$:"a",i:0,l:2,v:[["0",1],["1",2]]}, [1], [1,2,3], [1,{$:"q",v:0}]]) {
          JSON.stringify=()=>original(malformed);
          for (const invoke of [()=>sink(1,2),()=>console.log(1,2)]) {
            try {invoke();caught.push(false);} catch(e){caught.push(true);}
          }
        }
        JSON.stringify=original;
        sink(1,2);console.log(1,2);
        return caught;
      };
    `,{language:"javascript",globals:{sink(){calls++;}}});
    return Response.json({status:outcome.status,calls,result:outcome.result,logs:outcome.logs.map(row=>row.args),error:outcome.error});
  }
  if (scenario === "argument-graph") {
    const shared: any = {label:"host"};
    const distinct = {label:"host"};
    const other: any = {shared}; shared.other=other;
    const observations: unknown[] = [];
    let prior: any;
    const inspect = (a:any,b:any,c:any,d:any) => ({
      alias:a===b, distinct:a!==c, cycle:a.other===d && d.shared===a, label:a.label
    });
    const check = (a:any,b:any,c:any,d:any) => {
      observations.push({...inspect(a,b,c,d), fresh:a!==prior});
      prior=a; a.label="host mutated";
      return b.label;
    };
    const outcome=await state.runCode(`
      export default async (a,b,c,d) => {
        const inspect=(a,b,c,d)=>({alias:a===b,distinct:a!==c,cycle:a.other===d && d.shared===a,label:a.label});
        const inputs=inspect(a,b,c,d);
        a.label="guest";
        const s=check(a,b,c,d), t=await later(a,b,c,d);
        console.log(a,b,c,d);
        console.log();
        return {inputs, s,t, guestLabel:b.label, zero:zero(), explicit:explicit(undefined, null)};
      };
    `,{language:"javascript",execute:{args:[shared,shared,distinct,other]},globals:{
      check, async later(a:any,b:any,c:any,d:any){return check(a,b,c,d);},
      zero(...args:any[]){return args.length;},
      explicit(...args:any[]){return [args.length,args[0]===undefined,args[1]===null];}
    }});
    if(outcome.status!=="success") return Response.json({status:outcome.status,error:outcome.error});
    const args=outcome.logs[0]!.args;
    return Response.json({status:outcome.status,result:outcome.result,observations,
      logs:inspect(...args as [any,any,any,any]),emptyLog:outcome.logs[1]!.args.length,original:shared.label});
  }
  if (scenario === "graph-alias") {
    const shared={label:"host"};
    const execution=state.runCode(`
      export default input => {
        const first=input.first;
        input.second.label="guest";
        return {same:first===input.second, first, second:input.second, distinct:{label:"guest"}};
      };
    `,{language:"javascript",execute:{args:[{first:shared,second:shared}]}});
    const outcome=await execution;
    if(outcome.status!=="success") return Response.json({status:outcome.status,error:outcome.error});
    const result=outcome.result as any;
    return Response.json({status:outcome.status,guestSame:result.same,hostSame:result.first===result.second,
      distinct:result.first!==result.distinct,labels:[result.first.label,result.second.label,shared.label]});
  }
  if (scenario.startsWith("graph-wire-reject-")) {
    let calls=0;
    const cases:Record<string,unknown>={
      "unknown-ref":{$:"q",v:0},
      "forward":{$:"o",i:0,v:{later:{$:"q",v:1},payload:{$:"o",i:1,v:{}}}},
      "duplicate":{$:"o",i:0,v:{payload:{$:"o",i:0,v:{}}}},
      "gapped":{$:"o",i:1,v:{}},
      "missing-id":{$:"o",v:{}},
      "negative-ref":{$:"o",i:0,v:{payload:{$:"q",v:-1}}},
      "fractional-ref":{$:"o",i:0,v:{payload:{$:"q",v:0.5}}},
      "large-id":{$:"o",i:4294967295,v:{}},
      "primitive-ref":{$:"o",i:0,v:{first:{$:"u"},second:{$:"q",v:1}}},
      "capability":{$:"o",i:0,v:{payload:{$:"f",v:0}}},
      "map-shape":{$:"m",i:0,v:[[1]]},
      "map-duplicate":{$:"m",i:0,v:[["x",1],["x",2]]},
      "set-duplicate":{$:"s",i:0,v:[{$:"q",v:0},{$:"q",v:0}]},
      "record-shape":{$:"o",i:0,v:[]},
    };
    const wire=cases[scenario.slice("graph-wire-reject-".length)];
    if(!wire) return Response.json({error:"unknown graph wire"},{status:404});
    const outcome=await state.runCode(`
      JSON.stringify=value=>Array.isArray(value)?${JSON.stringify(JSON.stringify([wire]))}:${JSON.stringify(JSON.stringify(wire))};
      export default()=>{try{sink(1);}catch(e){return 42;}return 0;};
    `,{language:"javascript",globals:{sink(){calls++;}}});
    return Response.json({status:outcome.status,calls,error:outcome.error});
  }
  if (scenario === "sparse-array-clone") {
    const make = (label: string) => {
      const value: any = new Array(12);
      value[1] = { label };
      value[3] = undefined;
      value[4] = null;
      value[9] = -0;
      value["01"] = "non-index";
      value["4294967295"] = "non-index-limit";
      Object.defineProperty(value, "__proto__", { value: { label }, enumerable: true });
      Object.defineProperty(value, "hidden", { value: "not enumerable" });
      Object.setPrototypeOf(value, Object.create(Array.prototype, { 0: { value: "inherited", enumerable: true } }));
      return value;
    };
    const inspect = (value: any) => ({
      array: Array.isArray(value), plain: Object.getPrototypeOf(value) === Array.prototype,
      length: value.length, keys: Object.keys(value),
      hole: !Object.hasOwn(value, 0) && !Object.hasOwn(value, 2) && !Object.hasOwn(value, 11),
      label: value[1]?.label, undef: Object.hasOwn(value, 3) && value[3] === undefined,
      nil: Object.hasOwn(value, 4) && value[4] === null, signedZero: Object.is(value[9], -0),
      nonIndex: value["01"], limitKey: value["4294967295"],
      protoData: Object.hasOwn(value, "__proto__") && value.__proto__.label,
      hidden: Object.hasOwn(value, "hidden"), map: Object.hasOwn(value, "map") ? value.map : null,
    });
    const input = make("args"), supplied = make("global"), imported = make("import");
    const syncValue = make("sync"), asyncValue = make("async");
    const calls: unknown[] = [], reports: unknown[] = [];
    const execution = state.runCode(`
      import { imported, sync, later } from "fixture";
      export default async input => {
        const inspect = value => ({
          array: Array.isArray(value), plain: Object.getPrototypeOf(value) === Array.prototype,
          length: value.length, keys: Object.keys(value),
          hole: !Object.hasOwn(value, 0) && !Object.hasOwn(value, 2) && !Object.hasOwn(value, 11),
          label: value[1]?.label, undef: Object.hasOwn(value, 3) && value[3] === undefined,
          nil: Object.hasOwn(value, 4) && value[4] === null, signedZero: Object.is(value[9], -0),
          nonIndex: value["01"], limitKey: value["4294967295"],
          protoData: Object.hasOwn(value, "__proto__") && value.__proto__.label,
          hidden: Object.hasOwn(value, "hidden"), map: Object.hasOwn(value, "map") ? value.map : null
        });
        const observed = [input, supplied, imported].map(inspect);
        const guest = new Array(12);
        guest[1] = {label: "guest"}; guest[3] = undefined; guest[4] = null; guest[9] = -0;
        guest["01"] = "non-index"; guest["4294967295"] = "non-index-limit";
        Object.defineProperty(guest, "__proto__", {value:{label:"guest"},enumerable:true});
        Object.defineProperty(guest, "hidden", {value:"not enumerable"});
        guest.map = "own map property";
        Object.setPrototypeOf(guest, Object.create(Array.prototype, {0:{value:"inherited",enumerable:true}}));
        const got = sync(guest), other = await later(guest);
        observed.push(inspect(got), inspect(other));
        report(guest); console.log(guest);
        input[1].label = "guest changed input"; got[1].label = "guest changed return";
        const sparse = new Array(1000000); sparse[999999] = 7;
        return {observed, guest, got, other, sparse};
      };
    `, { language: "javascript", execute: { args: [input] }, globals: { supplied },
      imports: { fixture: { imported, sync(value: any) {
        calls.push(inspect(value)); value[1].label = "host changed argument"; return syncValue;
      }, async later(value: unknown) { calls.push(inspect(value)); return asyncValue; } } },
      report: value => reports.push(inspect(value)) });
    const outcome = await execution;
    if (outcome.status !== "success") return Response.json(outcome);
    const result = outcome.result as any;
    const sparse = result.sparse;
    return Response.json({status:outcome.status, observed:result.observed,
      result:[result.guest,result.got,result.other].map(inspect),calls,reports,
      handleReports:execution.reports.map(inspect),logs:outcome.logs.map(log=>log.args.map(inspect)),
      originals:[input,supplied,imported,syncValue,asyncValue].map(value=>({
        label:value[1].label, inherited:value[0], hidden:value.hidden, length:value.length
      })),
      sparse:{ array:Array.isArray(sparse), length:sparse.length, keys:Object.keys(sparse), end:sparse[999999] }});
  }
  if (scenario === "sparse-array-compact") {
    const input = new Array(1_000_000);
    input[1] = undefined; input[3] = null; input[999998] = 7;
    const inspect = (value: any) => ({
      length: value.length, keys: Object.keys(value),
      undef: Object.hasOwn(value, 1) && value[1] === undefined,
      nil: Object.hasOwn(value, 3) && value[3] === null, end: value[999998],
      holes: !Object.hasOwn(value, 0) && !Object.hasOwn(value, 999999),
    });
    const execution = state.runCode(`
      export default input => {
        const observed = { length: input.length, keys: Object.keys(input),
          undef: Object.hasOwn(input, 1) && input[1] === undefined,
          nil: Object.hasOwn(input, 3) && input[3] === null, end: input[999998],
          holes: !Object.hasOwn(input, 0) && !Object.hasOwn(input, 999999) };
        input[999998] = 8;
        return {observed, input};
      };
    `, { language:"javascript", execute:{args:[input]}, memoryLimitBytes:512*1024 });
    const outcome=await execution;
    if(outcome.status!=="success") return Response.json(outcome);
    const result=outcome.result as any;
    return Response.json({status:outcome.status,observed:result.observed,result:inspect(result.input),original:inspect(input)});
  }
  if (scenario.startsWith("array-wire-reject-")) {
    let calls = 0;
    const cases: Record<string, unknown> = {
      "bad-length": { $:"a", i:0, l:4294967296, v:[] },
      "missing-length":{ $:"a", i:0, v:[] },
      "bad-entries":{ $:"a", i:0, l:2, v:{} },
      "negative-length": { $:"a", i:0, l:-1, v:[] },
      "fractional-length": { $:"a", i:0, l:1.5, v:[] },
      "duplicate": { $:"a", i:0, l:2, v:[["1",1],["1",2]] },
      "length-property": { $:"a", i:0, l:2, v:[["length",1]] },
      "outside": { $:"a", i:0, l:2, v:[["2",1]] },
      "bad-entry": { $:"a", i:0, l:2, v:[[1,1]] },
      "bad-value": { $:"a", i:0, l:2, v:[["1",{$:"unknown"}]] },
    };
    const wire = cases[scenario.slice("array-wire-reject-".length)];
    if (!wire) return Response.json({error:"unknown array wire"}, {status:404});
    const outcome = await state.runCode(`
      JSON.stringify = value => Array.isArray(value) ? ${JSON.stringify(JSON.stringify([wire]))} : ${JSON.stringify(JSON.stringify(wire))};
      export default () => {
        try { sink(1); } catch (e) { return 42; }
        return 0;
      };
    `, { language:"javascript", globals:{sink(){calls++;}} });
    return Response.json({status:outcome.status,calls,error:outcome.error});
  }
  if (scenario === "record-clone") {
    const make = (label: string) => Object.assign(Object.create(null), {
      label, nested: Object.fromEntries([["__proto__", { label }], ["constructor", "data"], ["toString", 7]]),
      numbers: [-0, NaN, Infinity, -Infinity, 0],
      dates: [new Date(NaN), new Date(0)],
    });
    const describe = (value: any) => ({
      label: value?.label,
      special: value && Object.hasOwn(value.nested, "__proto__") && value.nested.__proto__.label,
      constructor: value?.nested.constructor, toString: value?.nested.toString,
      plain: !!value && Object.getPrototypeOf(value.nested) === Object.prototype,
      numbers: value?.numbers.map((n: number) => Object.is(n, -0) ? "-0" : String(n)),
      dates: value?.dates.map((d: Date) => d instanceof Date ? String(d.getTime()) : "not-date"),
    });
    const input = make("args"), supplied = make("global"), imported = make("import");
    const syncValue = make("sync"), asyncValue = make("async");
    const calls: unknown[] = [], reports: unknown[] = [];
    const execution = state.runCode(`
      import { imported, sync, later } from "fixture";
      export default async input => {
        const inspect = value => ({
          label: value.label, special: Object.hasOwn(value.nested, "__proto__") && value.nested.__proto__.label,
          constructor: value.nested.constructor, toString: value.nested.toString,
          plain: Object.getPrototypeOf(value.nested) === Object.prototype,
          numbers: value.numbers.map(n => Object.is(n, -0) ? "-0" : String(n)),
          dates: value.dates.map(d => d instanceof Date ? String(d.getTime()) : "not-date")
        });
        const observed = [input, supplied, imported].map(inspect);
        const guest = {label: "guest", nested: {["__proto__"]: {label: "guest"}, constructor: "data", toString: 7},
          numbers: [-0, NaN, Infinity, -Infinity, 0], dates: [new Date(NaN), new Date(0)]};
        const got = sync(guest), other = await later(guest);
        observed.push(inspect(got), inspect(other));
        report(guest); console.log(guest);
        if (Object.hasOwn(input.nested, "__proto__")) input.nested.__proto__.label = "mutated";
        return { observed, guest, got, other };
      };
    `, { language: "javascript", execute: { args: [input] }, globals: { supplied },
      imports: { fixture: { imported, sync(value: unknown) {
        calls.push(describe(value)); return syncValue;
      }, async later(value: unknown) { calls.push(describe(value)); return asyncValue; } } },
      report: value => reports.push(describe(value)) });
    const outcome = await execution;
    if (outcome.status !== "success") return Response.json(outcome);
    const result = outcome.result as any;
    return Response.json({ status: outcome.status, observed: result.observed,
      result: [result.guest, result.got, result.other].map(describe), calls, reports,
      handleReports: execution.reports.map(describe), logs: outcome.logs.map(log => log.args.map(describe)),
      originals: [input, supplied, imported, syncValue, asyncValue].map(describe) });
  }
  if (scenario === "binary-clone") {
    const input = new Uint8Array([0, 255, 7]).buffer;
    const supplied = new Uint8Array([31, 32]).buffer;
    const imported = new Uint8Array([41, 42]).buffer;
    const resultBuffer = new Uint8Array([51, 52]).buffer;
    const asyncBuffer = new Uint8Array([61, 62]).buffer;
    const asBytes = (value: unknown) => value instanceof ArrayBuffer ? [...new Uint8Array(value)] : null;
    const calls: unknown[] = [];
    const reports: unknown[] = [];
    const execution = state.runCode(`
      import { imported, sync, later } from "fixture";
      export default async input => {
        new Uint8Array(input)[0] = 9;
        new Uint8Array(supplied)[0] = 8;
        new Uint8Array(imported)[0] = 7;
        const got = sync(input, new ArrayBuffer(0));
        const other = await later(supplied, imported);
        new Uint8Array(got)[0] = 6;
        new Uint8Array(other)[0] = 5;
        report(got); console.log(other);
        return { input, supplied, imported, got, other, empty: new ArrayBuffer(0) };
      };
    `, { language: "javascript", execute: { args: [input] }, globals: { supplied },
      imports: { fixture: { imported, sync(...args: unknown[]) {
        calls.push(args.map(asBytes));
        if (args[0] instanceof ArrayBuffer) new Uint8Array(args[0])[0] = 99;
        return resultBuffer;
      }, async later(...args: unknown[]) {
        calls.push(args.map(asBytes)); return asyncBuffer;
      } } }, report: value => reports.push(asBytes(value)) });
    const outcome = await execution;
    if (outcome.status !== "success") return Response.json(outcome);
    return Response.json({ status: outcome.status,
      result: Object.fromEntries(Object.entries(outcome.result as Record<string, unknown>)
        .map(([key, value]) => [key, asBytes(value)])),
      calls, reports, handleReports: execution.reports.map(asBytes),
      logs: outcome.logs.map(log => log.args.map(asBytes)),
      originals: [input, supplied, imported, resultBuffer, asyncBuffer].map(asBytes) });
  }
  if (scenario === "buffer-slice-clone") {
    const raw = new Uint8Array([99, 2, 3, 88]);
    const slice = Buffer.from(raw.buffer, 1, 2);
    const outcome=await state.runCode(`
      export default (a,b) => {
        a[0]=42;
        return {alias:a===b, offset:a.byteOffset, bytes:[...new Uint8Array(a.buffer)], elements:[...a]};
      };
    `,{language:"javascript",execute:{args:[slice,slice]}});
    return Response.json({status:outcome.status,result:outcome.result,original:[...raw],sourceLength:slice.buffer.byteLength,error:outcome.error});
  }
  if (scenario === "binary-view-wire") {
    let calls=0;
    const valid={$:"t",i:0,t:"Uint16Array",o:0,l:2,v:{$:"r",i:1,v:[1,2,3,4]}};
    const malformed=[
      {...valid,t:"Date"}, {...valid,t:"__proto__"},
      {...valid,o:-1}, {...valid,o:0.5}, {...valid,o:1},
      {...valid,l:-1}, {...valid,l:1.5}, {...valid,l:9007199254740991},
      {...valid,o:4,l:1}, {...valid,t:"DataView",o:3,l:2},
      {...valid,v:{$:"q",v:0}}, {...valid,v:{$:"q",v:1}},
      {...valid,v:{$:"r",i:0,v:[1,2,3,4]}},
      {...valid,v:{$:"r",i:1,v:[1,2,3,256]}}, {...valid,v:{$:"o",i:1,v:{}}}
    ];
    const outcome=await state.runCode(`
      export default () => {
        const original=JSON.stringify, caught=[];
        for (const wire of ${JSON.stringify(malformed)}) {
          JSON.stringify=()=>original([wire]);
          try { sink(1);caught.push(false); } catch(e) {caught.push(true);}
        }
        JSON.stringify=original;
        sink(new Uint16Array([3,5]));
        return caught;
      };
    `,{language:"javascript",globals:{sink(){calls++;}}});
    return Response.json({status:outcome.status,calls,result:outcome.result,error:outcome.error});
  }
  if (scenario === "binary-view-graph") {
    const make = (first:number) => {
      const buffer=new Uint8Array([first,2,3,4,5,6,7,8]).buffer;
      const view=new Uint8Array(buffer,1,5);
      const words=new Uint16Array(buffer,2,2);
      const data=new DataView(buffer,3,3);
      const empty=new Uint8Array(buffer,8,0);
      // The internal slots, not mutable shadow properties, define the view.
      Object.defineProperty(view,"buffer",{value:new ArrayBuffer(99)});
      Object.defineProperty(view,"byteOffset",{value:0});
      Object.defineProperty(view,"length",{value:99});
      return {view, words, data, empty, buffer, alias:view, separate:new Uint8Array([first,2,3,4,5,6,7,8])};
    };
    const calls:unknown[]=[], reports:unknown[]=[];
    const inspect=(v:any)=>({alias:v.view===v.alias, shared:v.view.buffer===v.buffer && v.words.buffer===v.buffer &&
        v.data.buffer===v.buffer && v.empty.buffer===v.buffer, separate:v.separate.buffer!==v.buffer,
      layout:[v.view.byteOffset,v.view.length,v.words.byteOffset,v.words.length,v.data.byteOffset,v.data.byteLength,v.empty.byteOffset,v.empty.length],
      bytes:[...new Uint8Array(v.buffer)], values:[v.view[2],v.data.getUint8(0)]});
    const input=make(11), supplied=make(12), imported=make(13), syncValue=make(14), asyncValue=make(15);
    const execution=state.runCode(`
      import { imported, sync, later } from "fixture";
      export default async input => {
        const inspect=v=>({alias:v.view===v.alias, shared:v.view.buffer===v.buffer && v.words.buffer===v.buffer &&
          v.data.buffer===v.buffer && v.empty.buffer===v.buffer, separate:v.separate.buffer!==v.buffer,
          layout:[v.view.byteOffset,v.view.length,v.words.byteOffset,v.words.length,v.data.byteOffset,v.data.byteLength,v.empty.byteOffset,v.empty.length],
          bytes:[...new Uint8Array(v.buffer)],values:[v.view[2],v.data.getUint8(0)]});
        const observed=[input,supplied,imported].map(inspect);
        const buffer=new Uint8Array([21,2,3,4,5,6,7,8]).buffer;
        const view=new Uint8Array(buffer,1,5), words=new Uint16Array(buffer,2,2), data=new DataView(buffer,3,3),
          empty=new Uint8Array(buffer,8,0);
        const guest={view,words,data,empty,buffer,alias:view,separate:new Uint8Array([21,2,3,4,5,6,7,8])};
        data.setUint8(0,42);
        const got=sync(guest), other=await later(guest);
        observed.push(inspect(got),inspect(other));
        report(guest); console.log(guest);
        input.data.setUint8(0,45); got.view[2]=46;
        // A later clone should also retain an actual view's internal slots when shadowed.
        Object.defineProperty(view,"buffer",{value:new ArrayBuffer(99)});
        Object.defineProperty(view,"byteOffset",{value:0});
        Object.defineProperty(view,"length",{value:99});
        return {observed,guest,got,other};
      };
    `,{language:"javascript",execute:{args:[input]},globals:{supplied},imports:{fixture:{imported,
      sync(value:any){calls.push(inspect(value));value.data.setUint8(0,99);return syncValue;},
      async later(value:any){calls.push(inspect(value));return asyncValue;}
    }},report:value=>reports.push(inspect(value))});
    const outcome=await execution;
    if(outcome.status!=="success") return Response.json({status:outcome.status,error:outcome.error});
    const result=outcome.result as any;
    return Response.json({status:outcome.status,observed:result.observed,result:[result.guest,result.got,result.other].map(inspect),
      calls,reports,handleReports:execution.reports.map(inspect),logs:outcome.logs.map(row=>row.args.map(inspect)),
      originals:[input,supplied,imported,syncValue,asyncValue].map(v=>[...new Uint8Array(v.buffer)])});
  }
  if (scenario === "typed-clone") {
    let calls = 0;
    const backing = new Uint8Array([99, 2, 255, 88]);
    const view = backing.subarray(1, 3);
    Object.defineProperty(view, "constructor", { value: { name: "Date" } });
    const outcome = await state.runCode(`
      export default value => {
        if (!(value instanceof Uint8Array)) throw Error("wrong input kind");
        value[0] = 5;
        Object.defineProperty(value, "constructor", { value: { name: "Date" } });
        const copied = echo(value);
        return { copied, big: new BigInt64Array([-9n, 123456789012345n]),
          floats: new Float64Array([-0, NaN, Infinity, -Infinity]),
          clamped: new Uint8ClampedArray([300, -1, 4]) };
      };
    `, { language: "javascript", execute: { args: [view] },
      globals: { echo(value: unknown) { calls++; return value; } } });
    if (outcome.status !== "success") return Response.json({ ...outcome, calls });
    const { copied, big, floats, clamped } = outcome.result as {
      copied: Uint8Array; big: BigInt64Array; floats: Float64Array; clamped: Uint8ClampedArray;
    };
    return Response.json({ status: outcome.status, calls, backing: [...backing],
      copied: copied instanceof Uint8Array ? [...copied] : null,
      big: big instanceof BigInt64Array ? [...big].map(String) : null,
      floats: floats instanceof Float64Array ? [...floats].map(v => Object.is(v, -0) ? "-0" : String(v)) : null,
      clamped: clamped instanceof Uint8ClampedArray ? [...clamped] : null });
  }
  if (scenario === "typed-wire-reject" || scenario === "binary-wire-reject") {
    let calls = 0;
    // Fixed malformed wire data exercises the receiver without calling a host API.
    const wire = scenario === "typed-wire-reject" ? { $: "t", i: 0, t: "Date", o: 0, l: 1, v: { $: "r", i: 1, v: [1] } } :
      { $: "r", i: 0, v: [256] };
    const outcome = await state.runCode(`
      JSON.stringify = value => Array.isArray(value) ? ${JSON.stringify(JSON.stringify([wire]))} : ${JSON.stringify(JSON.stringify(wire))};
      export default () => {
        try { sink(1); } catch (e) { return 42; }
        return 0;
      };
    `, { language: "javascript", globals: { sink() { calls++; } } });
    // The guest also forged its final export; only rejection/no host call matters.
    return Response.json({ status: outcome.status, calls, error: outcome.error });
  }
  if (scenario !== "clone") return Response.json({ error: "Unknown fixture scenario" }, { status: 404 });

  const args = { list: ["original"], set: new Set(["host"]) };
  const hostAnswer = { list: [10], map: new Map([["size", 42]]), date: new Date("2026-01-02T00:00:00Z"),
    bytes: new Uint8Array([5, 6]), large: 9007199254740993n };
  let argumentWasCloned = false;
  let unbound = false;
  async function bridge(this: unknown, value: string[]) {
    unbound = this === undefined;
    argumentWasCloned = value[0] === "guest";
    value.push("host append");
    return hostAnswer;
  }
  const outcome = await state.runCode(`
    import { bridge } from "fixture";
    export default async (input: { list: string[]; set: Set<string> }) => {
      input.list[0] = "guest";
      input.set.add("guest");
      const received = await bridge(input.list);
      received.list[0] = 20;
      received.bytes[0] = 9;
      return { input, received };
    };
  `, { imports: { fixture: { bridge } }, execute: { args: [args] } });
  if (outcome.status !== "success") return Response.json(outcome);
  const { input, received } = outcome.result as { input: typeof args; received: typeof hostAnswer };
  return Response.json({
    status: outcome.status, argumentWasCloned, unbound, argsUntouched: args.list[0] === "original" &&
      args.set.size === 1, returnUntouched: hostAnswer.list[0] === 10 && hostAnswer.bytes[0] === 5,
    items: input.list, set: input.set instanceof Set ? [...input.set] : null,
    map: received.map instanceof Map ? received.map.get("size") : null,
    date: received.date instanceof Date ? received.date.toISOString() : null,
    bytes: received.bytes instanceof Uint8Array ? [...received.bytes] : null,
    bigint: typeof received.large === "bigint" ? String(received.large) : null,
    returnItems: received.list,
  });
});
