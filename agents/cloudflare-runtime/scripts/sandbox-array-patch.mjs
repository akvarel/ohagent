/** Code Execution §3.5: clone array shape, including holes and own data keys. */
export function sandboxArrayPatch(source, replace) {
  const guestReplace = (needle, value) => {
    source = replace(source, needle.replaceAll("\n", "\r\n"), value.replaceAll("\n", "\r\n"));
  };
  // Encode only enumerable own keys, not a length-proportional dense list.
  // JSON.stringify on the old mapped array turned holes into null, copied
  // inherited indices, lost named properties, and invoked a value's own map.
  guestReplace("if (Array.isArray(value)) return { $: 'a', v: value.map((item) => tag(item, seen)) };",
    "if (Array.isArray(value)) return { $: 'a', l: value.length, v: Object.keys(value).map(key => [key, tag(value[key], seen)]) };");
  // The receiving engine must never accept impossible array shapes, even
  // when the guest has modified its JSON encoder. Define own properties
  // rather than triggering inherited setters such as __proto__.
  const decoder = (node, decode, error, indent) => [
    `if (!Number.isInteger(${node}.l) || ${node}.l < 0 || ${node}.l > 4294967295 || !Array.isArray(${node}.v))`,
    `    throw new ${error}('invalid array length or entries');`,
    "const out = [];",
    `out.length = ${node}.l;`,
    "const seen = new Set();",
    `for (const pair of ${node}.v) {`,
    `    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string') throw new ${error}('invalid array entry');`,
    "    const key = pair[0];",
    "    const index = Number(key);",
    "    const isIndex = Number.isInteger(index) && index >= 0 && index < 4294967295 && String(index) === key;",
    `    if (key === 'length' || seen.has(key) || (isIndex && index >= ${node}.l)) throw new ${error}('invalid array key');`,
    "    seen.add(key);",
    `    Object.defineProperty(out, key, { value: ${decode}, enumerable: true, writable: true, configurable: true });`,
    "}",
    "return out;",
  ].map(line => indent + line).join("\n");
  guestReplace("case 'a': return node.v.map((item) => untag(item, fns));",
    "case 'a': {\n" + decoder("node", "untag(pair[1], fns)", "TypeError", "        ") + "\n      }");
  source = replace(source, `        if (Array.isArray(value))
            return { $: 'a', v: value.map((item) => encodeTree(item, functions, seen)) };`,
    `        if (Array.isArray(value))
            return { $: 'a', l: value.length, v: Object.keys(value).map(key => [key, encodeTree(value[key], functions, seen)]) };`);
  return replace(source, `        case 'a':
            return tagged.v.map(decodeTree);`,
    "        case 'a': {\n" + decoder("tagged", "decodeTree(pair[1])", "SerializationError", "            ") + "\n        }");
}
