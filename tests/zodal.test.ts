import { defineCollection } from '@zodal/core';
import { createInMemoryProvider } from '@zodal/store';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { deriveKey, newSalt } from '../src';
import { createPersistence, encrypted, persistenceOperations } from '../src/zodal';

type Design = { id: string; title: string };
const schema = z.object({ id: z.string(), title: z.string() });
const make = (items: Design[]) =>
  createPersistence<Design>({
    provider: createInMemoryProvider<Design>(items),
    app: 'demo',
    kind: 'design',
    version: 1,
    schema,
    now: () => new Date(0),
  });

describe('zodal facade', () => {
  it('exports all, then imports into another store with prefix-rename on conflict', async () => {
    const mine = make([{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }]);
    const theirs = make([{ id: 'a', title: 'A' }, { id: 'b', title: 'B changed' }, { id: 'c', title: 'C' }]);
    const file = JSON.stringify(await theirs.exportAll());

    const pending = await mine.planImport(file);
    expect(pending.plan.conflicts.map((c) => c.key)).toEqual(['b']);
    const report = await mine.applyImport(pending);
    expect(report).toMatchObject({ added: ['c'], identical: ['a'], renamed: [{ from: 'b', to: 'imported-b' }], failed: [] });

    const again = await mine.applyImport(await mine.planImport(file));
    expect(again.added).toEqual([]);
    expect(again.renamed).toEqual([]); // `imported-b` already holds it
    expect(again.identical.sort()).toEqual(['a', 'b', 'c']);
    expect((await mine.exportAll()).data.items['imported-b'].title).toBe('B changed');
  });

  it('shares an item by link and reads it back validated', async () => {
    const p = make([{ id: 'a', title: 'Hello' }]);
    const link = await p.shareLink('a', 'https://x.test/app/?d=a');
    expect(link.tier).toBe('portable');
    expect(await p.readLink(link.url)).toEqual({ id: 'a', title: 'Hello' });
    expect(await p.readLink('https://x.test/app/')).toBeNull();
    const stripped = await p.shareLink('a', 'https://x.test/app/?d=a&x=1', { stripKeys: ['d'] });
    expect(new URL(stripped.url).search).toBe('?x=1');
  });

  it('exposes stable operation names for defineCollection', () => {
    const ops = persistenceOperations();
    expect(ops.map((o) => o.name)).toContain('holdall.shareLink');
    // must be assignable to zodal's mutable OperationDefinition[]
    const def = defineCollection(z.object({ id: z.string() }), { operations: ops });
    expect(def).toBeTruthy();
  });
});

describe('zodal facade safety', () => {
  it('rejects items whose file key disagrees with their id, instead of overwriting another item', async () => {
    const p = make([{ id: 'b', title: 'precious' }]);
    const file = { app: 'demo', kind: 'design:collection', version: 1, data: { items: { a: { id: 'b', title: 'evil' } } } };
    const pending = await p.planImport(file);
    expect(pending.plan.added).toEqual([]);
    expect(pending.rejected.map((r) => r.key)).toEqual(['a']);
    await p.applyImport(pending);
    expect((await p.exportAll()).data.items.b.title).toBe('precious');
  });

  it('reads every page of a paginating provider', async () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ id: `i${i}`, title: String(i) }));
    const p = createPersistence<Design>({ provider: createInMemoryProvider<Design>(many), app: 'demo', kind: 'design', version: 1, pageSize: 5 });
    expect(Object.keys((await p.exportAll()).data.items)).toHaveLength(12);
  });
});

/** A store of raw objects, with what the tests need to vary: the page cap, the merge, the missing `upsert`. */
function store(items: Record<string, unknown>[], { cap = Infinity, total = true, json = false } = {}) {
  const held = new Map(items.map((v) => [String(v.id), v]));
  const pages: string[] = [];
  const { upsert, ...base } = createInMemoryProvider<any>([]);
  return {
    held,
    pages,
    provider: {
      ...base,
      async getList({ pagination }: any) {
        const { page, pageSize } = pagination;
        pages.push(`${page}x${pageSize}`);
        const from = (page - 1) * pageSize; // the offset comes from the size asked, as PostgREST's does
        const data = [...held.values()].slice(from, from + Math.min(pageSize, cap));
        return { data, total: total ? held.size : (undefined as unknown as number) };
      },
      async create(v: any) {
        held.set(String(v.id), v);
        return v;
      },
      async update(id: string, patch: any) {
        const merged = { ...held.get(id), ...(json ? JSON.parse(JSON.stringify(patch)) : patch) };
        held.set(id, merged);
        return merged;
      },
    },
  };
}
const demo = { app: 'demo', kind: 'thing', version: 1, now: () => new Date(0) };
const thingFile = (items: Record<string, unknown>[]) => ({
  app: 'demo', kind: 'thing:collection', version: 1, data: { items: Object.fromEntries(items.map((v) => [String(v.id), v])) },
});

