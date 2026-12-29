/** Code Execution §3.5: copy binary values, without dynamic host constructor lookup. */
export function sandboxBinaryPatch(source, replace) {
  // The pinned package's embedded guest program uses CRLF, unlike its host code.
  const guestReplace = (needle, value) => {
    source = replace(source, needle.replaceAll("\n", "\r\n"), value.replaceAll("\n", "\r\n"));
  };
  const names = "['Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array', 'Float16Array']";
  // Snapshot this allowlist before executing the guest. Some engines do not
  // implement every optional typed array kind.
  guestReplace("const CODEC_SOURCE = \`(() => {\n  const tag", `const CODEC_SOURCE = \`(() => {
  const typed = Object.create(null);
  for (const name of ${names}) {
    if (typeof globalThis[name] === 'function') typed[name] = globalThis[name];
  }
  const typedKind = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), Symbol.toStringTag).get;
  const binaryBuffer = Uint8Array;
  const tag`);
  guestReplace(
    `      if (ArrayBuffer.isView(value) && !(value instanceof DataView)) {
        return { $: 't', t: value.constructor.name, v: [...value].map(String) };
      }`,
    `      if (value instanceof ArrayBuffer) return { $: 'r', v: Array.from(new binaryBuffer(value)) };
      if (ArrayBuffer.isView(value) && !(value instanceof DataView)) {
        const name = typedKind.call(value);
        if (!typed[name]) throw new TypeError('unsupported typed array');
        return { $: 't', t: name, v: Array.from(value, item => Object.is(item, -0) ? '-0' : String(item)) };
      }`);
  guestReplace(
    "      case 't': return new globalThis[node.t](node.v.map((item) => (node.t.startsWith('Big') ? BigInt(item) : Number(item))));",
    `      case 'r': return new binaryBuffer(node.v).buffer;
      case 't': {
        const Ctor = typed[node.t];
        if (!Ctor) throw new TypeError('unsupported typed array');
        return new Ctor(node.v.map(item => node.t.startsWith('Big') ? BigInt(item) : Number(item)));
      }`);
  source = replace(source, "const encodeTree = (value, functions, seen = new Set()) => {", `// Guest wire data never determines an arbitrary host constructor.
const typedConstructors = new Map(${names}
    .filter(name => typeof globalThis[name] === 'function')
    .map(name => [name, globalThis[name]]));
const typedKind = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), Symbol.toStringTag).get;
const encodeTree = (value, functions, seen = new Set()) => {`);
  source = replace(source, `        if (ArrayBuffer.isView(value) && !(value instanceof DataView)) {
            return { $: 't', t: value.constructor.name, v: Array.from(value, String) };
        }`, `        if (value instanceof ArrayBuffer)
            return { $: 'r', v: Array.from(new Uint8Array(value)) };
        if (ArrayBuffer.isView(value) && !(value instanceof DataView)) {
            const name = typedKind.call(value);
            if (!typedConstructors.has(name))
                throw new SerializationError('unsupported typed array');
            return { $: 't', t: name, v: Array.from(value, item => Object.is(item, -0) ? '-0' : String(item)) };
        }`);
  return replace(source, `        case 't': {
            const name = tagged.t;
            const Ctor = globalThis[name];
            return new Ctor(tagged.v.map((item) => (name.startsWith('Big') ? BigInt(item) : Number(item))));
        }`, `        case 'r':
            if (!Array.isArray(tagged.v) || !tagged.v.every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255))
                throw new SerializationError('invalid ArrayBuffer bytes');
            return new Uint8Array(tagged.v).buffer;
        case 't': {
            const name = tagged.t;
            const Ctor = typedConstructors.get(name);
            if (!Ctor || !Array.isArray(tagged.v) || !tagged.v.every(item => typeof item === 'string'))
                throw new SerializationError('invalid typed array');
            try {
                return new Ctor(tagged.v.map(item => name.startsWith('Big') ? BigInt(item) : Number(item)));
            }
            catch {
                throw new SerializationError('invalid typed array elements');
            }
        }`);
}
