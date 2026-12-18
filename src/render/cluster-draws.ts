// Per-view cuts of visible rigid instances. The visibility, material order and transform uploads have already
// been decided by dynamic-draws. Shadows and picking retain the original submesh independently of this view.
import { checkClusterMesh, type ClusterLodData } from '../core/cluster-lod.ts';
import type { ClusterVisibilitySource } from '../core/cluster-lod.ts';
import type { Camera } from '../scene-contract/camera.ts';
import type { MeshDesc } from '../scene-contract/content-types.ts';
import type { EditPlan } from '../scene-contract/edit-plan.ts';
import { createDrawList, DRAW_FIELDS, D_BIND_GROUP, D_FIRST_INSTANCE, D_GEOMETRY, D_INSTANCE_COUNT, D_PIPELINE,
  pushDraw, type DrawList } from './draw-list.ts';
import type { DynamicSet } from './dynamic-draws.ts';
import { STRETCH_FLOATS, TRANSFORM_FLOATS } from './instance-layout.ts';
import type { GeometryTable } from './meshes.ts';

interface Entry extends ClusterLodData {
  readonly state: Uint8Array;
  readonly head: Int32Array;
  readonly next: Int32Array;
  readonly stack: Int32Array;
  readonly chosen: Uint32Array;
  readonly splitRoots: boolean;
}

function entry(mesh: MeshDesc): Entry | undefined {
  const lod = mesh.clusterLod;
  if (!lod) return;
  const { groups, clusters, pixelError, radius } = lod;
  const data = { groups: groups.slice(), clusters: clusters.slice(), pixelError, radius };
  checkClusterMesh(mesh, data);
  let runs = 0;
  for (let k = 1; k < data.clusters.length; k += 4) {
    if (data.clusters[k] === -1 && (k === 1 || data.clusters[k - 4] !== -1)) runs++;
  }
  // Index the clusters consumed by each simplification. Slot zero is the virtual consumer of all roots.
  const n = groups.length / 5, size = clusters.length / 4;
  const head = new Int32Array(n + 1).fill(-1), next = new Int32Array(size);
  for (let k = size - 1; k >= 0; k--) {
    const slot = clusters[k * 4 + 1] + 1;
    next[k] = head[slot];
    head[slot] = k;
  }
  return { ...data, state: new Uint8Array(n), splitRoots: runs > 1, head, next,
    stack: new Int32Array(n + 1), chosen: new Uint32Array(Math.ceil(size / 32)) };
}

function ranges(size: number): DrawList {
  const list = createDrawList(size);
  list.ranges = new Uint32Array(2 * size);
  return list;
}

// Rotate the eye and forward direction into instance coordinates once. The group loop then needs
// only the three scale products, a translation and a dot, including on a non-uniformly scaled mirror.
function inverseRotate(out: Float64Array, i: number, tr: Float32Array, o: number, x: number, y: number, z: number): void {
  const a = -tr[o + 4], b = -tr[o + 5], c = -tr[o + 6], d = tr[o + 7];
  const u = 2 * (b * z - c * y), v = 2 * (c * x - a * z), w = 2 * (a * y - b * x);
  out[i] = x + d * u + b * w - c * v;
  out[i + 1] = y + d * v + c * u - a * w;
  out[i + 2] = z + d * w + a * v - b * u;
}

export class ClusterDraws {
  private readonly content = new Map<number, Entry>();
  private readonly rows: (Entry | undefined)[] = [];
  private readonly pending = new WeakMap<EditPlan, Map<number, Entry | undefined>>();
  private readonly local = new Float64Array(6);
  private readonly visibility?: ClusterVisibilitySource;
  private spare = ranges(0);

  constructor(meshes: readonly MeshDesc[], visibility?: ClusterVisibilitySource) {
    this.visibility = visibility;
    for (let i = 0; i < meshes.length; i++) {
      const e = entry(meshes[i]);
      if (e) { this.content.set(i, e); this.rows[i] = e; }
    }
  }

  stage(plan: EditPlan): void {
    const changes = new Map<number, Entry | undefined>();
    for (let i = 0; i < plan.addMeshes.descs.length; i++) {
      changes.set(plan.addMeshes.first + i, entry(plan.addMeshes.descs[i]));
    }
    for (const r of plan.replaceMeshes) changes.set(r.index, entry(r.desc));
    for (const r of plan.updateMeshes) {
      if (this.content.has(r.index)) throw new RangeError('Replace the cluster mesh to rebuild its error bounds');
    }
    for (const i of plan.release.meshes) changes.set(i, undefined);
    this.pending.set(plan, changes);
  }

  publish(plan: EditPlan, arena?: readonly number[]): void {
    const changes = this.pending.get(plan);
    if (!changes?.size) return;
    this.pending.delete(plan);
    for (const [i, e] of changes) {
      if (e) this.content.set(i, e);
      else this.content.delete(i);
    }
    this.rows.length = 0;
    for (const [i, e] of this.content) this.rows[arena?.[i] ?? i] = e;
  }

