/**
 * Encryption at rest: a key derived from a passphrase, held in memory only, and
 * AES-GCM sealing of JSON values (records in a store, whole export files).
 *
 * WebCrypto only (browsers, Node >= 20), no dependency. Every seal uses a fresh random
 * 12-byte IV, and binds what it seals to a context (`aad`: a record's id, a file's
 * header) so a ciphertext cannot be moved to another record or header unnoticed.
 *
 * ```ts
 * const salt = newSalt();                              // store it beside the data (it is not secret)
 * const keys = createKeyHolder();
 * await keys.unlock(await deriveKey(passphrase, salt));
 * const sealed = await seal({ notes: 'private' }, keys.key, { aad: 'item-1' });
 * keys.lock();                                         // drops the key; `keys.key` now throws
 * ```
 *
 * Envelope encryption (a passphrase you can change, and a recovery key for when you forget it):
 *
 * ```ts
 * const { bundle, recoveryKey, key } = await createKeyBundle(passphrase); // store `bundle`; show `recoveryKey` once
 * keys.unlock(await unlockKeyBundle(bundle, { passphrase }));             // or { recoveryKey }
 * const next = await changePassphrase(bundle, { passphrase }, newPassphrase); // no item is re-encrypted
 * ```
 *
 * The provider wrapper (`encrypted`) is in the zodal facade, `holdall/zodal`.
 */
import { HoldallError } from './errors';
import { fromBase64Url, toBase64Url } from './link';

/** PBKDF2-SHA-256 iterations: OWASP's 2023 figure for this hash. */
export const DEFAULT_PBKDF2_ITERATIONS = 600_000;
/** The most iterations `openEncryptedFile` runs for a file's say-so (the count is read before anything is authenticated), so also the most `sealEncryptedFile` writes. */
export const DEFAULT_MAX_PBKDF2_ITERATIONS = 2_000_000;
const MAX_UINT32 = 2 ** 32 - 1;

const checkIterations = (n: unknown, max = MAX_UINT32): number => {
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > max) {
    throw new HoldallError('invalid', `PBKDF2 iterations must be a whole number from 1 to ${max}, not ${String(n)}.`);
  }
  return n;
};
export const SALT_BYTES = 16;
const IV_BYTES = 12;
const SEALED_VERSION = 1;

const subtle = (): SubtleCrypto => {
  const s = globalThis.crypto?.subtle;
  if (!s) throw new HoldallError('no-crypto', 'This environment has no WebCrypto (crypto.subtle): use a secure context (https or localhost).');
  return s;
};

