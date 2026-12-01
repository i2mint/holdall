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
 * The provider wrapper (`encrypted`) is in the zodal facade, `holdall/zodal`.
 */
import { HoldallError } from './errors';
import { fromBase64Url, toBase64Url } from './link';

/** PBKDF2-SHA-256 iterations: OWASP's 2023 figure for this hash. */
export const DEFAULT_PBKDF2_ITERATIONS = 600_000;
/** The most iterations `openEncryptedFile` runs for a file's say-so (the count is read before anything is authenticated). */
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

// ---- encrypted files: a clear header, the sealed envelope ----

export const ENCRYPTED_FILE_FORMAT = 'holdall-encrypted';

/** The clear part of an encrypted file: enough to ask for the passphrase and re-derive the key. */
export interface EncryptedFileHeader {
  format: typeof ENCRYPTED_FILE_FORMAT;
  /** The app, kind and schema version of the envelope inside, so a wrong file is refused before asking for a passphrase. */
  app: string;
  kind: string;
  version: number;
  /** How the key was derived; absent when the caller manages keys itself. */
  kdf?: KdfParams;
}

export interface EncryptedFile extends EncryptedFileHeader {
  sealed: Sealed;
}

const headerAad = (h: EncryptedFileHeader) =>
  JSON.stringify([h.format, h.app, h.kind, h.version, h.kdf ? [h.kdf.name, h.kdf.hash, h.kdf.iterations, h.kdf.salt] : null]);

/**
 * Seal an envelope (e.g. `await persistence.exportAll()`) into an encrypted file: ciphertext
 * plus a clear header (app, kind, version, and `kdf` when given, so `openEncryptedFile` can
 * re-derive the key from a passphrase). The header is authenticated: altering it fails decryption.
 *
 * `kdf` must say how `key` was made: the salt and iterations given to {@link deriveKey}.
 * A key from another derivation (another iteration count, a memory-hard function) writes
 * a file a passphrase alone cannot open; leave `kdf` out then, and open it with the key.
 */
export async function sealEncryptedFile(
  envelope: { app: string; kind: string; version: number },
  key: KeySource,
  { kdf }: { kdf?: { salt: Uint8Array; iterations?: number } } = {},
): Promise<EncryptedFile> {
  const header: EncryptedFileHeader = {
    format: ENCRYPTED_FILE_FORMAT,
    app: envelope.app,
    kind: envelope.kind,
    version: envelope.version,
    ...(kdf && {
      kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: kdf.iterations ?? DEFAULT_PBKDF2_ITERATIONS, salt: toBase64Url(kdf.salt) },
    }),
  };
  return { ...header, sealed: await seal(envelope, key, { aad: headerAad(header) }) };
}

export const isEncryptedFile = (x: unknown): x is EncryptedFile =>
  typeof x === 'object' && x !== null && (x as EncryptedFile).format === ENCRYPTED_FILE_FORMAT && isSealed((x as EncryptedFile).sealed);

/**
 * The envelope an encrypted file holds (text or parsed JSON). Give the `key`, or the
 * `passphrase` when the file carries its `kdf` header. Then hand the result to
 * `parseCollection` / `persistence.planImport` as any export file.
 */
export async function openEncryptedFile(
  raw: unknown,
  opts: ({ key: KeySource } | { passphrase: string; deriveKey?: DeriveKey }) & { maxIterations?: number },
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
