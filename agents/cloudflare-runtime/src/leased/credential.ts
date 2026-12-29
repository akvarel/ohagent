/** Plaintext header credentials must not become job input or model content.
 * Check decoded JSON strings and property names, not only their wire escape
 * representation. This is literal matching, not an arbitrary exfiltration detector. */
export function containsLiteral(value: unknown, literal: string): boolean {
  if (!literal) return false;
  const pending = [value];
  while (pending.length) {
    const next = pending.pop();
    if (typeof next === "string" && next.includes(literal)) return true;
    if (next && typeof next === "object") {
      for (const [key, item] of Object.entries(next)) {
        if (key.includes(literal)) return true;
        pending.push(item);
      }
    }
  }
  return false;
}

export function headerCredential(bytes: Uint8Array<ArrayBuffer>): string | undefined {
  try {
    const value = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
    return /^[\x21-\x7e]{1,2048}$/.test(value) ? value : undefined;
  } catch { return undefined; }
}