const utf8 = new TextEncoder();
const fromUtf8 = new TextDecoder('utf-8', { fatal: true });
const bytes = (b: Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(b); // a copy on its own ArrayBuffer

/** A fresh random salt for {@link deriveKey}. Keep it with the data; it is not secret. */
export const newSalt = (): Uint8Array => globalThis.crypto.getRandomValues(new Uint8Array(SALT_BYTES));

export interface KdfParams {
  name: 'PBKDF2';
  hash: 'SHA-256';
  iterations: number;
  /** base64url */
  salt: string;
}

/** How a key is derived from a passphrase: a slot for a memory-hard function (scrypt, Argon2id) in place of PBKDF2. */
export type DeriveKey = (passphrase: string, salt: Uint8Array) => Promise<CryptoKey>;

/**
 * An AES-GCM-256 key from a passphrase (PBKDF2-SHA-256, `iterations` rounds). The key is not
 * extractable: it can encrypt and decrypt, never be read back. Same passphrase and salt, same key.
 */
export async function deriveKey(
  passphrase: string,
  salt: Uint8Array,
  { iterations = DEFAULT_PBKDF2_ITERATIONS }: { iterations?: number } = {},
): Promise<CryptoKey> {
  if (!passphrase) throw new HoldallError('invalid', 'The passphrase is empty.');
  if (salt.length < SALT_BYTES) throw new HoldallError('invalid', `The salt needs at least ${SALT_BYTES} bytes.`);
  checkIterations(iterations);
  const base = await subtle().importKey('raw', utf8.encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  return subtle().deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt: bytes(salt), iterations },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

/** A key held in memory, and the lock that drops it. Hand `() => holder.key` (or the holder) to the wrapper. */
export interface KeyHolder {
  /** The key; throws `HoldallError('locked')` while locked. */
  readonly key: CryptoKey;
  readonly locked: boolean;
  unlock(key: CryptoKey): void;
  /** Forget the key (it stays only where a pending operation already holds it). */
  lock(): void;
}

export function createKeyHolder(): KeyHolder {
  let held: CryptoKey | null = null;
  return {
    get key() {
      if (!held) throw new HoldallError('locked', 'The data is locked: enter the passphrase to unlock it.');
      return held;
    },
    get locked() {
      return held === null;
    },
    unlock(key: CryptoKey) {
      held = key;
    },
    lock() {
      held = null;
    },
  };
}

/** Where a key comes from: the key itself, a holder, or a function (called on every use, so a lock takes effect at once). */
export type KeySource = CryptoKey | KeyHolder | (() => CryptoKey | Promise<CryptoKey>);

export async function resolveKey(source: KeySource): Promise<CryptoKey> {
  if (typeof source === 'function') return source();
  if ('unlock' in source) return source.key;
  return source;
}

/** A sealed JSON value: `{v, iv, ct}`, base64url. */
export interface Sealed {
  v: 1;
  iv: string;
  ct: string;
}

export const isSealed = (x: unknown): x is Sealed =>
  typeof x === 'object' && x !== null && (x as Sealed).v === SEALED_VERSION && typeof (x as Sealed).iv === 'string' && typeof (x as Sealed).ct === 'string';

/** Encrypt `JSON.stringify(value)` with a fresh IV, bound to `aad` (e.g. the record's id). */
export async function seal(value: unknown, key: KeySource, { aad = '' }: { aad?: string } = {}): Promise<Sealed> {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ct = await subtle().encrypt(
    { name: 'AES-GCM', iv, additionalData: utf8.encode(aad) },
    await resolveKey(key),
    utf8.encode(JSON.stringify(value)),
  );
  return { v: SEALED_VERSION, iv: toBase64Url(iv), ct: toBase64Url(new Uint8Array(ct)) };
}

/** The value {@link seal} sealed. `HoldallError('decrypt-failed')` for a wrong key, another `aad`, or altered bytes. */
export async function unseal<T = unknown>(sealed: Sealed, key: KeySource, { aad = '' }: { aad?: string } = {}): Promise<T> {
  if (!isSealed(sealed)) throw new HoldallError('bad-payload', 'This is not sealed data (or a version this code does not read).');
  const k = await resolveKey(key);
  let plain: ArrayBuffer;
  try {
    plain = await subtle().decrypt(
      { name: 'AES-GCM', iv: bytes(fromBase64Url(sealed.iv)), additionalData: utf8.encode(aad) },
      k,
      bytes(fromBase64Url(sealed.ct)),
    );
  } catch (e) {
    throw new HoldallError('decrypt-failed', 'This data cannot be decrypted: wrong passphrase, or it was altered.', e);
  }
  return JSON.parse(fromUtf8.decode(plain)) as T;
}

// ---- envelope encryption: a random data key, wrapped by a passphrase and by a recovery key ----

const BUNDLE_VERSION = 1;
const DATA_KEY_BYTES = 32;
const RECOVERY_KEY_BYTES = 32;
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/**
 * What to store beside the data (it holds no secret): the data key wrapped twice, so the
 * passphrase or the recovery key opens it. `kdf` derives the passphrase's wrapping key.
 */
export interface KeyBundle {
  v: 1;
  /** Random, binds both wrapped copies to this bundle, so a slot cannot be swapped in from another. */
  id: string;
  kdf: KdfParams;
  wrapped: { passphrase: Sealed; recovery: Sealed };
}

export const isKeyBundle = (x: unknown): x is KeyBundle => {
  const b = x as KeyBundle;
  return (
    typeof x === 'object' && x !== null && b.v === BUNDLE_VERSION && typeof b.id === 'string' && typeof b.kdf === 'object' && b.kdf !== null &&
    b.kdf.name === 'PBKDF2' && b.kdf.hash === 'SHA-256' && typeof b.kdf.salt === 'string' &&
    typeof b.wrapped === 'object' && b.wrapped !== null && isSealed(b.wrapped.passphrase) && isSealed(b.wrapped.recovery)
  );
};

/** A recovery key as shown to a person: 32 random bytes in base32, in groups of four (`ABCD-EFGH-…`). Render it as text or a QR code. */
export const formatRecoveryKey = (raw: Uint8Array): string => {
  let bits = 0;
  let acc = 0;
  let out = '';
  for (const byte of raw) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(acc >>> (bits - 5)) & 31];
      bits -= 5;
    }
    acc &= (1 << bits) - 1;
  }
  if (bits > 0) out += BASE32[(acc << (5 - bits)) & 31];
  return out.match(/.{1,4}/g)!.join('-');
};