describe('zodal facade: a store that caps its pages', () => {
  const many = Array.from({ length: 23 }, (_, i) => ({ id: `i${i}`, n: i }));
  const ids = many.map((v) => v.id);

  it('exports every item, each once and in order, whatever the cap', async () => {
    for (const cap of [1, 4, 7, 10, 22, 23, Infinity]) {
      const { provider } = store(many, { cap });
      const p = createPersistence<any>({ ...demo, provider, pageSize: 10 });
      expect(Object.keys((await p.exportAll()).data.items)).toEqual(ids);
    }
  });

  it('asks for no extra page when the store does not cap', async () => {
    const s = store(many);
    await createPersistence<any>({ ...demo, provider: s.provider, pageSize: 10 }).exportAll();
    expect(s.pages).toEqual(['1x10', '2x10', '3x10']);
  });

  it('does not take an item past the cap for a new one', async () => {
    const { provider, held } = store(many, { cap: 4 });
    const p = createPersistence<any>({ ...demo, provider });
    const pending = await p.planImport(thingFile([{ id: 'i20', n: 'other' }]));
    expect(pending.plan.added).toEqual([]);
    await p.applyImport(pending);
    expect(held.get('i20')).toEqual({ id: 'i20', n: 20 });
  });

  it('ends when the store gives no total, repeats itself, or counts more than it shows', async () => {
    const read = (s: ReturnType<typeof store>) => createPersistence<any>({ ...demo, provider: s.provider, pageSize: 10 }).exportAll();
    expect(Object.keys((await read(store(many, { total: false }))).data.items)).toEqual(ids);
    const same = store(many);
    same.provider.getList = async () => ({ data: many, total: 1000 }); // ignores the page asked
    expect(Object.keys((await read(same)).data.items)).toEqual(ids);
    const hidden = store(many);
    const { getList } = hidden.provider;
    hidden.provider.getList = async (params: any) => {
      const { data, total } = await getList(params);
      return { data: data.filter((v) => v.n !== 3 && v.n !== 14), total }; // filters each page after reading it
    };
    expect(Object.keys((await read(hidden)).data.items)).toEqual(ids.filter((id) => id !== 'i3' && id !== 'i14'));
  });

  it('ends too when the rows have no id or the total is null, and says so when a page cannot be read', async () => {
    const s = store(many);
    let asked = 0;
    s.provider.getList = async () => {
      if (++asked > 20) throw new Error('endless');
      return { data: many.map(({ n }) => ({ n })), total: undefined as any }; // fresh rows, whatever page is asked
    };
    await createPersistence<any>({ ...demo, provider: s.provider, pageSize: 10 }).exportAll();
    expect(asked).toBeLessThan(5);
    const capped = store(many, { cap: 4 });
    const { getList } = capped.provider;
    capped.provider.getList = async (params: any) => ({ ...(await getList(params)), total: null as any });
    const counted = store(many);
    const list = counted.provider.getList;
    counted.provider.getList = async (params: any) => ({ ...(await list(params)), total: '23' as any });
    await createPersistence<any>({ ...demo, provider: counted.provider, pageSize: 10 }).exportAll();
    expect(counted.pages).toEqual(['1x10', '2x10', '3x10']);
    expect(Object.keys((await createPersistence<any>({ ...demo, provider: capped.provider, pageSize: 10 }).exportAll()).data.items)).toEqual(ids);
    capped.provider.getList = async (params: any) => {
      if (params.pagination.page > 2) throw new Error('offline');
      return getList(params);
    };
    await expect(createPersistence<any>({ ...demo, provider: capped.provider, pageSize: 10 }).exportAll()).rejects.toThrow('offline'); // never a part as if whole
  });

  it('an encrypted store reads every item too', async () => {
    const key = await deriveKey('k', newSalt(), { iterations: 1000 });
    const { provider } = store([], { cap: 4 });
    const p = encrypted<any>(provider as any, { key, pageSize: 10 });
    for (const v of many) await p.create(v);
    expect((await p.getList({} as any)).data).toHaveLength(23);
  });
});

