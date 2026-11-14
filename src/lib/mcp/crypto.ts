/**
 * Small Web Crypto helpers shared by the MCP OAuth server and the device bridge.
 *
 * Signed blobs have the shape `<prefix>.<b64url(payloadJson)>.<b64url(hmac)>`,
 * the same self-verifying layout as the v2 connect tokens (connectToken.ts):
 * verification is pure crypto, so it does not depend on KV being consistent
 * across POPs between the write and the read.
 */

const enc = new TextEncoder();
const dec = new TextDecoder();

export function b64url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlDecode(text: string): Uint8Array {
  const bin = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export async function sha256(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(text)));
}

export async function sha256B64url(text: string): Promise<string> {
  return b64url(await sha256(text));
}

export async function sha256Hex(text: string): Promise<string> {
  return Array.from(await sha256(text)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** `bytes` random bytes as base64url. */
export function randomId(bytes = 24): string {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

async function hmacKey(keyMaterial: string): Promise<CryptoKey> {
  // The key is the SHA-256 of the material, so callers can derive independent
  // keys from one secret by suffixing a context string.
  return crypto.subtle.importKey(
    'raw',
    (await sha256(keyMaterial)) as BufferSource,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );
}

/** Sign `payload` as `<prefix>.<payload>.<sig>` with a key derived from `keyMaterial`. */
export async function signBlob(prefix: string, keyMaterial: string, payload: unknown): Promise<string> {
  const json = JSON.stringify(payload);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', await hmacKey(keyMaterial), enc.encode(json)));
  return `${prefix}.${b64url(enc.encode(json))}.${b64url(sig)}`;
}

/** Returns the payload when the prefix and signature are valid, else null. Does not check expiry. */
export async function verifyBlob<T>(prefix: string, keyMaterial: string, token: string): Promise<T | null> {
  try {
    const parts = String(token || '').split('.');
    if (parts.length !== 3 || parts[0] !== prefix) return null;
    const payloadBytes = b64urlDecode(parts[1]);
    const ok = await crypto.subtle.verify(
      'HMAC',
      await hmacKey(keyMaterial),
      b64urlDecode(parts[2]) as BufferSource,
      payloadBytes as BufferSource,
    );
    if (!ok) return null;
    return JSON.parse(dec.decode(payloadBytes)) as T;
  } catch {
    return null;
  }
}

export function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}
