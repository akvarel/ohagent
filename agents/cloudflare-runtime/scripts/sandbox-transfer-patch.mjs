/** Standard 0.2.0 §14.4: settle guest-heap failures at runCode value transfers. */
export function sandboxTransferPatch(source, replace) {
  const start = source.indexOf("const marshalIn = (context, codec, value) => {");
  const end = source.indexOf("// ── §14.2 module graph", start);
  if (start < 0 || end < 0) throw Error("Unexpected sandbox input boundary");
  source = source.slice(0, start) + `class GuestHeapLimitError extends Error {}
const isGuestHeapFailure = error => error?.name === 'InternalError' && error.message === OUT_OF_MEMORY;
const checkBridgeHeap = context => {
    if (bridgeHeapFailures.has(context))
        throw new GuestHeapLimitError();
};
// Guest getters and mutable intrinsics can enter a second bridge from
// inside the codec. The nested bridge latches heap failure but may return
// undefined to the guest. The outer QuickJS call can then succeed; discard
// its owned result before decoding, publishing or fulfilling anything.
const guardTransfer = (context, result) => {
    if (bridgeHeapFailures.has(context)) {
        (result.error ?? result.value).dispose();
        throw new GuestHeapLimitError();
    }
    return result;
};

const unwrapInput = (context, result) => {
    guardTransfer(context, result);
    try {
        return context.unwrapResult(result);
    }
    catch (error) {
        // Match the native exception read from the pinned QuickJS result.
        if (bridgeHeapFailures.has(context) || isGuestHeapFailure(error))
            throw new GuestHeapLimitError();
        throw error;
    }
};
/** QuickJS 0.32 value constructors expose a raw handle, even for JS_EXCEPTION. */
const checkedInputHandle = (context, handle) => {
    const exception = context.ffi.QTS_ResolveException(context.ctx.value, handle.value);
    if (!exception)
        return guardTransfer(context, { value: handle }).value;
    handle.dispose();
    return unwrapInput(context, { error: context.getMemory(context.rt.value).heapValueHandle(exception) });
};
const marshalIn = (context, codec, value) => {
    checkBridgeHeap(context);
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
  source = replace(source, `const marshalOut = (context, codec, handle) => {
    const encoded = context.callFunction(codec.encode, context.undefined, handle);
    if (encoded.error) {
        const dumped = context.dump(encoded.error);
        encoded.error.dispose();
        throw new SerializationError(dumped.message);
    }
    const json = context.getString(encoded.value);
    encoded.value.dispose();
    return decodeTree(JSON.parse(json));
};`, `const decodeOutput = (context, encoded) => {
    guardTransfer(context, encoded);
    if (encoded.error) {
        let dumped;
        try {
            dumped = context.dump(encoded.error);
        }
        finally {
            encoded.error.dispose();
            checkBridgeHeap(context);
        }
        if (isGuestHeapFailure(dumped))
            throw new GuestHeapLimitError();
        throw new SerializationError(dumped?.message ?? 'Could not serialize guest value');
    }
    const json = encoded.value.consume(value => context.getString(value));
    return decodeTree(JSON.parse(json));
};
// Bridge argument handles are borrowed. Configured export transfer is
// handled at settlement below, where the runtime owns the result handle.
const marshalOut = (context, codec, handle) => {
    checkBridgeHeap(context);
    return decodeOutput(context, context.callFunction(codec.encode, context.undefined, handle));
};`);
  source = replace(source, `    try {
        return finish('success', { result: marshalOut(context, codec, value) });
    }
    finally {
        // A value that cannot cross throws; the handle still has to die or the engine aborts on dispose.
        value.dispose();
    }`, `    let encoded;
    try {
        encoded = context.callFunction(codec.encode, context.undefined, value);
    }
    finally {
        // Release the export value before inspecting an exhausted guest heap.
        value.dispose();
    }
    return finish('success', { result: decodeOutput(context, encoded) });`);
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
        if (error instanceof GuestHeapLimitError)
            return exhausted();
        if (error instanceof SerializationError)
            return finish('error', { error: { name: error.name, message: error.message, filename } });
        throw error;
    }
    finally {`);
}
