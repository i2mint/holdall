/**
 * The zodal facade: persistence and sharing for a collection held by any
 * zodal `DataProvider` (localStorage, IndexedDB, a folder, HTTP...).
 *
 * An app supplies the provider and its schema; it gets back export/import
 * (with a conflict plan it can show), per-item files and share links, and
 * the zodal operation definitions to put in `defineCollection({operations})`
 * so generated UIs show the buttons. The app still owns the rendering: the
 * conflict dialog, the install card, the toasts.
 */
import { createInMemoryProvider, type DataProvider, type GetListParams, type ProviderCapabilities } from '@zodal/store';
import {
  type DeriveKey,
  type EncryptedFile,
  isSealed,
  type KeyBundle,
  type KeySource,
  resolveKey,
  openEncryptedFile,
  type Sealed,
  seal,
  sealEncryptedFile,
  unseal,
} from './crypto';
import { exportCollection, parseCollection, type ParsedCollection } from './collection';
import { type Envelope, type EnvelopeSpec, unwrap, wrap } from './envelope';
import { HoldallError } from './errors';
import { makeShareLink, readShareLink, type ShareLink, type ShareLinkOptions } from './link';
import { type ImportPlan, planImport, resolveImport, type ResolveOptions } from './merge';

export interface PersistenceOptions<T> extends EnvelopeSpec<T> {
  provider: DataProvider<T>;
  /** Field holding the unique key. Default `'id'`. */
  idField?: string;
  /** Page size used to read the whole collection (providers may cap unpaginated reads). Default 500. */
  pageSize?: number;
  now?: () => Date;
}

export interface ImportReport {
  added: string[];
  overwritten: string[];
  renamed: { from: string; to: string }[];
  skipped: string[];
  identical: string[];
  rejected: { key: string; message: string }[];
  /** Writes the provider refused (quota, validation): the data is still in the file. */
  failed: { key: string; message: string }[];
}

export interface PendingImport<T> {
  plan: ImportPlan<T>;
  rejected: ParsedCollection<T>['rejected'];
}

export function createPersistence<T extends object>(opts: PersistenceOptions<T>) {
  const { provider, idField = 'id', pageSize = 500, now, ...spec } = opts;
  const keyOf = (v: T) => String((v as Record<string, unknown>)[idField]);
  const rekey = (v: T, key: string) => ({ ...v, [idField]: key }) as T;

  // Read every page: some providers (PostgREST, Supabase) silently cap unpaginated reads.
  const all = async () => {
    const out: T[] = [];
    for (let page = 1; ; page++) {
      const { data, total } = await provider.getList({ pagination: { page, pageSize } });
      out.push(...data);
      if (data.length === 0 || data.length < pageSize || out.length >= total) return out;
    }
  };

  // The plan already knows whether a key is held, so no probing read (which would mistake a network error for "absent").
  const write = (value: T, isNew: boolean) => {
    if (provider.upsert) return provider.upsert(value);
    return isNew ? provider.create(value) : provider.update(keyOf(value), value);
  };

  return {
    spec,

    /** Every item, as one collection envelope (ready for `saveJson`). */
    async exportAll(): Promise<Envelope<{ items: Record<string, T> }>> {
      return exportCollection((await all()).map((v) => [keyOf(v), v] as const), spec, { now });
    },

    async exportOne(id: string): Promise<Envelope<T>> {
      return wrap(await provider.getOne(id), spec, { now });
    },

    /** Dry run: parse a file (text or parsed JSON) and compare it with what is held. Pass `equals` to ignore volatile fields. */
    async planImport(raw: unknown, { equals }: { equals?: (a: T, b: T) => boolean } = {}): Promise<PendingImport<T>> {
      const parsed = parseCollection<T>(raw, spec, { keyOf });
      // The store writes by the value's own id, so a file key that disagrees with it would plan one thing and write another.
      const items = parsed.items.filter(([key, value]) => {
        if (keyOf(value) === key) return true;
        parsed.rejected.push({ key, error: new HoldallError('invalid', `Item "${key}" carries ${idField} "${keyOf(value)}"; they must match.`) });
        return false;
      });
      const held = (await all()).map((v) => [keyOf(v), v] as const);
      return { plan: planImport(held, items, { equals }), rejected: parsed.rejected };
    },

    /** Apply a plan. Default policy renames conflicting incoming items with a prefix. */
    async applyImport(pending: PendingImport<T>, resolve: Omit<ResolveOptions<T>, 'rekey'> = {}): Promise<ImportReport> {
      const res = resolveImport(pending.plan, { ...resolve, rekey });
      const report: ImportReport = {
        added: [],
        overwritten: [],
        renamed: [],
        skipped: res.skipped,
        identical: res.identical,
        rejected: pending.rejected.map(({ key, error }) => ({ key, message: error.message })),
        failed: [],
      };
      for (const w of res.writes) {
        try {
          await write(w.value, w.action !== 'overwrite');
        } catch (e) {
          report.failed.push({ key: w.key, message: e instanceof Error ? e.message : String(e) });
          continue;
        }
        if (w.action === 'add') report.added.push(w.key);
        else if (w.action === 'overwrite') report.overwritten.push(w.key);
        else report.renamed.push({ from: w.from as string, to: w.key });
      }
      return report;
    },

    /** A link carrying the item itself. Pass `stripKeys` for params holding local ids (e.g. `['d']`). Check `tier` before offering it. */
    async shareLink(id: string, baseUrl: string | URL, linkOpts?: ShareLinkOptions): Promise<ShareLink> {
      return makeShareLink(wrap(await provider.getOne(id), spec, { now }), baseUrl, linkOpts);
    },

    /**
     * The item a link carries, migrated and validated; `null` if the link carries none.
     * Async so that encrypted links can be read here later without changing callers.
     */
    async readLink(url: string | URL, linkOpts?: Pick<ShareLinkOptions, 'key' | 'part'> & { maxBytes?: number }): Promise<T | null> {
      const raw = readShareLink(url, linkOpts);
      return raw === null ? null : unwrap(raw, spec);
    },
  };
}

