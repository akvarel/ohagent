// Code Execution §6.1. Install in the guest codec's lexical scope so the
// view constructors and intrinsic accessors are the guest's own. Do not
// round-trip through the host, create capabilities or expose the wire codec.
export function sandboxLocalClonePatch(source, replace) {
  const marker = "  const tag = (value, seen) => {";
  return replace(source, marker, `  const cloneDate = Date.prototype.getTime;
  const cloneMap = Map.prototype.entries;
  const cloneSet = Set.prototype.values;
  const regexSource = Object.getOwnPropertyDescriptor(RegExp.prototype, 'source').get;
  const regexFlags = Object.getOwnPropertyDescriptor(RegExp.prototype, 'flags').get;
  const failClone = () => {
    const error = new Error('Value cannot be cloned');
    error.name = 'DataCloneError';
    throw error;
  };
  Object.defineProperty(globalThis, 'structuredClone', {
    configurable: true, writable: true,
    value: ({ structuredClone(input, options = undefined) {
      if (!arguments.length) throw new TypeError('Expected a value');
      // This VM supports copying, not transferring or detaching ownership.
      const transfer = options?.transfer;
      if (transfer !== undefined) for (const item of transfer) failClone();
      const seen = new Map();
      const copy = value => {
        if (typeof value === 'function' || typeof value === 'symbol') return failClone();
        if (value === null || typeof value !== 'object') return value;
        if (seen.has(value)) return seen.get(value);
        if (value instanceof Promise || value instanceof WeakMap || value instanceof WeakSet ||
            (typeof WeakRef === 'function' && value instanceof WeakRef) ||
            (typeof FinalizationRegistry === 'function' && value instanceof FinalizationRegistry)) return failClone();
        let out;
        if (value instanceof arrayBufferConstructor) {
          const bytes = new binaryBuffer(value);
          out = new binaryBuffer(bytes).buffer;
        } else if (isView(value)) {
          const kind = typedKind.call(value);
          if (kind === undefined)
            out = new viewConstructor(copy(dataBuffer.call(value)), dataOffset.call(value), dataLength.call(value));
          else {
            const Ctor = typed[kind];
            if (!Ctor) return failClone();
            out = new Ctor(copy(typedBuffer.call(value)), typedOffset.call(value), typedLength.call(value));
          }
        } else if (value instanceof Date) out = new Date(cloneDate.call(value));
        else if (value instanceof RegExp) out = new RegExp(regexSource.call(value), regexFlags.call(value));
        else if (value instanceof Map) {
          out = new Map();
          seen.set(value, out);
          for (const [key, entry] of cloneMap.call(value)) out.set(copy(key), copy(entry));
        } else if (value instanceof Set) {
          out = new Set();
          seen.set(value, out);
          for (const entry of cloneSet.call(value)) out.add(copy(entry));
        } else if (value instanceof Error) {
          const Ctor = [TypeError, RangeError, ReferenceError, SyntaxError, URIError, EvalError]
            .find(type => type.name === value.name) || Error;
          out = new Ctor(value.message);
          seen.set(value, out);
          if (Object.hasOwn(value, 'cause'))
            Object.defineProperty(out, 'cause', { value: copy(value.cause), writable: true, configurable: true });
        } else {
          out = Array.isArray(value) ? new Array(value.length) : {};
          seen.set(value, out);
          for (const key of Object.keys(value)) {
            if (!Object.hasOwn(value, key)) continue;
            Object.defineProperty(out, key, {
              value: copy(value[key]), enumerable: true, writable: true, configurable: true,
            });
          }
        }
        seen.set(value, out);
        return out;
      };
      return copy(input);
    } }).structuredClone,
  });
` + marker);
}
