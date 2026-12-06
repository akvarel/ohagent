import { z } from "zod";

export const ALGORITHM = "ML-KEM-1024+A256GCM";
const kem = "ML-KEM-1024";
const subtle = () => crypto.subtle as SubtleCrypto & {
  decapsulateBits(algorithm: string, key: CryptoKey, ciphertext: ArrayBuffer): Promise<ArrayBuffer>;
  importKey(format: "pkcs8", keyData: ArrayBuffer, algorithm: string,
    extractable: false, keyUsages: ["decapsulateBits"]): Promise<CryptoKey>;
};

const identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/);
export const jobIdSchema = identifier;
const counter = z.number().int().positive().safe();
export const contextSchema = z.strictObject({
  version: z.literal(1),
  algorithm: z.literal(ALGORITHM),
  instanceId: identifier,
  tenantId: identifier,
  recipientId: identifier,
  keyId: identifier,
  operation: identifier,
  jobId: identifier,
  generation: counter,
  dispatchId: identifier,
  expiresAt: counter,
});
const encoded = z.string().max(6000);
export const envelopeSchema = z.strictObject({
  algorithm: z.literal(ALGORITHM),
  encapsulation: encoded,
  nonce: encoded,
  ciphertext: encoded,
});
export type Context = z.infer<typeof contextSchema>;
export type Envelope = z.infer<typeof envelopeSchema>;

function decode(value: string, min: number, max = min): Uint8Array<ArrayBuffer> {
  if (value.length > Math.ceil(max * 4 / 3) || !/^[A-Za-z0-9_-]+$/.test(value))
    throw new Error("invalid_encoding");
  const content = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
  if (content.length < min || content.length > max ||
    btoa(content).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") !== value)
    throw new Error("invalid_encoding");
  return Uint8Array.from(content, char => char.charCodeAt(0));
}

/** The domain is pinned by the integration, never read from a dispatch. */
export function canonicalAad(domain: string, raw: Context): Uint8Array<ArrayBuffer> {
  const x = contextSchema.parse(raw);
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(domain)) throw new Error("invalid_domain");
  const encoder = new TextEncoder();
  const header = encoder.encode(domain + "\0");
  const fields = [x.version, x.algorithm, x.instanceId, x.tenantId, x.recipientId,
    x.keyId, x.operation, x.jobId, x.generation, x.dispatchId, x.expiresAt]
    .map(value => encoder.encode(String(value)));
  const out = new Uint8Array(header.byteLength + fields.reduce((n, value) => n + 4 + value.length, 0));
  const view = new DataView(out.buffer);
  out.set(header);
  let offset = header.byteLength;
  for (const field of fields) {
    view.setUint32(offset, field.length, false);
    out.set(field, offset + 4);
    offset += 4 + field.length;
  }
  return out;
}

export async function importRecipientKey(pkcs8: ArrayBuffer): Promise<CryptoKey> {
  return subtle().importKey("pkcs8", pkcs8, kem, false, ["decapsulateBits"]);
}

/** Requires a verified, authenticated claim. Encryption does not authenticate the sender. */
export async function openCredential(
  domain: string, context: Context, raw: Envelope, key: CryptoKey,
): Promise<Uint8Array<ArrayBuffer>> {
  let shared: Uint8Array<ArrayBuffer> | undefined;
  try {
    const envelope = envelopeSchema.parse(raw);
    const aad = canonicalAad(domain, context);
    const ciphertext = decode(envelope.ciphertext, 17, 4096 + 16);
    const encapsulation = decode(envelope.encapsulation, 1568);
    const nonce = decode(envelope.nonce, 12);
    shared = new Uint8Array(await subtle().decapsulateBits(kem, key, encapsulation.buffer));
    if (shared.length !== 32) throw new Error("invalid_kem");
    const aes = await crypto.subtle.importKey("raw", shared, "AES-GCM", false, ["decrypt"]);
    return new Uint8Array(await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: nonce, additionalData: aad, tagLength: 128 }, aes, ciphertext,
    ));
  } catch {
    // Includes implicit-rejection KEM outputs, which still require GCM authentication.
    throw new Error("credential_envelope_rejected");
  } finally { shared?.fill(0); }
}
