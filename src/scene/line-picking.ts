// Picking a scene's point and line sets (plan 0.6.0, 3D points and lines): the scene's pickLines over the renderer's
// live sets (src/render/line-pass.ts LineRenderer.sets), each read through its description, world matrix and version,
// the hit found by primitive-picking.ts. Only sets created pickable, and visible, take part.
//
// The picker keeps one pick set per line set, made from its description with the drawing's defaults (pickSetOfLines)
// and made again only when the set's version changes (an update): a frame's pick allocates nothing. The set's world
// matrix is read in place, so setWorld needs nothing from the picker. Entries of sets destroyed since are dropped when
// the picker notices they are gone.
//
// The input types are structural (the fields of LineRenderer and LineSet that picking reads), so this module needs
// nothing of the renderer.

import type { Camera } from '../scene-contract/camera.ts';
import { pickPrimitives, pickSetOfLines, type PickLinesSource, type PickPrimitiveSet, type PickViewport, type PrimitiveHit } from './primitive-picking.ts';

/** The fields of a drawn line set (LineSet) that picking reads. */
export interface PickableLineSet {
  readonly handle: number;
  readonly desc: PickLinesSource;
  readonly world: Float32Array;
  readonly version: number;
  readonly pickable: boolean;
  readonly visible: boolean;
}

/** The fields of a scene's line renderer (LineRenderer) that picking reads: its live sets, in creation order. */
export interface PickableLineSets {
  readonly sets: readonly PickableLineSet[];
}

interface Entry {
  set: PickPrimitiveSet;
  version: number;
  /** The pick it was last seen live in. */
  seen: number;
}

export interface LinePicker {
  /** Per line set handle, its pick set and the version it was made from. */
  readonly entries: Map<number, Entry>;
  /** This pick's sets, reused from pick to pick (grown when a scene has more pickable sets). */
  active: PickPrimitiveSet[];
  picks: number;
}

export function createLinePicker(): LinePicker {
  return { entries: new Map(), active: [], picks: 0 };
}

/**
 * The nearest point or segment of the visible pickable sets of `lines` under the cursor (`cx`, `cy`, output pixels of
 * `viewport`), seen by `camera`: written to `hit` (hit.handle is the set's handle), true when there is one.
 * `slop` widens every set's tolerance by that many output pixels. Allocation-free while no set has changed.
 */
export function pickLineSets(
  picker: LinePicker, lines: PickableLineSets, camera: Camera, viewport: PickViewport, cx: number, cy: number, hit: PrimitiveHit, slop = 0,
): boolean {
  const pick = ++picker.picks, sets = lines.sets, entries = picker.entries;
  let count = 0;
  for (let k = 0; k < sets.length; k++) {
    const s = sets[k];
    if (!s.pickable) continue;
    let e = entries.get(s.handle);
    if (e === undefined || e.version !== s.version) {
      const set = pickSetOfLines(s.desc, s.handle, s.world);
      if (e === undefined) entries.set(s.handle, e = { set, version: s.version, seen: pick });
      else { e.set = set; e.version = s.version; }
    }
    e.seen = pick;
    if (!s.visible) continue;
    if (count === picker.active.length) picker.active.push(e.set);
    else picker.active[count] = e.set;
    count++;
  }
  // Sets destroyed since: their entries go (rarely: only when the map holds more than the live sets).
  if (entries.size > sets.length) {
    for (const [handle, e] of entries) if (e.seen !== pick) entries.delete(handle);
  }
  return pickPrimitives(camera, viewport, cx, cy, picker.active, count, hit, slop);
}