  private select(e: Entry, set: DynamicSet, h: number, camera: Camera, factor: number): number {
    const tr = set.transforms, o = h * TRANSFORM_FLOATS, s = tr[o + 3], st = set.st, j = h * STRETCH_FLOATS;
    const r = st?.capable[h] ? st.ratios : undefined, m = this.local, eye = camera.position, v = camera.view;
    if (this.visibility?.hidden(tr[o], tr[o + 1], tr[o + 2], set.cullRadius[h] * s)) return -1;
    const g = e.groups, ortho = camera.projection === 'orthographic';
    const sx = s * (r?.[j] ?? 1), sy = s * (r?.[j + 1] ?? 1), sz = s * (r?.[j + 2] ?? 1);
    if (!ortho) {
      inverseRotate(m, 0, tr, o, eye[0] - tr[o], eye[1] - tr[o + 1], eye[2] - tr[o + 2]);
      inverseRotate(m, 3, tr, o, -v[2], -v[6], -v[10]);
    }
    // A group contains the bounds and error of all its producers. Descend only through rejected groups.
    // Shared inputs can be reached through several parents, but each group is decided and queued just once.
    const { state, chosen, stack, head, next, clusters } = e;
    state.fill(0);
    chosen.fill(0);
    stack[0] = 0;
    let top = 1, rejected = false, accepted = false;
    while (top > 0) {
      for (let k = head[stack[--top]]; k !== -1; k = next[k]) {
        const id = clusters[k * 4];
        if (id >= 0 && !state[id]) {
          const i = id * 5, error = g[i + 4] * s * factor;
          let accept = error <= e.pixelError;
          if (!ortho) {
            const radius = g[i + 3] * s;
            const x = g[i] * sx - m[0], y = g[i + 1] * sy - m[1], z = g[i + 2] * sz - m[2];
            const depth = x * m[3] + y * m[4] + z * m[5], closest = depth - radius;
            const lateral = Math.sqrt(Math.max(0, x * x + y * y + z * z - depth * depth)) + radius;
            accept = closest > camera.near && error * Math.sqrt(1 + (lateral / closest) ** 2) <= e.pixelError * closest;
          }
          if (accept) {
            state[id] = 1;
            accepted = true;
          } else {
            state[id] = 2;
            stack[top++] = id + 1;
            rejected = true;
          }
        }
        if (id < 0 || state[id] === 1) chosen[k >>> 5] |= 1 << (k & 31);
      }
    }
    return !accepted ? 0 : rejected ? 1 : 2;
  }

  private emit(src: Uint32Array, o: number, first: number, n: number, start: number, count: number): void {
    let dst = this.spare;
    if (dst.count === dst.capacity) {
      const larger = ranges(Math.max(16, 2 * dst.capacity));
      larger.data.set(dst.data);
      larger.ranges!.set(dst.ranges!);
      larger.count = dst.count;
      this.spare = dst = larger;
    }
    dst.ranges![dst.count * 2] = start;
    dst.ranges![dst.count * 2 + 1] = count;
    pushDraw(dst, src[o + D_PIPELINE], src[o + D_BIND_GROUP], src[o + D_GEOMETRY], first, n);
  }

  prepare(set: DynamicSet, g: GeometryTable, camera: Camera, width: number, height: number, mask = -1): void {
    this.visibility?.begin(camera.viewProj, mask);
    const list = set.list, src = list.data;
    const factor = Math.max(height, width / camera.aspect) /
      (camera.projection === 'orthographic' ? camera.height : 2 * Math.tan(camera.fovY / 2));
    if (this.spare.capacity < set.drawOrder.length || !this.spare.ranges) this.spare = ranges(set.drawOrder.length);
    this.spare.count = 0;
    const glass = set.glassStart, opaque = set.opaqueEnd;
    let indices = 0;
    for (let i = 0; i <= list.count; i++) {
      if (i === glass) set.glassStart = this.spare.count;
      if (i === opaque) set.opaqueEnd = this.spare.count;
      if (i === list.count) break;
      const o = i * DRAW_FIELDS, geo = src[o + D_GEOMETRY], e = this.rows[g.mesh[geo]];
      const first = src[o + D_FIRST_INSTANCE], n = src[o + D_INSTANCE_COUNT], base = g.firstIndex[geo], full = g.indexCount[geo];
      if (!e?.pixelError) {
        this.emit(src, o, first, n, base, full);
        indices += full * n;
        continue;
      }
      const c = e.clusters;
      let run = first, previous = -1;
      for (let j = first; j <= first + n; j++) {
        const selected = j === first + n ? -1 : this.select(e, set, set.itemInstance[set.drawOrder[j]], camera, factor);
        // Group contiguous all-leaf and all-root instances. A partial cut is emitted immediately, before
        // select overwrites the scratch bits. Equal instance order preserves blended draw ordering.
        if (previous !== -1 && selected !== previous) {
          if (previous === 0) {
            this.emit(src, o, run, j - run, base, full);
            indices += full * (j - run);
          } else {
            for (let k = 0; k < c.length; k += 4) {
              if (c[k + 1] !== -1) continue;
              const start = c[k + 2];
              let count = c[k + 3];
              while (k + 4 < c.length && c[k + 5] === -1) { k += 4; count += c[k + 3]; }
              this.emit(src, o, run, j - run, base + start, count);
              indices += count * (j - run);
            }
          }
        }
        if (selected !== previous) run = j;
        // An instanced draw per disjoint root would interleave far and near translucent surfaces.
        if (selected === 1 || (selected === 2 && i >= opaque && e.splitRoots)) {
          // Restore index order even if two parents shared a producer. Join consecutive index ranges.
          let start = 0, count = 0;
          for (let word = 0; word < e.chosen.length; word++) {
            for (let bits = e.chosen[word]; bits; bits &= bits - 1) {
              const k = 4 * (word * 32 + 31 - Math.clz32(bits & -bits));
              if (count && start + count !== c[k + 2]) {
                this.emit(src, o, j, 1, base + start, count);
                count = 0;
              }
              if (!count) start = c[k + 2];
              count += c[k + 3];
              indices += c[k + 3];
            }
          }
          if (count) this.emit(src, o, j, 1, base + start, count);
          previous = -1;
        } else previous = selected;
      }
    }
    set.triangles = indices / 3;
    set.list = this.spare;
    this.spare = list;
  }
}
