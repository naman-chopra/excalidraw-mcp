// Deterministic identifiers, seeds, nonces and fractional order keys.

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const BLOCK_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** FNV-1a 32-bit hash — stable positive int from a string. */
export function fnv1a(str: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * Stable Obsidian block id (8 alphanumerics by default) derived from a string.
 * Obsidian block ids are limited to `[A-Za-z0-9-]{1,8}`, so generated text
 * element ids use this shape and never need renaming when notes are wrapped.
 */
export function blockId(source: string, length = 8): string {
  const a = BigInt(fnv1a(source));
  const b = BigInt(fnv1a(`${source}#2`));
  let bits = (a << 32n) | b;
  let out = '';
  const base = BigInt(BLOCK_ALPHABET.length);
  for (let i = 0; i < length; i++) {
    out += BLOCK_ALPHABET[Number(bits % base)];
    bits /= base;
  }
  return out;
}

/** Stable id that avoids `used`; deterministic for a given input + used-set. */
export function uniqueBlockId(source: string, used: Set<string>): string {
  if (!used.has(source) && /^[A-Za-z0-9-]{1,8}$/.test(source)) return source;
  for (let attempt = 0; ; attempt++) {
    const candidate = blockId(attempt === 0 ? source : `${source}:${attempt}`);
    if (!used.has(candidate)) return candidate;
  }
}

/** Excalidraw element id generator for auto ids (short, URL-safe, no block-id constraints). */
export function autoId(prefix: string, n: number): string {
  return `${prefix}${n}`;
}

const ELEMENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** Validate a user-supplied element id. Returns an error message or null. */
export function validateElementId(id: string): string | null {
  if (typeof id !== 'string' || id.length === 0) return 'id must be a non-empty string';
  if (!ELEMENT_ID_RE.test(id)) return `id "${id}" must match [A-Za-z0-9_-]{1,64}`;
  return null;
}

/** Deterministic seed for a given element id (1..2147483646). */
export function seedFor(id: string, salt = 'seed'): number {
  return (fnv1a(`${id}:${salt}`) % 2147483646) + 1;
}

/** Deterministic versionNonce from element id + version. */
export function nonceFor(id: string, version: number): number {
  return (fnv1a(`${id}:nonce:${version}`) % 2147483646) + 1;
}

/** Deterministic 32-bit-ish seed for roughjs from a string. */
export function roughSeed(input: string): number {
  return fnv1a(input) || 1;
}

/**
 * Fractional-index order key for Excalidraw z-order. Valid keys are ascending
 * strings: head letter sets digit count ('a' + 1 digit, 'b' + 2, ...).
 */
export function orderKey(n: number): string {
  let value = Math.max(0, Math.floor(n));
  let digits = 1;
  let capacity = 62;
  while (value >= capacity) {
    value -= capacity;
    digits++;
    capacity *= 62;
  }
  let key = '';
  for (let i = 0; i < digits; i++) {
    key = BASE62[value % 62]! + key;
    value = Math.floor(value / 62);
  }
  return String.fromCharCode('a'.charCodeAt(0) + digits - 1) + key;
}
