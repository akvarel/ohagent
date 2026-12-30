/** Code Execution §3.5: a single clone graph for each call's argument slots. */
export function sandboxArgumentGraphPatch(source, replace) {
  source = replace(source,
    "encode: (value) => JSON.stringify(tag(value, new Map())),",
    `encode: (value) => JSON.stringify(tag(value, new Map())),
    encodeArgs: (...values) => {
      const seen = new Map();
      return JSON.stringify(values.map(value => tag(value, seen)));
    },`.replaceAll("\n", "\r\n"));
  source = replace(source,
    "    const decode = context.getProp(kit, 'decode');\n    kit.dispose();\n    return { encode, decode };",
    "    const decode = context.getProp(kit, 'decode');\n    const encodeArgs = context.getProp(kit, 'encodeArgs');\n    kit.dispose();\n    return { encode, decode, encodeArgs };");
  source = replace(source, "const decodeOutput = (context, encoded) => {",
    "const decodeOutput = (context, encoded, decode = decodeTree) => {");
  source = replace(source, "return decodeTree(JSON.parse(json));", "return decode(JSON.parse(json));");
  source = replace(source, `const marshalOut = (context, codec, handle) => {
    checkBridgeHeap(context);
    return decodeOutput(context, context.callFunction(codec.encode, context.undefined, handle));
};`, `const marshalOutArgs = (context, codec, handles) => {
    checkBridgeHeap(context);
    return decodeOutput(context, context.callFunction(codec.encodeArgs, context.undefined, ...handles), wire => {
        if (!Array.isArray(wire) || wire.length !== handles.length)
            throw new SerializationError('invalid marshaled argument list');
        const refs = [];
        return wire.map(value => decodeTree(value, refs));
    });
};`);
  source = replace(source, "args = argHandles.map(arg => marshalOut(context, codec, arg));",
    "args = marshalOutArgs(context, codec, argHandles);");
  source = replace(source, "codec?.decode.dispose();", "codec?.decode.dispose();\n        codec?.encodeArgs.dispose();");
  // A dense host snapshot preserves the existing iteration behavior for
  // sparse argument lists. The decoded wrapper owns its roots during handle
  // extraction; the retained handles are released even if extraction fails.
  return replace(source, `        const argHandles = [];
        let called;
        try {
            for (const arg of callArgs)
                argHandles.push(marshalIn(context, codec, arg));
            called = context.callFunction(value, context.undefined, ...argHandles);`, `        const argHandles = [];
        let called;
        try {
            if (callArgs.length) {
                const args = Array.from(callArgs);
                const list = marshalIn(context, codec, args);
                try {
                    for (let i = 0; i < args.length; i++)
                        argHandles.push(checkedInputHandle(context, context.getProp(list, String(i))));
                }
                finally {
                    list.dispose();
                }
            }
            called = context.callFunction(value, context.undefined, ...argHandles);`);
}
