import { describe, expect, it } from 'vitest';
import { canonicalEquals, planImport, resolveImport } from '../src';

const held = { a: { v: 1, w: 2 }, b: { v: 2 }, 'imported-b': { v: 99 } };
const incoming = new Map<string, object>([
  ['a', { w: 2, v: 1 }], // same content, other key order
  ['b', { v: 3 }], // conflict
  ['c', { v: 4 }], // new
]);

describe('import planning', () => {
  it('compares canonically', () => {
    expect(canonicalEquals({ a: 1, b: [1, 2] }, { b: [1, 2], a: 1 })).toBe(true);
    expect(canonicalEquals({ a: 1 }, { a: 2 })).toBe(false);
  });

  it('splits incoming into added, identical and conflicts', () => {
    const plan = planImport(held, incoming);
    expect(plan.added).toEqual([['c', { v: 4 }]]);
    expect(plan.identical).toEqual(['a']);
    expect(plan.conflicts).toEqual([{ key: 'b', existing: { v: 2 }, incoming: { v: 3 } }]);
  });

  it('renames conflicts with a prefix by default, avoiding taken keys', () => {
    const res = resolveImport(planImport(held, incoming));
    expect(res.writes).toEqual([
      { key: 'c', value: { v: 4 }, action: 'add' },
      { key: 'imported-2-b', value: { v: 3 }, action: 'rename', from: 'b' },
    ]);
    expect(res.identical).toEqual(['a']);
  });

  it('honours a policy, per-key decisions and rekey', () => {
    const plan = planImport({ x: { id: 'x', n: 1 }, y: { id: 'y', n: 1 } }, { x: { id: 'x', n: 2 }, y: { id: 'y', n: 2 } });
    const res = resolveImport(plan, {
      policy: 'skip',
      decisions: { y: 'rename' },
      prefix: 'copy-',
      rekey: (v, id) => ({ ...v, id }),
    });
    expect(res.skipped).toEqual(['x']);
    expect(res.writes).toEqual([{ key: 'copy-y', value: { id: 'copy-y', n: 2 }, action: 'rename', from: 'y' }]);
    expect(resolveImport(plan, { policy: 'overwrite' }).writes.map((w) => w.action)).toEqual(['overwrite', 'overwrite']);
  });
});

describe('import resolution edge cases', () => {
  it('stops a renameKey that never finds a free key', () => {
    const plan = planImport({ a: 1, x: 0 }, { a: 2 });
    expect(() => resolveImport(plan, { renameKey: () => 'x' })).toThrow(/no free key/);
  });

  it('does not read decisions from the prototype', () => {
    const plan = planImport({ toString: 1 }, { toString: 2 });
    expect(resolveImport(plan, { policy: 'skip' }).skipped).toEqual(['toString']);
  });
});

describe('importing again', () => {
  const rekey = (v: { id: string; n: number }, id: string) => ({ ...v, id });
  const incoming = { b: { id: 'b', n: 2 } };

  it('counts a conflicting item as identical when an earlier import kept it under a new key', () => {
    const plan = planImport({ b: { id: 'b', n: 1 }, 'imported-b': { id: 'imported-b', n: 9 }, 'imported-2-b': { id: 'imported-2-b', n: 2 } }, incoming);
    expect(resolveImport(plan, { rekey })).toEqual({ writes: [], skipped: [], identical: ['b'] });
  });

  it('writes it when that copy is being overwritten in the same import', () => {
    const plan = planImport(
      { b: { id: 'b', n: 1 }, 'imported-b': { id: 'imported-b', n: 2 } },
      { ...incoming, 'imported-b': { id: 'imported-b', n: 3 } },
    );
    const { writes } = resolveImport(plan, { rekey, decisions: { 'imported-b': 'overwrite' } });
    expect(writes.map((w) => [w.key, w.value.n])).toEqual([['imported-2-b', 2], ['imported-b', 3]]);
  });

  it('compares with the `equals` of the plan, and still resolves a plan that lost its functions', () => {
    const held = { b: { id: 'b', n: 1, at: 0 }, 'imported-b': { id: 'imported-b', n: 2, at: 0 } };
    const equals = (x: { n: number }, y: { n: number }) => x.n === y.n;
    const plan = planImport(held, { b: { id: 'b', n: 2, at: 5 } }, { equals });
    const own = { rekey: (v: { id: string; n: number; at: number }, id: string) => ({ ...v, id }) };
    expect(resolveImport(plan, own).identical).toEqual(['b']);
    expect(resolveImport(JSON.parse(JSON.stringify(plan)), own).writes.map((w) => w.key)).toEqual(['imported-2-b']);
  });
});