describe('zodal facade: what an import writes', () => {
  it('importing the same file again changes nothing, whatever name the copy got', async () => {
    const { provider, held } = store([{ id: 'b', n: 1 }, { id: 'imported-b', n: 99 }]);
    const p = createPersistence<any>({ ...demo, provider });
    const file = thingFile([{ id: 'b', n: 2 }]);
    expect((await p.applyImport(await p.planImport(file))).renamed).toEqual([{ from: 'b', to: 'imported-2-b' }]);
    const again = await p.applyImport(await p.planImport(file));
    expect(again).toMatchObject({ renamed: [], identical: ['b'], failed: [] });
    expect(held.size).toBe(3);
  });

  it('reports a renamed item whose new id the schema refuses, and stores nothing', async () => {
    const strict = z.object({ id: z.string().uuid(), n: z.number() });
    const id = '3b241101-e2bb-4255-8caf-4136c566a962';
    const other = '9b241101-e2bb-4255-8caf-4136c566a962';
    const { provider, held } = store([{ id, n: 1 }]);
    const p = createPersistence<any>({ ...demo, provider, schema: strict });
    const file = thingFile([{ id, n: 2 }]);
    const report = await p.applyImport(await p.planImport(file));
    expect(report.renamed).toEqual([]);
    expect(report.failed).toEqual([{ key: `imported-${id}`, message: expect.stringContaining('renameKey') }]);
    expect(held.size).toBe(1);
    const withMaker = await p.applyImport(await p.planImport(file), { renameKey: () => other });
    expect(withMaker.renamed).toEqual([{ from: id, to: other }]);
    expect(held.get(other)).toEqual({ id: other, n: 2 });
  });

  it('keeps number ids numbers when the app makes the new id', async () => {
    const { provider, held } = store([{ id: 1, n: 1 }]);
    const p = createPersistence<any>({ ...demo, provider, schema: z.object({ id: z.number(), n: z.number() }) });
    const pending = await p.planImport(thingFile([{ id: 1, n: 2 }]));
    expect((await p.applyImport(pending)).failed).toHaveLength(1);
    expect((await p.applyImport(pending, { renameKey: () => '2' })).renamed).toEqual([{ from: '1', to: '2' }]);
    expect(held.get('2')).toEqual({ id: 2, n: 2 });
    const loose = store([{ id: 1, n: 1 }]);
    const q = createPersistence<any>({ app: demo.app, kind: demo.kind, version: demo.version, provider: loose.provider });
    await q.applyImport(await q.planImport(thingFile([{ id: 1, n: 2 }])), { renameKey: () => 'NaN' });
    expect([...loose.held.values()].map((v: any) => v.id)).toEqual([1, 'NaN']);
  });

  it('a schema that changes the value does not make a rename fail', async () => {
    const parsing = z.object({ id: z.string(), at: z.string().transform((s) => new Date(s)) });
    const { provider } = store([{ id: 'a', at: 'x' }]);
    const p = createPersistence<any>({ ...demo, provider, schema: parsing as any });
    const report = await p.applyImport(await p.planImport(thingFile([{ id: 'a', at: '2026-01-01' }])));
    expect(report).toMatchObject({ renamed: [{ from: 'a', to: 'imported-a' }], failed: [] });
  });

  it('overwrite replaces the whole item in a store without upsert', async () => {
    const { provider, held } = store([{ id: 'a', n: 1, note: 'old' }]);
    const p = createPersistence<any>({ ...demo, provider });
    const report = await p.applyImport(await p.planImport(thingFile([{ id: 'a', n: 2 }])), { policy: 'overwrite' });
    expect(report).toMatchObject({ overwritten: ['a'], failed: [] });
    expect(JSON.parse(JSON.stringify(held.get('a')))).toEqual({ id: 'a', n: 2 });
  });

  it('takes a field that was empty, or that the store sets itself, for replaced', async () => {
    const { provider } = store([{ id: 'a', n: 1, note: null, updatedAt: 1, status: 'done', tag: 'x' }]);
    const update = provider.update;
    provider.update = async (id: string, patch: any) => ({ ...(await update(id, patch)), note: null, updatedAt: 2, status: 'open', tag: null }) as any;
    const p = createPersistence<any>({ ...demo, provider });
    const report = await p.applyImport(await p.planImport(thingFile([{ id: 'a', n: 2 }])), { policy: 'overwrite' });
    expect(report).toMatchObject({ overwritten: ['a'], failed: [] });
  });

  it('leaves alone, and does not count, the fields only the store knows', async () => {
    const { provider, held } = store([{ id: 'a', n: 1, createdAt: 5 }], { json: true });
    const p = createPersistence<any>({ ...demo, provider, schema: z.object({ id: z.string(), n: z.number() }) });
    const report = await p.applyImport(await p.planImport(thingFile([{ id: 'a', n: 2 }])), { policy: 'overwrite' });
    expect(report).toMatchObject({ overwritten: ['a'], failed: [] });
    expect(held.get('a')).toEqual({ id: 'a', n: 2, createdAt: 5 });
  });

  it('names the fields when the store refuses to clear them', async () => {
    const { provider } = store([{ id: 'a', n: 1, legacy: 'x' }]);
    provider.update = async () => { throw new Error('Unrecognized key'); };
    const p = createPersistence<any>({ ...demo, provider });
    const report = await p.applyImport(await p.planImport(thingFile([{ id: 'a', n: 2 }])), { policy: 'overwrite' });
    expect(report.failed).toEqual([{ key: 'a', message: expect.stringMatching(/legacy.*Unrecognized key/) }]);
  });

  it('says so when the store kept fields the file does not have', async () => {
    const { provider } = store([{ id: 'a', n: 1, note: 'old' }, { id: 'b', n: 1 }], { json: true });
    const p = createPersistence<any>({ ...demo, provider });
    const report = await p.applyImport(await p.planImport(thingFile([{ id: 'a', n: 2 }, { id: 'b', n: 2 }])), { policy: 'overwrite' });
    expect(report.overwritten).toEqual(['b']);
    expect(report.failed).toEqual([{ key: 'a', message: expect.stringContaining('note') }]);
  });
});