/** The bytes behind a typed recovery key (case, spaces and dashes ignored). `HoldallError('invalid')` when it is not one. */
export const parseRecoveryKey = (text: string): Uint8Array => {
  const clean = text.toUpperCase().replace(/[\s-]/g, '');
  const out = new Uint8Array(RECOVERY_KEY_BYTES);
  let bits = 0;
  let acc = 0;
  let n = 0;
  for (const ch of clean) {
    const v = BASE32.indexOf(ch);
    if (v < 0 || n >= RECOVERY_KEY_BYTES) throw new HoldallError('invalid', 'This is not a recovery key.');
    acc = (acc << 5) | v;
    bits += 5;
    if (bits >= 8) {
      out[n++] = (acc >>> (bits - 8)) & 255;
      bits -= 8;
      acc &= (1 << bits) - 1;
    }
  }
  if (n !== RECOVERY_KEY_BYTES || acc !== 0) throw new HoldallError('invalid', 'This is not a recovery key.'); // the spare bits must be zero: one text per key
  return out;
};

const wrapAad = (id: string, slot: 'passphrase' | 'recovery') => `holdall-key-bundle:${BUNDLE_VERSION}:${id}:${slot}`;
const aesKey = (raw: Uint8Array, usages: KeyUsage[]) => subtle().importKey('raw', bytes(raw), 'AES-GCM', false, usages);

const passphraseKek = (passphrase: string, kdf: KdfParams, maxIterations?: number) => {
  checkIterations(kdf.iterations, maxIterations);
  return deriveKey(passphrase, fromBase64Url(kdf.salt), { iterations: kdf.iterations });
};

// Which bundle each data key handed out here belongs to. The key is non-extractable, so
// this is the only way to tell, before writing a file, that a `bundle` header will open it.
// One map per process, not per module copy: the CJS build bundles each entry (`holdall`,
// `holdall/zodal`) with its own copy of this module, and a key from one must pass the other.
const BUNDLE_OF_KEY = Symbol.for('holdall.bundleOfKey');
const bundleOfKey: WeakMap<CryptoKey, string> = ((globalThis as Record<symbol, unknown>)[BUNDLE_OF_KEY] ??=
  new WeakMap<CryptoKey, string>()) as WeakMap<CryptoKey, string>;
const bundleKey = async (raw: Uint8Array, id: string) => {
  const key = await aesKey(raw, ['encrypt', 'decrypt']);
  bundleOfKey.set(key, id);
  return key;
};

/** The raw data key, unwrapped (kept inside this module: callers get the non-extractable `CryptoKey`). */
async function unwrapDataKey(
  bundle: KeyBundle,
  how: { passphrase: string } | { recoveryKey: string },
  maxIterations = DEFAULT_MAX_PBKDF2_ITERATIONS,
): Promise<Uint8Array> {
  if (!isKeyBundle(bundle)) throw new HoldallError('bad-payload', 'This is not a key bundle (or a version this code does not read).');
  const [kek, slot] =
    'passphrase' in how
      ? [await passphraseKek(how.passphrase, bundle.kdf, maxIterations), 'passphrase' as const]
      : [await aesKey(parseRecoveryKey(how.recoveryKey), ['encrypt', 'decrypt']), 'recovery' as const];
  const wrapped = await unseal<string>(bundle.wrapped[slot], kek, { aad: wrapAad(bundle.id, slot) });
  const raw = fromBase64Url(wrapped);
  if (raw.length !== DATA_KEY_BYTES) throw new HoldallError('decrypt-failed', 'The wrapped data key has the wrong size.');
  return raw;
}

