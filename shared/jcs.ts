/** RFC 8785 on already-parsed JSON values (not a parser for untrusted JSON text). */
export class JcsError extends TypeError {}

function quote(text: string): string {
  // In Unicode mode a valid surrogate pair is one supplementary code point.
  if (/[\uD800-\uDFFF]/u.test(text)) throw new JcsError('Unpaired surrogate in JCS string');
  return JSON.stringify(text);
}

export function canonicalize(value: unknown): string {
  const ancestors = new Set<object>();
  function property(obj: object, key: string): string {
    const d = Object.getOwnPropertyDescriptor(obj, key);
    if (!d || !('value' in d)) throw new JcsError('JCS requires data properties, not holes or accessors');
    return encode(d.value);
  }
  function encode(v: unknown): string {
    if (v === null || typeof v === 'boolean') return String(v);
    if (typeof v === 'string') return quote(v);
    if (typeof v === 'number' && Number.isFinite(v)) return JSON.stringify(v);
    if (typeof v !== 'object') throw new JcsError('Not a JSON value');
    if (ancestors.has(v)) throw new JcsError('Cycle in JCS input');
    ancestors.add(v);
    let result: string;
    if (Array.isArray(v)) {
      const entries: string[] = [];
      for (let i = 0; i < v.length; i++) entries.push(property(v, String(i)));
      result = `[${entries.join(',')}]`;
    } else {
      const proto = Object.getPrototypeOf(v);
      if (proto !== null && proto !== Object.prototype) throw new JcsError('Not a JSON object');
      // Emit pairs directly: passing a sorted object through JSON.stringify would
      // re-order integer-like keys numerically. JCS sorts *all* keys by UTF-16.
      result = `{${Object.keys(v).sort().map(k => `${quote(k)}:${property(v, k)}`).join(',')}}`;
    }
    ancestors.delete(v);
    return result;
  }
  return encode(value);
}

/** Standard Web Crypto is shared by the Player and the supported Node runtime. */
export async function sha256Jcs(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalize(value));
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}
