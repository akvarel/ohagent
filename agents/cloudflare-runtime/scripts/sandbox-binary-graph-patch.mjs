/** Code Execution §3.5: clone binary view layout and backing identity. */
export function sandboxBinaryGraphPatch(source, replace) {
  const guestReplace = (needle, value) => {
    source = replace(source, needle.replaceAll("\n", "\r\n"), value.replaceAll("\n", "\r\n"));
  };
  const getter = (prototype, key) => `Object.getOwnPropertyDescriptor(${prototype}, '${key}').get`;
  const slots = (indent, guest) => [
    "const typedPrototype = Object.getPrototypeOf(Uint8Array.prototype);",
    "const typedKind = Object.getOwnPropertyDescriptor(typedPrototype, Symbol.toStringTag).get;",
    `const typedBuffer = ${getter("typedPrototype","buffer")};`,
    `const typedOffset = ${getter("typedPrototype","byteOffset")};`,
    `const typedLength = ${getter("typedPrototype","length")};`,
    `const dataBuffer = ${getter("DataView.prototype","buffer")};`,
    `const dataOffset = ${getter("DataView.prototype","byteOffset")};`,
    `const dataLength = ${getter("DataView.prototype","byteLength")};`,
    ...(guest ? ["const viewConstructor = DataView;", "const arrayBufferConstructor = ArrayBuffer;", "const isView = ArrayBuffer.isView;"] : [])
  ].map(line => indent + line).join("\n");
  guestReplace("  const typedKind = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), Symbol.toStringTag).get;", slots("  ", true));
  source = replace(source, "const typedKind = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), Symbol.toStringTag).get;", slots("", false));
  guestReplace(`      if (value instanceof ArrayBuffer) return { $: 'r', i, v: Array.from(new binaryBuffer(value)) };
      if (ArrayBuffer.isView(value) && !(value instanceof DataView)) {
        const name = typedKind.call(value);
        if (!typed[name]) throw new TypeError('unsupported typed array');
        return { $: 't', i, t: name, v: Array.from(value, item => Object.is(item, -0) ? '-0' : String(item)) };
      }`, `      if (value instanceof arrayBufferConstructor) return { $: 'r', i, v: Array.from(new binaryBuffer(value)) };
      if (isView(value)) {
        const name = typedKind.call(value);
        if (name === undefined)
          return { $: 't', i, t: 'DataView', o: dataOffset.call(value), l: dataLength.call(value), v: tag(dataBuffer.call(value), seen) };
        if (!typed[name]) throw new TypeError('unsupported typed array');
        return { $: 't', i, t: name, o: typedOffset.call(value), l: typedLength.call(value), v: tag(typedBuffer.call(value), seen) };
      }`);
  source = replace(source, `        if (ArrayBuffer.isView(value) && !(value instanceof DataView)) {
            const name = typedKind.call(value);
            if (!typedConstructors.has(name))
                throw new SerializationError('unsupported typed array');
            return { $: 't', i, t: name, v: Array.from(value, item => Object.is(item, -0) ? '-0' : String(item)) };
        }`, `        if (ArrayBuffer.isView(value)) {
            const name = typedKind.call(value);
            if (name === undefined)
                return { $: 't', i, t: 'DataView', o: dataOffset.call(value), l: dataLength.call(value), v: encodeTree(dataBuffer.call(value), functions, seen) };
            if (!typedConstructors.has(name))
                throw new SerializationError('unsupported typed array');
            const buffer = typedBuffer.call(value), offset = typedOffset.call(value), length = typedLength.call(value);
            // Node Buffer is a non-standard typed subclass and may have an
            // unrelated pooled allocation behind its slice. Retain the old
            // visible-byte-only behavior, never expose its slab implicitly.
            if (name === 'Uint8Array' && globalThis.Buffer?.isBuffer(value)) {
                const copy = new Uint8Array(buffer, offset, length).slice().buffer;
                return { $: 't', i, t: name, o: 0, l: length, v: encodeTree(copy, functions, seen) };
            }
            return { $: 't', i, t: name, o: offset, l: length, v: encodeTree(buffer, functions, seen) };
        }`);
  const decode = (node, ctor, buf, untag, error, indent) => [
    "case 't': {",
    `  const Ctor = ${ctor};`,
    `  if (!Ctor || !Number.isSafeInteger(${node}.o) || ${node}.o < 0 || !Number.isSafeInteger(${node}.l) || ${node}.l < 0 ||`,
    `      !${node}.v || !['r','q'].includes(${node}.v.$)) throw new ${error}('invalid binary view');`,
    "  // Reserve the preorder slot while decoding the backing definition.",
    "  remember(null);",
    `  const buffer = ${untag};`,
    `  if (!(buffer instanceof ${buf})) throw new ${error}('invalid binary view backing');`,
    "  let view;",
    "  try {",
    `    view = new Ctor(buffer, ${node}.o, ${node}.l);`,
    "  } catch {",
    `    throw new ${error}('invalid binary view range');`,
    "  }",
    `  refs[${node}.i] = view;`,
    "  return view;",
    "}",
  ].map(line => indent + line).join("\n");
  guestReplace(`      case 't': {
        const Ctor = typed[node.t];
        if (!Ctor) throw new TypeError('unsupported typed array');
        return remember(new Ctor(node.v.map(item => node.t.startsWith('Big') ? BigInt(item) : Number(item))));
      }`, decode("node", "node.t === 'DataView' ? viewConstructor : typed[node.t]", "arrayBufferConstructor", "untag(node.v, fns, refs)", "TypeError", "      "));
  return replace(source, `        case 't': {
            const name = tagged.t;
            const Ctor = typedConstructors.get(name);
            if (!Ctor || !Array.isArray(tagged.v) || !tagged.v.every(item => typeof item === 'string'))
                throw new SerializationError('invalid typed array');
            try {
                return remember(new Ctor(tagged.v.map(item => name.startsWith('Big') ? BigInt(item) : Number(item))));
            }
            catch {
                throw new SerializationError('invalid typed array elements');
            }
        }`, decode("tagged", "tagged.t === 'DataView' ? DataView : typedConstructors.get(tagged.t)", "ArrayBuffer", "decodeTree(tagged.v, refs)", "SerializationError", "        "));
}