const wrapSlot = (id: string, raw: Uint8Array, kek: CryptoKey, slot: 'passphrase' | 'recovery') =>
  seal(toBase64Url(raw), kek, { aad: wrapAad(id, slot) });

async function passphraseBundleFor(raw: Uint8Array, passphrase: string, id: string, recovery: Sealed, iterations = DEFAULT_PBKDF2_ITERATIONS): Promise<KeyBundle> {
  const kdf: KdfParams = {
    name: 'PBKDF2',
    hash: 'SHA-256',
    iterations: checkIterations(iterations, DEFAULT_MAX_PBKDF2_ITERATIONS),
    salt: toBase64Url(newSalt()),
  };
  return { v: BUNDLE_VERSION, id, kdf, wrapped: { passphrase: await wrapSlot(id, raw, await passphraseKek(passphrase, kdf), 'passphrase'), recovery } };
}

/**
 * Start envelope encryption: a random AES-GCM-256 data key (seal items with `key`), wrapped
 * by the passphrase and by a fresh recovery key. Store `bundle` beside the data; show
 * `recoveryKey` to the person once, and never store it with the bundle.
 *
 * Changing the passphrase does not rotate the data key: whoever kept the old bundle and
 * knows the old passphrase can still open data sealed with it.
 *
 * Stores written with a key derived straight from a passphrase (`deriveKey`, holdall 0.2.0)
 * keep opening with that key; a bundle is for new stores.
 */
export async function createKeyBundle(
  passphrase: string,
  { iterations }: { iterations?: number } = {},
): Promise<{ bundle: KeyBundle; recoveryKey: string; key: CryptoKey }> {
  if (!passphrase) throw new HoldallError('invalid', 'The passphrase is empty.');
  const raw = globalThis.crypto.getRandomValues(new Uint8Array(DATA_KEY_BYTES));
  const recoveryRaw = globalThis.crypto.getRandomValues(new Uint8Array(RECOVERY_KEY_BYTES));
  const id = toBase64Url(globalThis.crypto.getRandomValues(new Uint8Array(16)));
  const recovery = await wrapSlot(id, raw, await aesKey(recoveryRaw, ['encrypt', 'decrypt']), 'recovery');
  const bundle = await passphraseBundleFor(raw, passphrase, id, recovery, iterations);
  return { bundle, recoveryKey: formatRecoveryKey(recoveryRaw), key: await bundleKey(raw, id) };
}

/** The data key (hand it to `keys.unlock`), from the passphrase or the recovery key. `HoldallError('decrypt-failed')` when it is wrong. */
export async function unlockKeyBundle(
  bundle: KeyBundle,
  how: { passphrase: string } | { recoveryKey: string },
  { maxIterations }: { maxIterations?: number } = {},
): Promise<CryptoKey> {
  return bundleKey(await unwrapDataKey(bundle, how, maxIterations), bundle.id);
}

/**
 * A new bundle under a new passphrase: only the wrapped key changes (a new salt too), so no
 * item is re-encrypted and the recovery key still works. Prove the old passphrase, or, after
 * forgetting it, the recovery key.
 *
 * The recovery slot is copied as it is: without the recovery key nothing can tell whether
 * it still opens, so a damaged slot stays damaged. Proving with the recovery key checks it.
 */
export async function changePassphrase(
  bundle: KeyBundle,
  proof: { passphrase: string } | { recoveryKey: string },
  newPassphrase: string,
  { iterations, maxIterations }: { iterations?: number; maxIterations?: number } = {},
): Promise<KeyBundle> {
  if (!newPassphrase) throw new HoldallError('invalid', 'The new passphrase is empty.');
  const raw = await unwrapDataKey(bundle, proof, maxIterations);
  return passphraseBundleFor(raw, newPassphrase, bundle.id, bundle.wrapped.recovery, iterations);
}

