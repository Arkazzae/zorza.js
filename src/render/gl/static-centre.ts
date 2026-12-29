// A static whose mesh lies far from its origin (a baked level: vertices in world coordinates, no position) is placed
// at the middle of its mesh on WebGL 2. The per-frame culls test a ball round a slot's translation
// (dynamic-draws.ts, shadow-frame.ts, cull-tree.ts), which would otherwise reach all the way from the origin and never
// leave a view. No vertex moves: with c the centre of the mesh's bounds, each record decodes from offset − c, the slot
// stands at p + R (s c), and its ball is the mesh's own radius. The pair draws what p did, and no loop of a frame
// changes. A material that reads the mesh's own space keeps its static where it is (a vertex hook, a bump height, an
// impostor), as static-merge.ts materialMerges leaves it out of a merged mesh; so do a skinned and a cluster mesh. A
// blended static moves too: its far-to-near sort then takes the middle of its mesh, not the origin of the world.
// Loaded by a scene that has such a static or may be edited.

import { markCold, markDirty, slotDisplacement, type DynamicSet } from '../dynamic-draws.ts';
import { I_MATERIAL, I_POS_OFFSET, INSTANCE_FLOATS, STRETCH_FLOATS, TRANSFORM_FLOATS } from '../instance-layout.ts';
import type { HookDef } from '../hooks.ts';
import type { MeshDesc } from '../../scene-contract/content-types.ts';
import { FEATURE_IMPOSTOR, type MaterialSet } from '../materials.ts';
import { LAYOUT_STATIC, MESH_FLOATS, MI_POS_OFFSET, type MeshArena } from '../meshes.ts';
import { FEATURE_BUMP } from '../state-layout.ts';

/** The centres of a scene's statics: those of the far ones are taken out, and the set keeps them for what comes after. */
export function centreStatics(
  set: DynamicSet, arena: MeshArena, materials: MaterialSet, hooks: readonly (HookDef | null)[], meshes: readonly MeshDesc[], slots: readonly number[],
): void {
  const clusters = new Set<number>();
  for (let m = 0; m < meshes.length; m++) if (meshes[m].clusterLod || meshes[m].clusterStream) clusters.add(m);
  (set.centred = new StaticCentres(hooks, clusters)).place(set, arena, materials, slots);
}

/** The centres taken out of one dynamic set's static slots. */
export class StaticCentres {
  /** Per slot, the centre its records decode without, in the mesh's space; 0 0 0 where nothing moved. */
  centre = new Float32Array(0);
  /** Per slot, 1 for a static whose materials let its space move. */
  private free = new Uint8Array(0);
  private readonly hooks: readonly (HookDef | null)[];

  /** The arena meshes drawn by clusters, which are read in the mesh's own space; an edit adds its own. */
  readonly clusters: Set<number>;

  constructor(hooks: readonly (HookDef | null)[], clusters = new Set<number>()) {
    this.hooks = hooks;
    this.clusters = clusters;
  }

  /** The same rules for another set's slots (an outline's statics). */
  twin(): StaticCentres {
    return new StaticCentres(this.hooks, this.clusters);
  }

  /** A static placed at its mesh's centre turns its mesh's box (min x y z, max x y z) about that centre. */
  recentre(box: Float32Array | Float64Array | number[], slot: number): void {
    const c = this.centre, o = slot * 3;
    for (let k = 0; k < 6; k++) box[k] -= c[o + k % 3];
  }

  /** Takes in the statics spawnStatics just placed in `slots`, and moves those whose mesh lies far from its origin. */
  place(set: DynamicSet, arena: MeshArena, materials: MaterialSet, slots: readonly number[]): void {
    if (this.free.length < set.capacity) {
      const centre = new Float32Array(set.capacity * 3), free = new Uint8Array(set.capacity);
      centre.set(this.centre);
      free.set(this.free);
      this.centre = centre;
      this.free = free;
    }
    for (const slot of slots) {
      let free = 1, it = set.firstItem[slot];
      for (let s = 0, n = set.itemCount[slot]; s < n; s++, it = set.itemNext[it]) {
        const m = set.recordsU32[it * INSTANCE_FLOATS + I_MATERIAL], hook = materials.hookOf === undefined ? 0 : materials.hookOf[m];
        if ((materials.featuresOf[m] & FEATURE_IMPOSTOR) !== 0
          || (materials.features2Of[m] & FEATURE_BUMP) !== 0 || (hook !== 0 && this.hooks[hook]!.vertex)) free = 0;
      }
      this.free[slot] = free;
      this.centre.fill(0, slot * 3, slot * 3 + 3);
      this.move(set, arena, materials, slot);
    }
  }

