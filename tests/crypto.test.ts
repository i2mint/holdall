import { createInMemoryProvider } from '@zodal/store';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  DEFAULT_PBKDF2_ITERATIONS,
  changePassphrase,
  createKeyBundle,
  createKeyHolder,
  formatRecoveryKey,
  parseRecoveryKey,
  unlockKeyBundle,
  deriveKey,
  isHoldallError,
  newSalt,
  openEncryptedFile,
  seal,
  sealEncryptedFile,
  unseal,
} from '../src/index';
import { createPersistence, encrypted, type EncryptedRecord, exportEncrypted, importEncrypted } from '../src/zodal';

// Few PBKDF2 rounds keep the tests fast; the default is DEFAULT_PBKDF2_ITERATIONS.
const ITERATIONS = 1_000;
const SECRET = 'my diary says the treasure is under the oak';

type Note = { id: string; title: string; body: string };
const schema = z.object({ id: z.string(), title: z.string(), body: z.string() });
const notes: Note[] = [
  { id: 'a', title: 'Alpha', body: SECRET },
  { id: 'b', title: 'Beta', body: 'groceries' },
  { id: 'c', title: 'Gamma', body: 'the oak again' },
];

const rejects = async (p: Promise<unknown>, code: string) => {
  const e = await p.then(
    () => null,
    (err) => err,
  );
  expect(isHoldallError(e, code as never), String(e)).toBe(true);
};

async function setup() {
  const salt = newSalt();
  const key = await deriveKey('correct horse', salt, { iterations: ITERATIONS });
  const inner = createInMemoryProvider<EncryptedRecord>([]);
  const store = encrypted<Note>(inner, { key });
  for (const n of notes) await store.create(n);
  return { salt, key, inner, store };
}

describe('deriveKey and seal', () => {
  it('derives the same key from the same passphrase and salt, another from another', async () => {
    const salt = newSalt();
    const k1 = await deriveKey('pass', salt, { iterations: ITERATIONS });
    const k2 = await deriveKey('pass', salt, { iterations: ITERATIONS });
    const other = await deriveKey('pass', newSalt(), { iterations: ITERATIONS });
    const sealed = await seal({ x: 1 }, k1);
    expect(await unseal(sealed, k2)).toEqual({ x: 1 });
    await rejects(unseal(sealed, other), 'decrypt-failed');
    expect(k1.extractable).toBe(false);
  });

  it('uses a fresh IV each time and binds the context', async () => {
    const key = await deriveKey('pass', newSalt(), { iterations: ITERATIONS });
    const s1 = await seal('same', key, { aad: 'a' });
    const s2 = await seal('same', key, { aad: 'a' });
    expect(s1.iv).not.toBe(s2.iv);
    expect(s1.ct).not.toBe(s2.ct);
    await rejects(unseal(s1, key, { aad: 'b' }), 'decrypt-failed');
    const flipped = { ...s1, ct: (s1.ct[0] === 'A' ? 'B' : 'A') + s1.ct.slice(1) };
    await rejects(unseal(flipped, key, { aad: 'a' }), 'decrypt-failed');
  });

  it('refuses an empty passphrase and a short salt', async () => {
    await rejects(deriveKey('', newSalt()), 'invalid');
    await rejects(deriveKey('pass', new Uint8Array(8)), 'invalid');
  });
});