// ---- encrypted files: a clear header, the sealed envelope ----

export const ENCRYPTED_FILE_FORMAT = 'holdall-encrypted';

/** The clear part of an encrypted file: enough to ask for the passphrase and re-derive the key. */
export interface EncryptedFileHeader {
  format: typeof ENCRYPTED_FILE_FORMAT;
  /** The app, kind and schema version of the envelope inside, so a wrong file is refused before asking for a passphrase. */
  app: string;
  kind: string;
  version: number;
  /** How the key was derived; absent when the caller manages keys itself or uses a `bundle`. */
  kdf?: KdfParams;
  /** The wrapped data key, when the file is sealed with a key from {@link createKeyBundle}: the passphrase or the recovery key opens it. */
  bundle?: KeyBundle;
}

export interface EncryptedFile extends EncryptedFileHeader {
  sealed: Sealed;
}

// The bundle's fields in a fixed order, so a re-serialised file (reordered keys, extra fields) still verifies.
const bundleTuple = (b: KeyBundle) => [
  b.v, b.id, b.kdf.name, b.kdf.hash, b.kdf.iterations, b.kdf.salt,
  b.wrapped.passphrase.v, b.wrapped.passphrase.iv, b.wrapped.passphrase.ct,
  b.wrapped.recovery.v, b.wrapped.recovery.iv, b.wrapped.recovery.ct,
];
const normalBundle = (b: KeyBundle): KeyBundle => ({
  v: b.v,
  id: b.id,
  kdf: { name: b.kdf.name, hash: b.kdf.hash, iterations: b.kdf.iterations, salt: b.kdf.salt },
  wrapped: {
    passphrase: { v: b.wrapped.passphrase.v, iv: b.wrapped.passphrase.iv, ct: b.wrapped.passphrase.ct },
    recovery: { v: b.wrapped.recovery.v, iv: b.wrapped.recovery.iv, ct: b.wrapped.recovery.ct },
  },
});

// A file with no `bundle` keeps the exact bytes it had in 0.2.0, so those files still open.
const headerAad = (h: EncryptedFileHeader) =>
  JSON.stringify([
    h.format,
    h.app,
    h.kind,
    h.version,
    h.kdf ? [h.kdf.name, h.kdf.hash, h.kdf.iterations, h.kdf.salt] : null,
    ...(h.bundle ? [bundleTuple(h.bundle)] : []),
  ]);

/**
 * Seal an envelope (e.g. `await persistence.exportAll()`) into an encrypted file: ciphertext
 * plus a clear header (app, kind, version, and `kdf` when given, so `openEncryptedFile` can
 * re-derive the key from a passphrase). The header is authenticated: altering it fails decryption.
 *
 * `kdf` must say how `key` was made: the salt and iterations given to {@link deriveKey} (at most
 * {@link DEFAULT_MAX_PBKDF2_ITERATIONS}, as for a key bundle: a file with more is refused by whoever opens it
 * without raising `maxIterations`).
 * A key from another derivation (another iteration count, a memory-hard function) writes
 * a file a passphrase alone cannot open; leave `kdf` out then, and open it with the key.
 * With a data key from {@link createKeyBundle}, pass its `bundle` instead of `kdf`: the file
 * then opens with the passphrase or the recovery key.
 * The key must be the one `createKeyBundle` or `unlockKeyBundle` returned for that bundle (a
 * copy made by `structuredClone`, e.g. kept in IndexedDB or sent to a worker, is refused: unlock again).
 */