  /**
   * After refreshMeshRecords wrote the replaced meshes' own offsets and radii: each placed static of one moves to the
   * new mesh's centre, its records and its place together.
   */
  refresh(set: DynamicSet, arena: MeshArena, materials: MaterialSet, marks: Uint8Array): void {
    for (let slot = 1; slot < set.count && slot < this.free.length; slot++) {
      if (set.staticSlot[slot] === 1 && marks[set.mesh[slot]] === 1) this.move(set, arena, materials, slot);
    }
  }

  /** Gives a static that is about to be removed its mesh's offsets back: a later spawn may keep its items. */
  release(set: DynamicSet, arena: MeshArena, slot: number): void {
    if (slot < 0 || slot >= this.free.length) return;
    this.free[slot] = 0;
    const c = this.centre, o = slot * 3;
    if (c[o] === 0 && c[o + 1] === 0 && c[o + 2] === 0) return;
    c.fill(0, o, o + 3);
    this.offsets(set, arena, slot);
  }

  private move(set: DynamicSet, arena: MeshArena, materials: MaterialSet, slot: number): void {
    const mesh = set.mesh[slot], b = arena.bounds, m = mesh * 4, c = this.centre, o = slot * 3;
    const far = this.free[slot] === 1 && Math.hypot(b[m], b[m + 1], b[m + 2]) > b[m + 3]
      && arena.meshLayout[mesh] === LAYOUT_STATIC && !this.clusters.has(mesh);
    const x = far ? b[m] : 0, y = far ? b[m + 1] : 0, z = far ? b[m + 2] : 0;
    if (x === 0 && y === 0 && z === 0 && c[o] === 0 && c[o + 1] === 0 && c[o + 2] === 0) return;
    // The place moves by the change of centre, scaled by axis (a mirror's ratios are negative) and turned.
    const t = set.transforms, h = slot * TRANSFORM_FLOATS, u = t[h + 3], st = set.st, j = slot * STRETCH_FLOATS;
    const vx = (x - c[o]) * u * (st === null ? 1 : st.ratios[j]);
    const vy = (y - c[o + 1]) * u * (st === null ? 1 : st.ratios[j + 1]);
    const vz = (z - c[o + 2]) * u * (st === null ? 1 : st.ratios[j + 2]);
    const qx = t[h + 4], qy = t[h + 5], qz = t[h + 6], qw = t[h + 7];
    const ax = 2 * (qy * vz - qz * vy), ay = 2 * (qz * vx - qx * vz), az = 2 * (qx * vy - qy * vx);
    t[h] += vx + qw * ax + qy * az - qz * ay;
    t[h + 1] += vy + qw * ay + qz * ax - qx * az;
    t[h + 2] += vz + qw * az + qx * ay - qy * ax;
    c[o] = x; c[o + 1] = y; c[o + 2] = z;
    this.offsets(set, arena, slot);
    set.cullRadius[slot] = (far ? b[m + 3] : arena.cullRadius[mesh]) + slotDisplacement(set, materials, slot);
    markDirty(set, slot);
  }

  /** Writes the decode offset of every record of a slot: its mesh's, less the slot's centre. */
  private offsets(set: DynamicSet, arena: MeshArena, slot: number): void {
    const info = arena.meshInfo, mi = set.mesh[slot] * MESH_FLOATS + MI_POS_OFFSET, c = this.centre, o = slot * 3;
    let it = set.firstItem[slot];
    for (let s = 0, n = set.itemCount[slot]; s < n; s++, it = set.itemNext[it]) {
      const r = it * INSTANCE_FLOATS + I_POS_OFFSET;
      for (let k = 0; k < 3; k++) set.records[r + k] = info[mi + k] - c[o + k];
      markCold(set, it);
    }
  }
}
