/** Standard 0.2.0 §14.4: settle guest-heap failures on input transfer. */
export function sandboxInputPatch(source, replace) {
  const start = source.indexOf("const marshalIn = (context, codec, value) => {");
  const end = source.indexOf("// ── §14.2 module graph", start);
  if (start < 0 || end < 0) throw Error("Unexpected sandbox input boundary");
  source = source.slice(0, start) + `class InputMemoryError extends Error {}
const unwrapInput = (context, result) => {
    try {
        return context.unwrapResult(result);
    }
    catch (error) {
        // Match the native exception read from the pinned QuickJS result.
        if (error.name === 'InternalError' && error.message === OUT_OF_MEMORY)
            throw new InputMemoryError();
        throw error;
    }
};
/** QuickJS 0.32 value constructors expose a raw handle, even for JS_EXCEPTION. */
const checkedInputHandle = (context, handle) => {
    const exception = context.ffi.QTS_ResolveException(context.ctx.value, handle.value);
    if (!exception)
        return handle;
    handle.dispose();
    return unwrapInput(context, { error: context.getMemory(context.rt.value).heapValueHandle(exception) });
};
const marshalIn = (context, codec, value) => {
    const functions = [];
    const json = JSON.stringify(encodeTree(value, functions));
    const tree = checkedInputHandle(context, context.newString(json));
    let proxies, decoded;
    try {
        proxies = checkedInputHandle(context, context.newObject());
        functions.forEach((fn, index) => {
            checkedInputHandle(context, bridgeHostFunction(context, codec, fn)).consume(handle =>
                context.setProp(proxies, String(index), handle));
        });
        decoded = context.callFunction(codec.decode, context.undefined, tree, proxies);
    }
    finally {
        proxies?.dispose();
        tree.dispose();
    }
    // Leave room to inspect the native error after the transfer buffers die.
    return unwrapInput(context, decoded);
};
` + source.slice(end);
  source = replace(source, `    try {
        context.unwrapResult(context.evalCode(lines.join('\\n'), identifier, { type: 'module' })).dispose();
    }
    finally {
        context.unwrapResult(context.evalCode('delete globalThis.' + BINDINGS)).dispose();
    }`, `    // If initialization fails, teardown owns the entire VM. Do not mask
    // the original failure by compiling cleanup code on an exhausted heap.
    unwrapInput(context, context.evalCode(lines.join('\\n'), identifier, { type: 'module' })).dispose();
    unwrapInput(context, context.evalCode('delete globalThis.' + BINDINGS)).dispose();`);
  source = replace(source, `        const argHandles = callArgs.map((arg) => marshalIn(context, codec, arg));
        const called = context.callFunction(value, context.undefined, ...argHandles);
        for (const arg of argHandles)
            arg.dispose();
        value.dispose();`, `        const argHandles = [];
        let called;
        try {
            for (const arg of callArgs)
                argHandles.push(marshalIn(context, codec, arg));
            called = context.callFunction(value, context.undefined, ...argHandles);
        }
        finally {
            for (const arg of argHandles)
                arg.dispose();
            value.dispose();
        }`);
  return replace(source, `            finish,
        });
    }
    finally {`, `            finish,
        });
    }
    catch (error) {
        if (handle.termination.requested)
            return finish('terminated', { error: { name: 'Error', message: handle.termination.reason ?? TERMINATED_BY_CALLER } });
        if (error instanceof InputMemoryError)
            return exhausted();
        if (error instanceof SerializationError)
            return finish('error', { error: { name: error.name, message: error.message, filename } });
        throw error;
    }
    finally {`);
}
