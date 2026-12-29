// The region of a scene with both instance fields (SceneOptions.instanceFields) and per-axis instance scale
// (SceneOptions.stretch): behind the transform slots every slot takes its field block and then its ratios, so V counts
// the fields' vec4f and one more, and a hook reads a block by the address it has without stretch. The stretch shaders
// learn V from the record's posOffset.w (0 in every other scene, where the ratios are alone behind the slots).
// The CPU views keep their shapes (Scene.fields, Scene.stretch); the set writes both into the region it uploads.
//
// Loaded only for a scene that has both, so that a page with one of them downloads none of this. It imports nothing
// at run time: a value import here would split the chunks every page starts with.

import type { DynamicSet } from './dynamic-draws.ts';
import type { InstanceFieldLayout } from './instance-fields.ts';

/** The layout of a scene with per-axis instance scale too: a vec4 more a slot, for the ratios. Load time. */
export function stretchedFields(layout: InstanceFieldLayout): InstanceFieldLayout {
  const vec4s = layout.vec4s + 1;
  return { ...layout, vec4s, tag: vec4s, both: BOTH };
}

/** What a set does about the region that holds fields and ratios together. */
export interface BothFlows {
  /** After a set is made or grown: its transforms move in front of a region of V vec4f a slot; all of it goes up next. */
  place(set: DynamicSet): void;
  /** Before the field blocks are uploaded: changed ratios join the changed blocks, and both are written to the region. */
  pack(set: DynamicSet, track: boolean): void;
  /** Writes slots [first, end) of a region that starts at float `at` of `out`; `ratios` null leaves them 0. */
  write(out: Float32Array, at: number, layout: InstanceFieldLayout, fields: Float32Array, ratios: Float32Array | null, first: number, end: number): void;
}

/** Allocation-free. */
function writeRegion(out: Float32Array, at: number, layout: InstanceFieldLayout, fields: Float32Array, ratios: Float32Array | null, first: number, end: number): void {
  const floats = layout.floats, stride = layout.vec4s * 4;
  for (let h = first; h < end; h++) {
    const o = at + h * stride;
    for (let k = 0; k < floats; k++) out[o + k] = fields[h * floats + k];
    for (let k = 0; k < 4; k++) out[o + floats + k] = ratios === null ? 0 : ratios[h * 4 + k];
  }
}

const BOTH: BothFlows = {
  write: writeRegion,
  place(set) {
    const fl = set.fields!, n = set.capacity, stride = fl.layout.vec4s * 4;
    const all = new Float32Array(set.transforms.length + n * stride);
    all.set(set.transforms);
    set.transforms = all.subarray(0, set.transforms.length);
    fl.region = all.subarray(set.transforms.length);
    // Views of the buffer left behind (or, for the fields of a new set, arrays of their own) become arrays of their own.
    fl.values = fl.values.slice();
    if (set.st !== null) set.st.ratios = set.st.ratios.slice();
    fl.rangeFirst = 0; fl.rangeEnd = n;
  },
  pack(set, track) {
    const fl = set.fields!, st = set.st, region = fl.region!;
    if (st !== null) {
      for (let k = 0; k < st.dirtyCount; k++) {
        const h = st.dirtyList[k];
        st.dirty[h] = 0;
        if (fl.dirty[h] === 0) { fl.dirty[h] = 1; fl.dirtyList[fl.dirtyCount++] = h; }
      }
      st.dirtyCount = 0;
      const first = st.rangeFirst, end = st.rangeEnd;
      if (end > first) {
        if (fl.rangeEnd <= fl.rangeFirst) { fl.rangeFirst = first; fl.rangeEnd = end; }
        else { if (first < fl.rangeFirst) fl.rangeFirst = first; if (end > fl.rangeEnd) fl.rangeEnd = end; }
        // As uploadStretch: casters among the written ratios count as moved.
        if (track) {
          if (set.movedRangeEnd <= set.movedRangeFirst) { set.movedRangeFirst = first; set.movedRangeEnd = end; }
          else { if (first < set.movedRangeFirst) set.movedRangeFirst = first; if (end > set.movedRangeEnd) set.movedRangeEnd = end; }
        }
        st.rangeFirst = 0; st.rangeEnd = 0;
      }
    }
    const ratios = st === null ? null : st.ratios;
    for (let k = 0; k < fl.dirtyCount; k++) writeRegion(region, 0, fl.layout, fl.values, ratios, fl.dirtyList[k], fl.dirtyList[k] + 1);
    writeRegion(region, 0, fl.layout, fl.values, ratios, fl.rangeFirst, fl.rangeEnd);
  },
};