export type Persistence<T extends object> = ReturnType<typeof createPersistence<T>>;

/**
 * zodal operation definitions for `defineCollection(schema, {operations})`.
 * Names are stable; wire each to the matching `Persistence` method.
 */
export interface PersistenceOperation {
  name: 'holdall.exportAll' | 'holdall.import' | 'holdall.saveFile' | 'holdall.shareLink';
  label: string;
  scope: 'item' | 'collection';
}

/** A fresh (mutable) array each call, ready for `defineCollection(schema, {operations: persistenceOperations()})`. */
export const persistenceOperations = (): PersistenceOperation[] => [
  { name: 'holdall.exportAll', label: 'Export all', scope: 'collection' },
  { name: 'holdall.import', label: 'Import…', scope: 'collection' },
  { name: 'holdall.saveFile', label: 'Save to file', scope: 'item' },
  { name: 'holdall.shareLink', label: 'Copy share link', scope: 'item' },
];

// ---- encryption at rest ----

/** What an {@link encrypted} provider stores: the id in clear (so the store can address it), the rest sealed. */
export type EncryptedRecord = Record<string, unknown> & { sealed: Sealed };

export interface EncryptedOptions {
  /** The key: a `CryptoKey`, a `KeyHolder` (its `lock()` takes effect at once), or a function returning one. */
  key: KeySource;
  /**
   * What this collection is, bound into every item (e.g. `'diary:note'`). Give one per
   * collection when one key serves several: without it, an item copied from another
   * collection under the same id would decrypt. Default `''`.
   */
  context?: string;
  /**
   * Called for each stored item `getList` cannot read (not sealed, altered, sealed with another
   * key): it is left out of the list. When no item can be read, `getList` throws instead (a wrong
   * key must not look like an empty store). Default: a `console.warn`.
   */
  onUnreadable?: (record: EncryptedRecord, error: unknown) => void;
  /** Field holding the unique key, kept in clear. Default `'id'`. */
  idField?: string;
  /** Page size used to read the whole inner collection. Default 500. */
  pageSize?: number;
}

const itemAad = (context: string, id: string) => JSON.stringify(['holdall:item', context, id]);

/**
 * A `DataProvider<T>` that stores every item sealed (AES-GCM) in `inner`, its id alone in
 * clear: `{[idField]: id, sealed}`. What is stored (the browser's storage, the device, any
 * backup of the inner store) is ciphertext only; a sealed body is bound to its id and
 * `context`, so it cannot be moved to another id or collection. An older version of an item
 * can still be put back unnoticed (no rollback protection). It does not protect against a
 * script running in the page (XSS): such a script can capture the passphrase or the data
 * as the app uses them.
 *
 * Values go through JSON (a `Date` comes back as a string). Items need their id before they
 * are created (it is sealed with them). Deletes do not need the key, so they still work while
 * locked; `updateMany` updates one item at a time, with no rollback.
 *
 * Queries (`filter`, `sort`, `search`, pagination) run on the decrypted items in memory,
 * with zodal's in-memory semantics: no field stays queryable in the store, and each
 * `getList` reads and decrypts the whole collection. Content fields (`getContent`,
 * `setContent`, `getUrl`) and `subscribe` are not offered: they would pass content or
 * events in clear.
 *
 * ```ts
 * const keys = createKeyHolder();
 * keys.unlock(await deriveKey(passphrase, salt));
 * const provider = encrypted<Note>(createLocalStorageProvider(...), { key: keys });
 * ```
 */
