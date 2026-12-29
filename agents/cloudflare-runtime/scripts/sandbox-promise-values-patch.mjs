/** Code Execution §3.5: native Promise values, not just function returns. */
export function sandboxPromiseValuesPatch(source, replace) {
  source = replace(source,
    "      case 'f': return fns[node.v];",
    "      case 'p':\r\n      case 'f': return fns[node.v];");
  // The host-side table already holds values that cannot be JSON-encoded.
  // A Promise entry is a guest Promise, never the resolved value or a function.
  source = replace(source, "const encodeTree = (value, functions, seen = new Set()) => {",
    `const encodeTree = (value, functions, seen = new Set()) => {
    if (value instanceof Promise) {
        functions.push(value);
        return { $: 'p', v: functions.length - 1 };
    }`);
  // Share the existing pending registry, wake, cancellation and fault fence
  // with function-return promises.
  source = replace(source, `    const deferred = context.newPromise();
    let pending = bridgedPromises.get(context);`, `    return bridgeHostPromise(context, codec, result).handle;
});
const bridgeHostPromise = (context, codec, result) => {
    checkBridgeHeap(context);
    const deferred = context.newPromise();
    let pending = bridgedPromises.get(context);`);
  source = replace(source, `    return deferred.handle;
});
/** A bridge the host`, `    return deferred;
};
/** A bridge the host`);
  // A deferred retains its own handle until settled or torn down. Inserting
  // the promise into the decoder table uses a separately owned reference.
  return replace(source, `        functions.forEach((fn, index) => {
            checkedInputHandle(context, bridgeHostFunction(context, codec, fn)).consume(handle =>
                context.setProp(proxies, String(index), handle));
        });`, `        functions.forEach((value, index) => {
            const proxy = value instanceof Promise
                ? bridgeHostPromise(context, codec, value).handle.dup()
                : bridgeHostFunction(context, codec, value);
            checkedInputHandle(context, proxy).consume(handle =>
                context.setProp(proxies, String(index), handle));
        });`);
}