describe('encrypted provider', () => {
  it('stores nothing readable: the stored bytes hold no fixture text', async () => {
    const { inner } = await setup();
    const stored = JSON.stringify((await inner.getList({})).data);
    for (const n of notes) {
      expect(stored).not.toContain(n.title);
      expect(stored).not.toContain(n.body);
    }
    expect(stored).not.toContain('oak');
    expect(stored).toContain('"id":"a"'); // ids alone stay in clear
  });

  it('reads, updates, upserts and deletes as a plain provider', async () => {
    const { store } = await setup();
    expect(await store.getOne('a')).toEqual(notes[0]);
    expect(await store.update('b', { body: 'eggs' })).toEqual({ id: 'b', title: 'Beta', body: 'eggs' });
    expect((await store.getOne('b')).body).toBe('eggs');
    await store.delete('c');
    expect((await store.getList({})).total).toBe(2);
    expect(await store.updateMany(['a', 'b'], { title: 'T' })).toHaveLength(2);
    await store.upsert!({ id: 'e', title: 'E', body: 'new' });
    expect((await store.getOne('e')).body).toBe('new');
  });

  it('filters, searches, sorts and pages on the decrypted items', async () => {
    const { store } = await setup();
    const found = await store.getList({ search: 'oak' });
    expect(found.data.map((n) => n.id).sort()).toEqual(['a', 'c']);
    const sorted = await store.getList({ sort: [{ id: 'title', desc: true }], pagination: { page: 1, pageSize: 2 } });
    expect(sorted.data.map((n) => n.title)).toEqual(['Gamma', 'Beta']);
    expect(sorted.total).toBe(3);
  });

  it('lock() takes effect at once, and unlock restores access', async () => {
    const { key, inner } = await setup();
    const keys = createKeyHolder();
    keys.unlock(key);
    const store = encrypted<Note>(inner, { key: keys });
    expect((await store.getOne('a')).body).toBe(SECRET);
    keys.lock();
    expect(keys.locked).toBe(true);
    await rejects(store.getOne('a'), 'locked');
    await rejects(store.create({ id: 'd', title: 'D', body: 'd' }), 'locked');
    keys.unlock(key);
    expect((await store.getOne('a')).body).toBe(SECRET);
  });

  it('refuses a wrong key, a record moved to another id, and an item with no id', async () => {
    const { inner } = await setup();
    const wrong = encrypted<Note>(inner, { key: await deriveKey('wrong', newSalt(), { iterations: ITERATIONS }) });
    await rejects(wrong.getOne('a'), 'decrypt-failed');

    const { key } = await setup();
    const swapped = createInMemoryProvider<EncryptedRecord>([]);
    const honest = encrypted<Note>(swapped, { key });
    await honest.create(notes[0]);
    const sealedA = (await swapped.getOne('a')).sealed;
    await swapped.create({ id: 'z', sealed: sealedA }); // a's body copied under id z
    await rejects(honest.getOne('z'), 'decrypt-failed');

    await rejects(honest.create({ title: 'no id', body: '' } as unknown as Note), 'invalid');
  });

  it('offers no content or subscription methods that would pass data in clear', async () => {
    const { store } = await setup();
    expect(store.getContent).toBeUndefined();
    expect(store.setContent).toBeUndefined();
    expect(store.subscribe).toBeUndefined();
    expect(store.getCapabilities?.()).toMatchObject({ serverFilter: true, serverSearch: true, canUpsert: true });
  });
});

describe('encrypted export files', () => {
  const persistenceOver = (store: ReturnType<typeof encrypted<Note>>) =>
    createPersistence<Note>({ provider: store, app: 'diary', kind: 'note', version: 2, schema, now: () => new Date(0) });

  it('round-trips through a passphrase, with a clear header and no clear text', async () => {
    const { salt, key, store } = await setup();
    const file = await exportEncrypted(persistenceOver(store), { key, kdf: { salt, iterations: ITERATIONS } });
    const text = JSON.stringify(file);
    expect(text).not.toContain('oak');
    expect(text).not.toContain('Alpha');
    expect(file).toMatchObject({ format: 'holdall-encrypted', app: 'diary', kind: 'note:collection', version: 2 });
    expect(file.kdf).toMatchObject({ name: 'PBKDF2', hash: 'SHA-256', iterations: ITERATIONS });

    const target = persistenceOver(encrypted<Note>(createInMemoryProvider<EncryptedRecord>([]), { key }));
    const pending = await importEncrypted(target, text, { passphrase: 'correct horse' });
    expect(pending.plan.added.map(([k]) => k).sort()).toEqual(['a', 'b', 'c']);
    const report = await target.applyImport(pending);
    expect(report.added.sort()).toEqual(['a', 'b', 'c']);
  });

  it('refuses a wrong passphrase and an altered header', async () => {
    const { salt, key, store } = await setup();
    const file = await exportEncrypted(persistenceOver(store), { key, kdf: { salt, iterations: ITERATIONS } });
    await rejects(openEncryptedFile(file, { passphrase: 'wrong' }), 'decrypt-failed');
    await rejects(openEncryptedFile({ ...file, version: 1 }, { key }), 'decrypt-failed');
    await rejects(openEncryptedFile({ ...file, app: 'other' }, { key }), 'decrypt-failed');
  });

  it('opens with the key alone when the file carries no kdf, and says when a passphrase cannot work', async () => {
    const key = await deriveKey('k', newSalt(), { iterations: ITERATIONS });
    const envelope = { app: 'x', kind: 'k', version: 1, savedAt: 'now', data: { n: 1 } };
    const file = await sealEncryptedFile(envelope, key);
    expect(file.kdf).toBeUndefined();
    expect(await openEncryptedFile(file, { key })).toEqual(envelope);
    await rejects(openEncryptedFile(file, { passphrase: 'k' }), 'invalid');
    await rejects(openEncryptedFile('{"format":"other"}', { key }), 'not-an-envelope');
    await rejects(openEncryptedFile('not json', { key }), 'bad-payload');
  });
});

