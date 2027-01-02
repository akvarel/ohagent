/** Code Execution §3.5: identity and cycles within one cloned value graph. */
export function sandboxGraphPatch(source, replace) {
  const guestReplace = (needle, value) => {
    source = replace(source, needle.replaceAll("\n", "\r\n"), value.replaceAll("\n", "\r\n"));
  };
  source = replace(source,
    " * typed array, `m` Map, `s` Set, `a` Array, `o` a plain object.",
    " * typed array, `m` Map, `s` Set, `a` Array, `o` a plain object, `q` a graph backreference.");
  // Number definitions in preorder. Backreferences can name only already
  // registered objects; no arbitrary index allocation or host capabilities.
  guestReplace(`    if (seen.has(value)) throw new TypeError('a self-referencing value cannot cross the sandbox boundary');
    seen.add(value);
    try {`, `    if (seen.has(value)) return { $: 'q', v: seen.get(value) };
    const i = seen.size;
    seen.set(value, i);
    {`);
  guestReplace(`    } finally {
      seen.delete(value);
    }`, "    }");
  // Include identity on every structured-clone object definition, including
  // repeated instances of Date and binary views (not shared backing buffers).
  for (const [needle, value] of [
    ["{ $: 'a', l: value.length, v: Object.keys(value).map(key => [key, tag(value[key], seen)]) }",
      "{ $: 'a', i, l: value.length, v: Object.keys(value).map(key => [key, tag(value[key], seen)]) }"],
    ["{ $: 'm', v: [...value].map(([key, item]) => [tag(key, seen), tag(item, seen)]) }",
      "{ $: 'm', i, v: [...value].map(([key, item]) => [tag(key, seen), tag(item, seen)]) }"],
    ["{ $: 's', v: [...value].map((item) => tag(item, seen)) }",
      "{ $: 's', i, v: [...value].map((item) => tag(item, seen)) }"],
    ["{ $: 'r', v: Array.from(new binaryBuffer(value)) }", "{ $: 'r', i, v: Array.from(new binaryBuffer(value)) }"],
  ]) guestReplace(needle, value);
  // These identical scalar/record expressions occur on both sides.
  for (const [needle,value] of [
    ["{ $: 'd', v: Number.isNaN(time) ? 'NaN' : time }","{ $: 'd', i, v: Number.isNaN(time) ? 'NaN' : time }"],
    ["{ $: 't', t: name, v: Array.from(value, item => Object.is(item, -0) ? '-0' : String(item)) }",
      "{ $: 't', i, t: name, v: Array.from(value, item => Object.is(item, -0) ? '-0' : String(item)) }"],
    ["{ $: 'o', v: out }","{ $: 'o', i, v: out }"],
  ]) {
    // Match exactly two occurrences, not any unintended upstream changes.
    if (source.split(needle).length !== 3) throw Error("Pinned graph patch no longer matches: " + needle);
    source = source.replaceAll(needle,value);
  }
  guestReplace("encode: (value) => JSON.stringify(tag(value, new Set())),",
    "encode: (value) => JSON.stringify(tag(value, new Map())),");
  source = replace(source,"const encodeTree = (value, functions, seen = new Set()) => {",
    "const encodeTree = (value, functions, seen = new Map()) => {");
  source = replace(source,`    if (seen.has(value))
        throw new SerializationError('a self-referencing value cannot cross the sandbox boundary');
    seen.add(value);
    try {`, `    if (seen.has(value))
        return { $: 'q', v: seen.get(value) };
    const i = seen.size;
    seen.set(value, i);
    {`);
  source = replace(source,`    finally {
        seen.delete(value);
    }
};
const decodeTree`, `};
const decodeTree`);
  for (const [needle,value] of [
    ["{ $: 'a', l: value.length, v: Object.keys(value).map(key => [key, encodeTree(value[key], functions, seen)]) }",
      "{ $: 'a', i, l: value.length, v: Object.keys(value).map(key => [key, encodeTree(value[key], functions, seen)]) }"],
    ["$: 'm',\n                v: [...value].map(([key, item]) => [encodeTree(key, functions, seen), encodeTree(item, functions, seen)])",
      "$: 'm', i,\n                v: [...value].map(([key, item]) => [encodeTree(key, functions, seen), encodeTree(item, functions, seen)])"],
    ["{ $: 's', v: [...value].map((item) => encodeTree(item, functions, seen)) }",
      "{ $: 's', i, v: [...value].map((item) => encodeTree(item, functions, seen)) }"],
    ["{ $: 'r', v: Array.from(new Uint8Array(value)) }","{ $: 'r', i, v: Array.from(new Uint8Array(value)) }"],
  ]) source = replace(source,needle,value);

  // Reference tables are per codec invocation. Register each container
  // before filling it so self- and ancestor-references are valid. Atomic
  // objects register their freshly allocated copy after construction.
  guestReplace(`  const untag = (node, fns) => {
    if (node === null || typeof node !== 'object') return node;
    switch (node.$) {`, `  const untag = (node, fns, refs = []) => {
    if (node === null || typeof node !== 'object') return node;
    const remember = value => {
      if (!Number.isInteger(node.i) || node.i !== refs.length) throw new TypeError('invalid graph definition');
      refs.push(value);
      return value;
    };
    switch (node.$) {
      case 'q':
        if (!Number.isInteger(node.v) || node.v < 0 || node.v >= refs.length) throw new TypeError('invalid graph reference');
        return refs[node.v];`);
  guestReplace("case 'd': return new Date(node.v === 'NaN' ? NaN : node.v);",
    "case 'd': return remember(new Date(node.v === 'NaN' ? NaN : node.v));");
  guestReplace("case 'r': return new binaryBuffer(node.v).buffer;",
    "case 'r': return remember(new binaryBuffer(node.v).buffer);");
  guestReplace("return new Ctor(node.v.map(item => node.t.startsWith('Big') ? BigInt(item) : Number(item)));",
    "return remember(new Ctor(node.v.map(item => node.t.startsWith('Big') ? BigInt(item) : Number(item))));");
  guestReplace("        const out = [];\n        out.length = node.l;", "        const out = remember([]);\n        out.length = node.l;");
  guestReplace("value: untag(pair[1], fns), enumerable:", "value: untag(pair[1], fns, refs), enumerable:");

  const containers = (node, decode, error, indent) => [
    "case 'm': {",
    `  if (!Array.isArray(${node}.v)) throw new ${error}('invalid graph map');`,
    "  const out = remember(new Map());",
    `  for (const pair of ${node}.v) {`,
    `    if (!Array.isArray(pair) || pair.length !== 2) throw new ${error}('invalid map entry');`,
    `    const key = ${decode("pair[0]")};`,
    `    if (out.has(key)) throw new ${error}('duplicate map key');`,
    `    out.set(key, ${decode("pair[1]")});`,
    "  }",
    "  return out;",
    "}",
    "case 's': {",
    `  if (!Array.isArray(${node}.v)) throw new ${error}('invalid graph set');`,
    "  const out = remember(new Set());",
    `  for (const item of ${node}.v) {`,
    `    const value = ${decode("item")};`,
    `    if (out.has(value)) throw new ${error}('duplicate set member');`,
    "    out.add(value);",
    "  }",
    "  return out;",
    "}",
    "case 'o': {",
    `  if (!${node}.v || typeof ${node}.v !== 'object' || Array.isArray(${node}.v)) throw new ${error}('invalid graph record');`,
    "  const out = remember({});",
    `  for (const [key, item] of Object.entries(${node}.v))`,
    `    Object.defineProperty(out, key, { value: ${decode("item")}, enumerable: true, writable: true, configurable: true });`,
    "  return out;",
    "}",
  ].map(line => indent + line).join("\n");
  guestReplace(`      case 'm': return new Map(node.v.map(([key, item]) => [untag(key, fns), untag(item, fns)]));
      case 's': return new Set(node.v.map((item) => untag(item, fns)));
      default: {
        return Object.fromEntries(Object.keys(node.v).map(key => [key, untag(node.v[key], fns)]));
      }`, containers("node", x=>`untag(${x}, fns, refs)`,"TypeError","      ") +
    "\n      default: throw new TypeError('unknown marshaling tag');");
  source = replace(source,`const decodeTree = (node) => {
    if (node === null || typeof node !== 'object')
        return node;
    const tagged = node;
    switch (tagged.$) {`, `const decodeTree = (node, refs = []) => {
    if (node === null || typeof node !== 'object')
        return node;
    const tagged = node;
    const remember = value => {
        if (!Number.isInteger(tagged.i) || tagged.i !== refs.length) throw new SerializationError('invalid graph definition');
        refs.push(value);
        return value;
    };
    switch (tagged.$) {
        case 'q':
            if (!Number.isInteger(tagged.v) || tagged.v < 0 || tagged.v >= refs.length) throw new SerializationError('invalid graph reference');
            return refs[tagged.v];`);
  source = replace(source,"return new Date(tagged.v === 'NaN' ? NaN : tagged.v);",
    "return remember(new Date(tagged.v === 'NaN' ? NaN : tagged.v));");
  source = replace(source,"return new Uint8Array(tagged.v).buffer;",
    "return remember(new Uint8Array(tagged.v).buffer);");
  source = replace(source,"return new Ctor(tagged.v.map(item => name.startsWith('Big') ? BigInt(item) : Number(item)));",
    "return remember(new Ctor(tagged.v.map(item => name.startsWith('Big') ? BigInt(item) : Number(item))));");
  source = replace(source,"            const out = [];\n            out.length = tagged.l;",
    "            const out = remember([]);\n            out.length = tagged.l;");
  source = replace(source,"value: decodeTree(pair[1]), enumerable:", "value: decodeTree(pair[1], refs), enumerable:");
  return replace(source,`        case 'm':
            return new Map(tagged.v.map(([key, item]) => [decodeTree(key), decodeTree(item)]));
        case 's':
            return new Set(tagged.v.map(decodeTree));
        case 'o':
            return Object.fromEntries(Object.entries(tagged.v).map(([key, item]) => [key, decodeTree(item)]));`,
    containers("tagged",x=>`decodeTree(${x}, refs)`,"SerializationError","        "));
}
