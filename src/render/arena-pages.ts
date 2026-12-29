// The ranges of an editable scene's mesh arena in pages (RFC 22, E0), CPU only: one pool per vertex layout and one
// per index format, each a list of pages. Page 0 is the build's buffer at its exact size, all of it in use. A range is
// allocated best fit from the pages' free ranges (the smallest that fits, then the lowest page and offset); a request
// that no free range fits opens a page of max(request, the least page the caller asks for). Freed ranges merge with
// free neighbours, and a page past 0 with nothing in use is released: its index can be taken by a later page. Nothing moves, so no bundle that
// draws from a page is recorded again because of another range (the backends make and destroy the page buffers).

/** The least size of a page past page 0, in bytes. */
import { EngineError } from '../core/assert.ts';
export const MIN_PAGE = 256 * 1024;

export interface ArenaRange {
  readonly page: number;
  readonly offset: number;
  readonly size: number;
}

interface Page {
  readonly size: number;
  /** Free ranges, by offset, neither touching another. */
  readonly free: { offset: number; size: number }[];
  /** Bytes in use. */
  used: number;
}

export interface ArenaPool {
  /** By page index; null where a page was released and not yet taken again. */
  readonly pages: (Page | null)[];
  /** Range sizes and offsets are multiples of this (a vertex layout's stride, or 4 for indices). */
  readonly unit: number;
}

/** A pool whose page 0 is `bytes` long and all in use (a scene's built buffer of that layout or format). */
export function createArenaPool(bytes: number, unit: number): ArenaPool {
  if (!(Number.isInteger(unit) && unit > 0)) throw new EngineError(`arena: unit ${unit} is not a positive integer`);
  return { pages: [{ size: bytes, free: [], used: bytes }], unit };
}

const roundUp = (n: number, unit: number): number => Math.ceil(n / unit) * unit;

/**
 * Takes a range of `bytes` (rounded up to the pool's unit). `opened` is called with a page index and size when the
 * range needs a new page, which the backend then makes; it may be a released page's index.
 */
export function allocateRange(pool: ArenaPool, bytes: number, opened: (page: number, size: number) => void, least = MIN_PAGE): ArenaRange {
  const size = roundUp(Math.max(bytes, 1), pool.unit);
  let best: { page: number; at: number } | null = null, bestSize = Infinity;
  pool.pages.forEach((p, page) => {
    if (p === null) return;
    p.free.forEach((f, at) => {
      if (f.size >= size && f.size < bestSize) { best = { page, at }; bestSize = f.size; }
    });
  });
  if (best === null) {
    const pageSize = roundUp(Math.max(size, least), pool.unit);
    let page = pool.pages.indexOf(null);
    if (page < 0 || page === 0) page = pool.pages.length;
    pool.pages[page] = { size: pageSize, free: [{ offset: 0, size: pageSize }], used: 0 };
    opened(page, pageSize);
    best = { page, at: 0 };
  }
  const { page, at } = best as { page: number; at: number };
  const p = pool.pages[page]!, f = p.free[at];
  const range = { page, offset: f.offset, size };
  if (f.size === size) p.free.splice(at, 1);
  else { f.offset += size; f.size -= size; }
  p.used += size;
  return range;
}

/** A copy of `pool` for a prepare to take from. */
export const clonePool = (p: ArenaPool): ArenaPool => ({
  unit: p.unit, pages: p.pages.map((page) => (page === null ? null : { size: page.size, used: page.used, free: page.free.map((f) => ({ ...f })) })),
});

/** Gives `range` back. Returns true when its page (past page 0) is now empty and released: its buffer can go. */
export function freeRange(pool: ArenaPool, range: ArenaRange): boolean {
  const p = pool.pages[range.page];
  if (p === null || p === undefined) throw new EngineError(`arena: page ${range.page} is not open`);
  if (range.offset < 0 || range.offset + range.size > p.size || range.size > p.used) throw new EngineError(`arena: range ${range.offset}+${range.size} is not in page ${range.page}`);
  const free = p.free;
  let i = 0;
  while (i < free.length && free[i].offset < range.offset) i++;
  const before = i > 0 ? free[i - 1] : null, after = i < free.length ? free[i] : null;
  if ((before !== null && before.offset + before.size > range.offset) || (after !== null && range.offset + range.size > after.offset)) {
    throw new EngineError(`arena: range ${range.offset}+${range.size} of page ${range.page} is already free`);
  }
  if (before !== null && before.offset + before.size === range.offset) {
    before.size += range.size;
    if (after !== null && before.offset + before.size === after.offset) { before.size += after.size; free.splice(i, 1); }
  } else if (after !== null && range.offset + range.size === after.offset) {
    after.offset = range.offset;
    after.size += range.size;
  } else {
    free.splice(i, 0, { offset: range.offset, size: range.size });
  }
  p.used -= range.size;
  if (range.page > 0 && p.used === 0) {
    pool.pages[range.page] = null;
    return true;
  }
  return false;
}

/** Bytes of the open pages, and of the ranges in use in them. */
export function poolBytes(pool: ArenaPool): { held: number; used: number } {
  let held = 0, used = 0;
  for (const p of pool.pages) if (p !== null) { held += p.size; used += p.used; }
  return { held, used };
}

/**
 * Arena entries edits may take again (RFC 24, Indices): the arena mesh indices, and the runs of geometry rows, of
 * meshes edits added and released and of merged meshes a chunk recorded again gave back. The build's entries are not
 * taken again: their number is the build's, and their rows are the ones the hook streams cover.
 */
export interface ArenaFree {
  readonly meshes: number[];
  readonly rows: { first: number; count: number }[];
}

/** Makes `to` hold what `from` holds. One by one: a long list spread into splice() overflows the stack. */
export function refill<T>(to: T[], from: readonly T[]): void {
  to.length = 0;
  for (const item of from) to.push(item);
}

/** A copy of `free` for a prepare to take from. */
export const copyArenaFree = (free: ArenaFree): ArenaFree => ({ meshes: [...free.meshes], rows: free.rows.map((r) => ({ ...r })) });
