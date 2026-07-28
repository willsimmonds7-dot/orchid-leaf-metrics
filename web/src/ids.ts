/**
 * Client-generated identifiers.
 *
 * Every row this app authors gets its primary key here, on the phone, before it
 * has ever seen the network. That is what makes sync idempotent: the server
 * upserts on a key the client already chose, so a retry after a timeout that
 * actually succeeded writes the same row rather than a duplicate. It also means
 * a collision is not a cosmetic problem — two phones drawing the same uuid would
 * have one grower's capture silently overwrite another's.
 *
 * So the source of randomness matters, and this module is explicit about which
 * one it got rather than quietly degrading. `uuidSource()` reports it, and the
 * settings screen can show it, because "this device is generating keys from
 * Math.random" is something a fleet operator should be able to discover before
 * it matters rather than afterwards.
 */

export type UuidSource = 'crypto.randomUUID' | 'crypto.getRandomValues' | 'fallback';

/**
 * Per-process entropy for the fallback path.
 *
 * Mixed with a counter and the clock so that two devices which happen to seed
 * their PRNG identically -- the failure mode that makes a naive Math.random uuid
 * dangerous rather than merely weak -- still diverge. This is a mitigation, not
 * a fix; the fix is a real CSPRNG, which is why the fallback is reported.
 */
const SEED = Math.floor(Math.random() * 0xffffffff);
let counter = 0;

function cryptoObj(): any {
  return typeof globalThis !== 'undefined' ? (globalThis as any).crypto : undefined;
}

export function uuidSource(): UuidSource {
  const c = cryptoObj();
  if (c && typeof c.randomUUID === 'function') return 'crypto.randomUUID';
  if (c && typeof c.getRandomValues === 'function') return 'crypto.getRandomValues';
  return 'fallback';
}

export function newUuid(): string {
  const c = cryptoObj();
  if (c && typeof c.randomUUID === 'function') {
    // Guarded because `randomUUID` is present-but-refusing on some hardened
    // WebViews, which throw outside a secure context. An id is drawn at the
    // shutter, so an exception here does not degrade a key -- it loses the
    // capture. Falling through to a weaker source is strictly better than that,
    // and `uuidSource()` still reports what the device claims to have.
    try {
      return c.randomUUID();
    } catch {
      /* fall through to the byte paths below */
    }
  }

  const bytes = new Uint8Array(16);
  if (c && typeof c.getRandomValues === 'function') {
    c.getRandomValues(bytes);
  } else {
    const t = Date.now();
    const n = counter++;
    for (let i = 0; i < 16; i++) {
      bytes[i] =
        (Math.floor(Math.random() * 256) ^ (SEED >>> (i % 4) * 8) ^ (t >>> (i % 6)) ^ (n >>> (i % 4))) &
        0xff;
    }
  }

  // Version 4 and the RFC 4122 variant. Not decoration: Postgres accepts any
  // 128-bit value in a uuid column, so nothing downstream would reject a
  // malformed one -- it would simply become an identifier that no tool
  // recognises as a uuid, which is discovered years later during a migration.
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;

  const hex: string[] = [];
  for (let i = 0; i < 16; i++) hex.push(bytes[i].toString(16).padStart(2, '0'));
  return (
    hex.slice(0, 4).join('') +
    '-' +
    hex.slice(4, 6).join('') +
    '-' +
    hex.slice(6, 8).join('') +
    '-' +
    hex.slice(8, 10).join('') +
    '-' +
    hex.slice(10, 16).join('')
  );
}