export async function sealEncryptedFile(
  envelope: { app: string; kind: string; version: number },
  key: KeySource,
  { kdf, bundle }: { kdf?: { salt: Uint8Array; iterations?: number }; bundle?: KeyBundle } = {},
): Promise<EncryptedFile> {
  if (kdf && bundle) throw new HoldallError('invalid', 'Give `kdf` or `bundle`, not both.');
  if (bundle && !isKeyBundle(bundle)) throw new HoldallError('bad-payload', 'This is not a key bundle.');
  const iterations = kdf && checkIterations(kdf.iterations ?? DEFAULT_PBKDF2_ITERATIONS, DEFAULT_MAX_PBKDF2_ITERATIONS);
  const resolved = await resolveKey(key); // once: a function source is called once, and a lock between two calls cannot change the answer
  if (bundle && bundleOfKey.get(resolved) !== bundle.id)
    throw new HoldallError(
      'invalid',
      'This key is not the data key of this bundle, so the file would not open with its passphrase or recovery key. ' +
        'Seal with the key from `createKeyBundle` or `unlockKeyBundle` for this bundle, or leave `bundle` out.',
    );
  const header: EncryptedFileHeader = {
    format: ENCRYPTED_FILE_FORMAT,
    app: envelope.app,
    kind: envelope.kind,
    version: envelope.version,
    ...(bundle && { bundle: normalBundle(bundle) }),
    ...(kdf && iterations && { kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations, salt: toBase64Url(kdf.salt) } }),
  };
  return { ...header, sealed: await seal(envelope, resolved, { aad: headerAad(header) }) };
}

export const isEncryptedFile = (x: unknown): x is EncryptedFile =>
  typeof x === 'object' && x !== null && (x as EncryptedFile).format === ENCRYPTED_FILE_FORMAT && isSealed((x as EncryptedFile).sealed);

/**
 * The envelope an encrypted file holds (text or parsed JSON). Give the `key`, or the
 * `passphrase` when the file carries its `kdf` header, or the `passphrase` / `recoveryKey` when it carries a `bundle`. Then hand the result to
 * `parseCollection` / `persistence.planImport` as any export file.
 */
export async function openEncryptedFile(
  raw: unknown,
  opts: ({ key: KeySource } | { passphrase: string; deriveKey?: DeriveKey } | { recoveryKey: string }) & { maxIterations?: number },
): Promise<unknown> {
  let file = raw;
  if (typeof raw === 'string') {
    try {
      file = JSON.parse(raw);
    } catch (e) {
      throw new HoldallError('bad-payload', 'This file is not valid JSON.', e);
    }
  }
  if (!isEncryptedFile(file)) throw new HoldallError('not-an-envelope', 'This is not an encrypted holdall file.');
  let key: KeySource;
  if ('key' in opts) {
    key = opts.key;
  } else if ('recoveryKey' in opts || file.bundle) {
    if (!file.bundle) throw new HoldallError('invalid', 'This file carries no key bundle, so a recovery key cannot open it.');
    if ('deriveKey' in opts && opts.deriveKey) throw new HoldallError('invalid', 'A file with a key bundle is opened with its own derivation: drop `deriveKey`.');
    key = await unlockKeyBundle(file.bundle, 'recoveryKey' in opts ? { recoveryKey: opts.recoveryKey } : { passphrase: opts.passphrase }, {
      maxIterations: opts.maxIterations,
    });
  } else {
    const { kdf } = file;
    if (!kdf || kdf.name !== 'PBKDF2' || kdf.hash !== 'SHA-256' || typeof kdf.salt !== 'string') {
      throw new HoldallError('invalid', 'This file does not say how to derive its key from a passphrase.');
    }
    // read before anything is authenticated: a file may not ask for unbounded work
    checkIterations(kdf.iterations, opts.maxIterations ?? DEFAULT_MAX_PBKDF2_ITERATIONS);
    const salt = fromBase64Url(kdf.salt);
    key = await (opts.deriveKey ? opts.deriveKey(opts.passphrase, salt) : deriveKey(opts.passphrase, salt, { iterations: kdf.iterations }));
  }
  const envelope = await unseal<{ app?: unknown; kind?: unknown; version?: unknown }>(file.sealed, key, { aad: headerAad(file) });
  if (envelope?.app !== file.app || envelope?.kind !== file.kind || envelope?.version !== file.version) {
    throw new HoldallError('invalid', 'The file header does not match the data it holds.');
  }
  return envelope;
}