describe('review fixes', () => {
  it('binds items to their collection: a body copied across contexts does not decrypt', async () => {
    const key = await deriveKey('k', newSalt(), { iterations: ITERATIONS });
    const notesInner = createInMemoryProvider<EncryptedRecord>([]);
    const contactsInner = createInMemoryProvider<EncryptedRecord>([]);
    const notesStore = encrypted<Note>(notesInner, { key, context: 'diary:note' });
    const contacts = encrypted<Note>(contactsInner, { key, context: 'diary:contact' });
    await notesStore.create(notes[0]);
    await contactsInner.create({ id: 'a', sealed: (await notesInner.getOne('a')).sealed });
    await rejects(contacts.getOne('a'), 'decrypt-failed');
  });

  it('leaves out and reports an unreadable item, but throws when none can be read', async () => {
    const { key, inner } = await setup();
    await inner.create({ id: 'x', title: 'planted in clear' } as unknown as EncryptedRecord);
    const seen: string[] = [];
    const store = encrypted<Note>(inner, { key, onUnreadable: (r) => seen.push(String(r.id)) });
    expect((await store.getList({})).data.map((n) => n.id).sort()).toEqual(['a', 'b', 'c']);
    expect(seen).toEqual(['x']);
    const wrongKey = await deriveKey('wrong', newSalt(), { iterations: ITERATIONS });
    await rejects(encrypted<Note>(inner, { key: wrongKey, onUnreadable: () => {} }).getList({}), 'decrypt-failed');
  });

  it('a locked key fails getList as a whole', async () => {
    const { inner } = await setup();
    const keys = createKeyHolder();
    await rejects(encrypted<Note>(inner, { key: keys }).getList({}), 'locked');
  });

  it('getOne refuses a slot that holds another item', async () => {
    const { key, inner } = await setup();
    const store = encrypted<Note>(inner, { key });
    const z = await inner.getOne('b');
    const lying = { ...inner, getOne: async (id: string) => (id === 'a' ? z : inner.getOne(id)) };
    await rejects(encrypted<Note>(lying, { key }).getOne('a'), 'decrypt-failed');
    expect((await store.getOne('a')).id).toBe('a');
  });

  it('keeps a numeric id numeric through update', async () => {
    type Row = { id: number; n: number };
    const key = await deriveKey('k', newSalt(), { iterations: ITERATIONS });
    const store = encrypted<Row>(createInMemoryProvider<EncryptedRecord>([]), { key });
    await store.create({ id: 0, n: 1 });
    expect(await store.update('0', { n: 2 })).toEqual({ id: 0, n: 2 });
    expect(await store.getOne('0')).toEqual({ id: 0, n: 2 });
  });

  it('refuses a file asking for too many iterations, before deriving anything', async () => {
    const key = await deriveKey('k', newSalt(), { iterations: ITERATIONS });
    const envelope = { app: 'x', kind: 'k', version: 1, data: 1 };
    const file = await sealEncryptedFile(envelope, key, { kdf: { salt: newSalt(), iterations: ITERATIONS } });
    for (const iterations of [5_000_000, 2 ** 32, 1.5, -1]) {
      await rejects(openEncryptedFile({ ...file, kdf: { ...file.kdf!, iterations } }, { passphrase: 'k' }), 'invalid');
    }
    await rejects(deriveKey('k', newSalt(), { iterations: 0 }), 'invalid');
    expect(await openEncryptedFile(file, { passphrase: 'wrong', maxIterations: ITERATIONS }).catch((e) => e.code)).toBe('decrypt-failed');
  });
});

