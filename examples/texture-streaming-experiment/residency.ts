// Which mip levels of each texture should be resident, and what to upload next. Pure: no engine, no DOM.
//
// A texture's levels are numbered from its largest (0). A streamed texture always holds a tail: the levels from
// `coarse` down. Its resident level is the finest one it holds; raising or lowering it replaces the whole texture,
// because neither backend can grow or shrink an allocation in place (see the experiment record).

export interface ResidencyItem {
  /** Bytes of each level, largest first. */
  readonly levelBytes: readonly number[];
  /** The level that is always resident. */
  readonly coarse: number;
  /** The finest level that can be had; raised to `resident` when its data is missing or corrupt. */
  finest: number;
  /** The finest level the view asks for. */
  wanted: number;
  /** Larger loads first: its size on screen in pixels. */
  priority: number;
  /** The finest level it holds now. */
  resident: number;
}

/** Bytes of the levels from `level` down. */
export function bytesFrom(item: ResidencyItem, level: number): number {
  let n = 0;
  for (let i = level; i < item.levelBytes.length; i++) n += item.levelBytes[i];
  return n;
}

/** Indices of `items` by falling priority, then by index, written into `order`. */
export function byPriority(items: readonly ResidencyItem[], order: number[]): number[] {
  order.length = items.length;
  for (let i = 0; i < items.length; i++) order[i] = i;
  return order.sort((a, b) => items[b].priority - items[a].priority || a - b);
}

/**
 * The level each texture should hold, written into `targets`: every texture keeps its tail, and in priority order each
 * takes the finest level it wants that still fits under `cap` bytes in total. The tails count against the cap and are
 * never given up, so a cap below their sum leaves every texture coarse.
 */
export function planResidency(items: readonly ResidencyItem[], order: readonly number[], cap: number, targets: Int32Array): Int32Array {
  let used = 0;
  for (const item of items) used += bytesFrom(item, item.coarse);
  for (const i of order) {
    const item = items[i], floor = bytesFrom(item, item.coarse);
    let level = Math.min(item.coarse, Math.max(item.wanted, item.finest));
    while (level < item.coarse && used + bytesFrom(item, level) - floor > cap) level++;
    used += bytesFrom(item, level) - floor;
    targets[i] = level;
  }
  return targets;
}
