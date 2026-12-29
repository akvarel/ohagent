/** Code Execution §3.5: lossless plain record keys and scalar values. */
export function sandboxRecordPatch(source, replace) {
  const guestReplace = (needle, value) => {
    source = replace(source, needle.replaceAll("\n", "\r\n"), value.replaceAll("\n", "\r\n"));
  };
  guestReplace("if (typeof value === 'number' && !Number.isFinite(value)) return { $: 'n', v: String(value) };",
    "if (typeof value === 'number' && (!Number.isFinite(value) || Object.is(value, -0))) return { $: 'n', v: Object.is(value, -0) ? '-0' : String(value) };");
  // JSON encodes NaN as null, which would otherwise reconstruct the epoch.
  guestReplace("if (value instanceof Date) return { $: 'd', v: value.getTime() };",
    "if (value instanceof Date) { const time = value.getTime(); return { $: 'd', v: Number.isNaN(time) ? 'NaN' : time }; }");
  guestReplace("case 'd': return new Date(node.v);", "case 'd': return new Date(node.v === 'NaN' ? NaN : node.v);");
  // The wire dictionary has no inherited setter. The decoded object is
  // a normal plain record, including an own data property named __proto__.
  guestReplace(`      const out = {};
      for (const key of Object.keys(value)) out[key] = tag(value[key], seen);`,
    `      const out = Object.create(null);
      for (const key of Object.keys(value)) out[key] = tag(value[key], seen);`);
  guestReplace(`        const out = {};
        for (const key of Object.keys(node.v)) out[key] = untag(node.v[key], fns);
        return out;`,
    `        return Object.fromEntries(Object.keys(node.v).map(key => [key, untag(node.v[key], fns)]));`);
  source = replace(source, `    if (typeof value === 'number' && !Number.isFinite(value))
        return { $: 'n', v: String(value) };`,
    `    if (typeof value === 'number' && (!Number.isFinite(value) || Object.is(value, -0)))
        return { $: 'n', v: Object.is(value, -0) ? '-0' : String(value) };`);
  source = replace(source, `        if (value instanceof Date)
            return { $: 'd', v: value.getTime() };`,
    `        if (value instanceof Date) {
            const time = value.getTime();
            return { $: 'd', v: Number.isNaN(time) ? 'NaN' : time };
        }`);
  return replace(source, "return new Date(tagged.v);", "return new Date(tagged.v === 'NaN' ? NaN : tagged.v);");
}
