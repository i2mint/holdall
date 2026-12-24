/**
 * Reading a whole collection from a paged store, also when the store returns shorter pages than
 * asked. Internal to the zodal facade; the walk is the one `@zodal/store` uses for its own reads
 * (`walkPages`, which it does not export).
 */

import { canonicalEquals } from './merge';

/** `canonicalEquals` for values that may not be JSON (a bigint, `NaN`): those are never equal. */
export const safeEquals = (a: unknown, b: unknown): boolean => {
  try {
    return canonicalEquals(a, b);
  } catch {
    return false;
  }
};

/**
 * Every row, in the store's order. `read(page, pageSize)` asks for one page, counted from 1. The
 * walk ends when `total` rows are read, on an empty page, or on pages with no row not seen before
 * (at once when `total` is not a number, at the second in a row otherwise).
 *
 * A page shorter than asked before the end may mean that the store caps its page size, possibly
 * after taking the offset from the size asked (PostgREST's max rows). The walk then goes on at that
 * shorter size, from the page that holds the position read, so nothing is skipped. When that page is
 * short too and brings nothing new, the first one was short for another reason: the walk goes back
 * to the size asked.
 *
 * `idOf` says which rows of different pages are the same one. A row with no id counts as its own,
 * unless its whole page repeats the one before (a store that ignores the page asked).
 */
export async function readAllPages<R>(
  read: (page: number, pageSize: number) => Promise<{ data: R[]; total: number }>,
  { idOf, pageSize }: { idOf: (row: R) => unknown; pageSize: number },
): Promise<R[]> {
  const rows: R[] = [];
  const seen = new Set<unknown>();
  let size = pageSize;
  let mayBeCapped = true;
  let back: { size: number; page: number } | undefined; // where to go on if the shorter size brings nothing
  let stale = 0;
  let previous: R[] = [];
  for (let page = 1; ; page++) {
    const answer = await read(page, size);
    const { data } = answer;
    const total = answer.total == null ? NaN : Number(answer.total); // SQL counts may arrive as text
    const isRepeat = data.length > 0 && data.some((row) => idOf(row) == null) && safeEquals(data, previous);
    previous = data;
    const fresh = isRepeat ? [] : data.filter((row) => !seen.has(idOf(row) ?? row));
    for (const row of fresh) seen.add(idOf(row) ?? row);
    rows.push(...fresh);
    if (Number.isFinite(total) && rows.length >= total) return rows;
    const isShort = data.length < size;
    if (back && isShort && !fresh.length) {
      ({ size, page } = back);
      back = undefined;
      mayBeCapped = false;
      continue;
    }
    back = undefined;
    stale = fresh.length ? 0 : stale + 1;
    if (!data.length || stale >= (Number.isFinite(total) ? 2 : 1)) return rows;
    if (mayBeCapped && isShort) {
      back = { size, page };
      const position = (page - 1) * size + data.length;
      size = data.length;
      page = Math.floor(position / size); // the next page starts at or before the position
    }
  }
}