describe('encrypted file: iteration count', () => {
  it('seals no file that opening would refuse', async () => {
    const key = await deriveKey('k', newSalt(), { iterations: ITERATIONS });
    const envelope = { app: 'x', kind: 'k', version: 1, data: 1 };
    for (const iterations of [2_000_001, 0, 1.5]) {
      await rejects(sealEncryptedFile(envelope, key, { kdf: { salt: newSalt(), iterations } }), 'invalid');
    }
    const file = await sealEncryptedFile(envelope, key, { kdf: { salt: newSalt() } });
    expect(file.kdf!.iterations).toBe(600_000);
  });
});

describe('envelope encryption: key bundle', () => {
  const PASS = 'correct horse';

  it('opens with the passphrase or the recovery key, and a wrong one is refused', async () => {
    const { bundle, recoveryKey, key } = await createKeyBundle(PASS, { iterations: ITERATIONS });
    const sealed = await seal({ n: 1 }, key, { aad: 'x' });
    expect(await unseal(sealed, await unlockKeyBundle(bundle, { passphrase: PASS }), { aad: 'x' })).toEqual({ n: 1 });
    expect(await unseal(sealed, await unlockKeyBundle(bundle, { recoveryKey }), { aad: 'x' })).toEqual({ n: 1 });
    expect(await unseal(sealed, await unlockKeyBundle(bundle, { recoveryKey: recoveryKey.toLowerCase().replaceAll('-', ' ') }), { aad: 'x' })).toEqual({ n: 1 });
    await rejects(unlockKeyBundle(bundle, { passphrase: 'wrong' }), 'decrypt-failed');
    const other = (await createKeyBundle(PASS, { iterations: ITERATIONS })).recoveryKey;
    await rejects(unlockKeyBundle(bundle, { recoveryKey: other }), 'decrypt-failed');
    await rejects(unlockKeyBundle(bundle, { recoveryKey: 'nope' }), 'invalid');
  });

  it('the bundle holds no secret in clear', async () => {
    const { bundle, recoveryKey } = await createKeyBundle(PASS, { iterations: ITERATIONS });
    const text = JSON.stringify(bundle);
    expect(text).not.toContain(PASS);
    expect(text).not.toContain(recoveryKey);
  });

  it('changing the passphrase rewraps only: items stay, the old passphrase stops, the recovery key stays', async () => {
    const { bundle, recoveryKey, key } = await createKeyBundle(PASS, { iterations: ITERATIONS });
    const sealed = await seal('item', key);
    const next = await changePassphrase(bundle, { passphrase: PASS }, 'new pass');
    expect(next.wrapped.recovery).toEqual(bundle.wrapped.recovery);
    expect(next.kdf.salt).not.toBe(bundle.kdf.salt);
    await rejects(unlockKeyBundle(next, { passphrase: PASS }), 'decrypt-failed');
    expect(await unseal(sealed, await unlockKeyBundle(next, { passphrase: 'new pass' }))).toBe('item');
    expect(await unseal(sealed, await unlockKeyBundle(next, { recoveryKey }))).toBe('item');
    await rejects(changePassphrase(bundle, { passphrase: 'wrong' }, 'x'), 'decrypt-failed');
  });

  it('a forgotten passphrase is reset with the recovery key', async () => {
    const { bundle, recoveryKey, key } = await createKeyBundle(PASS, { iterations: ITERATIONS });
    const sealed = await seal('item', key);
    const next = await changePassphrase(bundle, { recoveryKey }, 'fresh');
    expect(await unseal(sealed, await unlockKeyBundle(next, { passphrase: 'fresh' }))).toBe('item');
  });

  it('refuses a bundle that asks for unbounded work, or is malformed', async () => {
    const { bundle } = await createKeyBundle(PASS, { iterations: ITERATIONS });
    await rejects(unlockKeyBundle({ ...bundle, kdf: { ...bundle.kdf, iterations: 4_000_000_000 } }, { passphrase: PASS }), 'invalid');
    await rejects(unlockKeyBundle({ v: 2 } as never, { passphrase: PASS }), 'bad-payload');
  });

  it('a recovery slot swapped in from another bundle is refused, and the id binds both slots', async () => {
    const a = await createKeyBundle(PASS, { iterations: ITERATIONS });
    const b = await createKeyBundle(PASS, { iterations: ITERATIONS });
    const swapped = { ...a.bundle, wrapped: { ...a.bundle.wrapped, recovery: b.bundle.wrapped.recovery } };
    await rejects(unlockKeyBundle(swapped, { recoveryKey: b.recoveryKey }), 'decrypt-failed');
    await rejects(unlockKeyBundle({ ...a.bundle, id: b.bundle.id }, { passphrase: PASS }), 'decrypt-failed');
  });

  it('a hostile iteration count is capped on every path, and a reset uses the default cost', async () => {
    const { bundle, recoveryKey } = await createKeyBundle(PASS, { iterations: ITERATIONS });
    const hostile = { ...bundle, kdf: { ...bundle.kdf, iterations: 4_000_000_000 } };
    const next = await changePassphrase(hostile, { recoveryKey }, 'fresh', { iterations: ITERATIONS });
    expect(next.kdf.iterations).toBe(ITERATIONS);
    await rejects(changePassphrase(hostile, { passphrase: PASS }, 'x'), 'invalid');
    await rejects(createKeyBundle(PASS, { iterations: 4_000_000_000 }), 'invalid');
    expect((await changePassphrase(bundle, { recoveryKey }, 'fresh2')).kdf.iterations).toBe(DEFAULT_PBKDF2_ITERATIONS);
  });

  it('a recovery key has one text: spare bits must be zero', () => {
    const text = formatRecoveryKey(new Uint8Array(32)).replaceAll('-', '');
    expect(() => parseRecoveryKey(text.slice(0, -1) + 'B')).toThrow();
  });

  it('a re-serialised export (keys reordered, extra fields) still opens', async () => {
    const { bundle, key } = await createKeyBundle(PASS, { iterations: ITERATIONS });
    const file = await sealEncryptedFile({ app: 'a', kind: 'k', version: 1 }, key, { bundle });
    const b = file.bundle!;
    const reordered = { ...file, bundle: { wrapped: b.wrapped, kdf: { salt: b.kdf.salt, iterations: b.kdf.iterations, hash: b.kdf.hash, name: b.kdf.name }, id: b.id, v: b.v, extra: 1 } };
    expect(await openEncryptedFile(reordered, { passphrase: PASS })).toMatchObject({ app: 'a' });
  });

  it('recovery keys round-trip through their text form', () => {
    const raw = globalThis.crypto.getRandomValues(new Uint8Array(32));
    const text = formatRecoveryKey(raw);
    expect(text).toMatch(/^([A-Z2-7]{4}-){12}[A-Z2-7]{4}$/);
    expect(parseRecoveryKey(text)).toEqual(raw);
  });

  it('an encrypted export carries the bundle: passphrase or recovery key opens it, a changed header does not', async () => {
    const { bundle, recoveryKey, key } = await createKeyBundle(PASS, { iterations: ITERATIONS });
    const envelope = { app: 'notes', kind: 'note', version: 1, items: [1] };
    const file = await sealEncryptedFile(envelope, key, { bundle });
    expect(file.kdf).toBeUndefined();
    expect(await openEncryptedFile(file, { passphrase: PASS })).toEqual(envelope);
    expect(await openEncryptedFile(JSON.stringify(file), { recoveryKey })).toEqual(envelope);
    expect(await openEncryptedFile(file, { key })).toEqual(envelope);
    await rejects(openEncryptedFile({ ...file, version: 2 }, { passphrase: PASS }), 'decrypt-failed');
    await rejects(openEncryptedFile({ ...file, bundle: { ...bundle, kdf: { ...bundle.kdf, iterations: ITERATIONS + 1 } } }, { passphrase: PASS }), 'decrypt-failed');
    await rejects(sealEncryptedFile(envelope, key, { bundle, kdf: { salt: newSalt() } }), 'invalid');
  });

  it('a bundle header is refused with a key that is not its data key (the file would never open)', async () => {
    const envelope = { app: 'notes', kind: 'note', version: 1 };
    const { bundle, key } = await createKeyBundle(PASS, { iterations: ITERATIONS });
    const other = await createKeyBundle(PASS, { iterations: ITERATIONS });
    const derived = await deriveKey(PASS, newSalt(), { iterations: ITERATIONS });
    await rejects(sealEncryptedFile(envelope, derived, { bundle }), 'invalid');
    await rejects(sealEncryptedFile(envelope, other.key, { bundle }), 'invalid');
    const persistence = createPersistence<Note>({ provider: createInMemoryProvider<Note>(notes), app: 'notes', kind: 'note', version: 1, schema });
    await rejects(exportEncrypted(persistence, { key: derived, bundle }), 'invalid');
    // the key from unlocking (a later visit) and a holder of it are accepted
    const unlocked = await unlockKeyBundle(bundle, { passphrase: PASS });
    const holder = createKeyHolder();
    holder.unlock(unlocked);
    expect(await openEncryptedFile(await sealEncryptedFile(envelope, holder, { bundle }), { passphrase: PASS })).toEqual(envelope);
    expect(await openEncryptedFile(await sealEncryptedFile(envelope, key, { bundle }), { passphrase: PASS })).toEqual(envelope);
  });

  it('a recovery key cannot open a file without a bundle; 0.2.0-style files still open', async () => {
    const salt = newSalt();
    const key = await deriveKey(PASS, salt, { iterations: ITERATIONS });
    const envelope = { app: 'notes', kind: 'note', version: 1 };
    const legacy = await sealEncryptedFile(envelope, key, { kdf: { salt, iterations: ITERATIONS } });
    expect(Object.keys(legacy)).not.toContain('bundle');
    expect(await openEncryptedFile(legacy, { passphrase: PASS })).toEqual(envelope);
    await rejects(openEncryptedFile(legacy, { recoveryKey: 'AAAA' }), 'invalid');
  });

  it('exportEncrypted / importEncrypted take the bundle and the recovery key', async () => {
    const { bundle, recoveryKey, key } = await createKeyBundle(PASS, { iterations: ITERATIONS });
    const persistence = createPersistence<Note>({ provider: createInMemoryProvider<Note>(notes), app: 'notes', kind: 'note', version: 1, schema });
    const file = await exportEncrypted(persistence, { key, bundle });
    const target = createPersistence<Note>({ provider: createInMemoryProvider<Note>([]), app: 'notes', kind: 'note', version: 1, schema });
    const plan = await importEncrypted(target, file, { recoveryKey });
    expect(plan.plan.added).toHaveLength(notes.length);
  });
});

describe('a bundle key across the package entries (CJS builds bundle each entry separately)', () => {
  it('a key from `holdall` seals through `holdall/zodal` in the CJS build', async () => {
    const { createRequire } = await import('node:module');
    const { existsSync } = await import('node:fs');
    const require = createRequire(import.meta.url);
    if (!existsSync(new URL('../dist/index.cjs', import.meta.url))) return; // needs `pnpm build`
    const core = require('../dist/index.cjs');
    const zodal = require('../dist/zodal.cjs');
    const { bundle, key } = await core.createKeyBundle('correct horse battery staple', { iterations: ITERATIONS });
    const persistence = zodal.createPersistence({ provider: createInMemoryProvider<Note>(notes), app: 'notes', kind: 'note', version: 1, schema });
    const file = await zodal.exportEncrypted(persistence, { key, bundle });
    expect(file.bundle.id).toBe(bundle.id);
  });
});