export function encrypted<T extends Record<string, any>>(
  inner: DataProvider<EncryptedRecord>,
  { key, context = '', idField = 'id', pageSize = 500, onUnreadable }: EncryptedOptions,
): DataProvider<T> {
  const report =
    onUnreadable ??
    ((record: EncryptedRecord, error: unknown) =>
      console.warn(`holdall: item "${String(record?.[idField])}" cannot be read and is left out:`, error));
  const idOf = (v: Partial<T> | EncryptedRecord): string => {
    const id = (v as Record<string, unknown>)[idField];
    if (id === undefined || id === null || id === '') {
      throw new HoldallError('invalid', `An encrypted item needs its "${idField}" before it is stored (it is sealed with it).`);
    }
    return String(id);
  };
  const sealItem = async (value: T): Promise<EncryptedRecord> => {
    const id = idOf(value);
    return { [idField]: (value as Record<string, unknown>)[idField], sealed: await seal(value, key, { aad: itemAad(context, id) }) } as EncryptedRecord;
  };
  const openItem = async (record: EncryptedRecord, k: KeySource = key): Promise<T> => {
    if (!isSealed(record?.sealed)) throw new HoldallError('bad-payload', `Item "${String(record?.[idField])}" is not sealed.`);
    const id = idOf(record);
    const value = await unseal<T>(record.sealed, k, { aad: itemAad(context, id) });
    if (idOf(value) !== id) throw new HoldallError('decrypt-failed', `Item "${id}" holds another id.`);
    return value;
  };
  const allOpen = async (): Promise<T[]> => {
    const records: EncryptedRecord[] = [];
    for (let page = 1; ; page++) {
      const { data, total } = await inner.getList({ pagination: { page, pageSize } });
      records.push(...data);
      if (data.length === 0 || data.length < pageSize || records.length >= total) break;
    }
    const k = await resolveKey(key); // once: a locked key fails the call, not each item
    const opened = await Promise.allSettled(records.map((r) => openItem(r, k)));
    const items: T[] = [];
    let firstError: unknown;
    opened.forEach((o, i) => {
      if (o.status === 'fulfilled') items.push(o.value);
      else {
        firstError ??= o.reason;
        report(records[i], o.reason);
      }
    });
    if (records.length > 0 && items.length === 0) throw firstError;
    return items;
  };
  const openAt = async (id: string): Promise<T> => {
    const value = await openItem(await inner.getOne(id));
    if (idOf(value) !== String(id)) throw new HoldallError('decrypt-failed', `The store returned another item for "${id}".`);
    return value;
  };
  const update = async (id: string, data: Partial<T>): Promise<T> => {
    const old = await openAt(id);
    const merged = { ...old, ...data, [idField]: (old as Record<string, unknown>)[idField] } as T; // the id keeps its type
    await inner.update(id, await sealItem(merged));
    return merged;
  };

  const provider: DataProvider<T> = {
    async getList(params: GetListParams) {
      return createInMemoryProvider<T>(await allOpen(), { idField }).getList(params);
    },
    getOne: openAt,
    async create(data) {
      await inner.create(await sealItem(data as T));
      return data as T;
    },
    update,
    async updateMany(ids, data) {
      const out: T[] = [];
      for (const id of ids) out.push(await update(id, data));
      return out;
    },
    delete: (id) => inner.delete(id),
    deleteMany: (ids) => inner.deleteMany(ids),
    getCapabilities(): ProviderCapabilities {
      const caps = inner.getCapabilities?.();
      return {
        canCreate: caps?.canCreate ?? true,
        canUpdate: caps?.canUpdate ?? true,
        canDelete: caps?.canDelete ?? true,
        canBulkUpdate: caps?.canUpdate ?? true,
        canBulkDelete: caps?.canBulkDelete ?? true,
        canUpsert: Boolean(inner.upsert),
        serverSort: true, // done here, on the decrypted items
        serverFilter: true,
        serverSearch: true,
        serverPagination: true,
      };
    },
  };
  if (inner.upsert) {
    const innerUpsert = inner.upsert.bind(inner);
    provider.upsert = async (data: T) => {
      await innerUpsert(await sealItem(data));
      return data;
    };
  }
  return provider;
}

/** The whole collection as an encrypted file (pass `kdf` with the salt so a passphrase alone opens it, or the `bundle` of a data key from `createKeyBundle` so the passphrase or the recovery key does). */
export async function exportEncrypted<T extends object>(
  persistence: Persistence<T>,
  { key, kdf, bundle }: { key: KeySource; kdf?: { salt: Uint8Array; iterations?: number }; bundle?: KeyBundle },
): Promise<EncryptedFile> {
  return sealEncryptedFile(await persistence.exportAll(), key, { kdf, bundle });
}

/** Decrypt a file from {@link exportEncrypted} and plan its import (then `persistence.applyImport`). */
export async function importEncrypted<T extends object>(
  persistence: Persistence<T>,
  raw: unknown,
  opts: ({ key: KeySource } | { passphrase: string; deriveKey?: DeriveKey } | { recoveryKey: string }) & { equals?: (a: T, b: T) => boolean },
): Promise<PendingImport<T>> {
  return persistence.planImport(await openEncryptedFile(raw, opts), { equals: opts.equals });
}
