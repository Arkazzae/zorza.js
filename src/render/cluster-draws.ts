// Per-view cuts of visible rigid instances. The visibility, material order and transform uploads have already
// been decided by dynamic-draws. Shadows and picking retain the original submesh independently of this view.
import { checkClusterMesh, type ClusterLodData, type ClusterResidency } from '../core/cluster-lod.ts';
import type { ClusterVisibilitySource } from '../core/cluster-lod.ts';
import type { Camera } from '../scene-contract/camera.ts';
import type { MeshDesc } from '../scene-contract/content-types.ts';
import type { EditPlan } from '../scene-contract/edit-plan.ts';
import { createDrawList, DRAW_FIELDS, D_BIND_GROUP, D_FIRST_INSTANCE, D_GEOMETRY, D_INSTANCE_COUNT, D_PIPELINE,
  pushDraw, type DrawList } from './draw-list.ts';
import type { DrawResources } from './draw-list.ts';
import type { GlBuffer } from '../gpu/resources.ts';
import type { DynamicSet } from './dynamic-draws.ts';
import { STRETCH_FLOATS, TRANSFORM_FLOATS } from './instance-layout.ts';
import type { GeometryTable, MeshArena } from './meshes.ts';

interface Entry extends ClusterLodData {
  readonly state: Uint8Array;
  readonly head: Int32Array;
  readonly next: Int32Array;
  readonly stack: Int32Array;
  readonly chosen: Uint32Array;
  readonly splitRoots: boolean;
  readonly paged?: Paged;
}

/** A group-paged mesh: its pool bytes, and the slot versions this scene's buffers hold. */
interface Paged extends ClusterResidency {
  readonly vertices: Uint8Array;
  readonly indexBytes: Uint8Array;
  readonly seen: Uint32Array;
  /** The geometry row and offsets the versions were written at. */
  row: number;
  firstIndex: number;
  baseVertex: number;
}

/** Where a paged mesh's slots are written: WebGPU's device and draw buffers, or the WebGL 2 context and arena. */
export type ClusterDevice = GPUDevice | WebGL2RenderingContext;
export type ClusterBuffers = Pick<DrawResources, 'vertexBuffers' | 'indexBuffers' | 'vertexPages' | 'indexPages'> | {
  readonly arena: MeshArena<GlBuffer>;
  readonly vertexPages: readonly (GlBuffer | null)[];
};

/** Writes `length` bytes of `source` into the vertex or index buffer of arena slot `slot`. */
function write(device: ClusterDevice, buffers: ClusterBuffers, index: boolean, slot: number, offset: number, source: Uint8Array,
  sourceOffset: number, length: number): void {
  if ('queue' in device) {
    const r = buffers as Pick<DrawResources, 'vertexBuffers' | 'indexBuffers' | 'vertexPages' | 'indexPages'>;
    const buffer = index ? (slot < 2 ? r.indexBuffers[slot] : r.indexPages![slot]) : (slot < 2 ? r.vertexBuffers[slot] : r.vertexPages![slot]);
    device.queue.writeBuffer(buffer!, offset, source as Uint8Array<ArrayBuffer>, sourceOffset, length);
    return;
  }
  const gl = buffers as Extract<ClusterBuffers, { arena: unknown }>;
  const buffer = (index ? gl.arena.indexBuffers : gl.vertexPages)[slot];
  // The copy target leaves vertex arrays' bindings alone.
  device.bindBuffer(device.COPY_WRITE_BUFFER, buffer!.handle);
  device.bufferSubData(device.COPY_WRITE_BUFFER, offset, source, sourceOffset, length);
  device.bindBuffer(device.COPY_WRITE_BUFFER, null);
}

function entry(mesh: MeshDesc): Entry | undefined {
  const lod = mesh.clusterLod;
  if (!lod) return;
  const { groups, clusters, pixelError, radius, residency, caster } = lod;
  // A paged mesh's tables were checked when its stream opened, and its cluster offsets stay live.
  const data = residency ? { groups, clusters, pixelError, radius }
    : { groups: groups.slice(), clusters: clusters.slice(), pixelError, radius, caster };
  if (!residency) checkClusterMesh(mesh, data);
  const paged = residency && { ...residency, vertices: mesh.vertices, indexBytes: mesh.indices,
    seen: new Uint32Array(residency.slotVersion.length), row: -1, firstIndex: 0, baseVertex: 0 };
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
  // A paged mesh marks its chosen clusters by their place in the pool, so that neighbours there join into one range.
  const places = paged === undefined ? size : paged.clusterAt.length;
  return { ...data, state: new Uint8Array(n), splitRoots: runs > 1, head, next,
    stack: new Int32Array(n + 1), chosen: new Uint32Array(Math.ceil(places / 32)), paged };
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
  /** The eye and forward axis in instance coordinates, then pixels per unit at depth one: a double passed as an argument is boxed. */
  private readonly local = new Float64Array(7);
  private readonly visibility?: ClusterVisibilitySource;
  private spare = ranges(0);
  /** Arena indices of the group-paged meshes. */
  private readonly paged: number[] = [];

  constructor(meshes: readonly MeshDesc[], visibility?: ClusterVisibilitySource) {
    this.visibility = visibility;
    for (let i = 0; i < meshes.length; i++) {
      const e = entry(meshes[i]);
      if (e) { this.content.set(i, e); this.rows[i] = e; }
      if (e?.paged) this.paged.push(i);
    }
  }

  stage(plan: EditPlan): void {
    const changes = new Map<number, Entry | undefined>();
    for (const d of [...plan.addMeshes.descs, ...plan.replaceMeshes.map(r => r.desc)]) {
      if (d.clusterLod?.residency) throw new RangeError(`Give the group-paged mesh ${d.name} to createScene; edits do not place it yet`);
    }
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
    this.rows.length = this.paged.length = 0;
    for (const [i, e] of this.content) {
      this.rows[arena?.[i] ?? i] = e;
      if (e.paged) this.paged.push(arena?.[i] ?? i);
    }
  }

  /**
   * Copies the slots that changed since this scene's buffers were written, before any cut of the frame reads them.
   * A mesh that moved in the arena is written whole again.
   */
  private upload(g: GeometryTable, device: ClusterDevice, buffers: ClusterBuffers): void {
    for (let k = 0; k < this.paged.length; k++) {
      const mesh = this.paged[k], p = this.rows[mesh]?.paged;
      if (p === undefined) continue;
      let row = p.row;
      if (row < 0 || row >= g.count || g.mesh[row] !== mesh) {
        row = 0;
        while (row < g.count && g.mesh[row] !== mesh) row++;
        if (row === g.count) continue;
      }
      const base = g.baseVertex[row], first = g.firstIndex[row];
      if (row !== p.row || base !== p.baseVertex || first !== p.firstIndex) {
        p.seen.fill(0);
        p.row = row;
        p.baseVertex = base;
        p.firstIndex = first;
      }
      for (let s = 0; s < p.seen.length; s++) {
        if (p.seen[s] === p.slotVersion[s]) continue;
        p.seen[s] = p.slotVersion[s];
        const v = s * p.slotVertices * 24, i = s * p.slotIndices * 4;
        write(device, buffers, false, g.vertexSlot[row], base * 24 + v, p.vertices, v, p.slotVertexCount[s] * 24);
        write(device, buffers, true, g.indexSlot[row], first * 4 + i, p.indexBytes, i, p.slotIndexCount[s] * 4);
      }
    }
  }

  private select(e: Entry, set: DynamicSet, h: number, camera: Camera): number {
    const tr = set.transforms, o = h * TRANSFORM_FLOATS, s = tr[o + 3], st = set.st, j = h * STRETCH_FLOATS;
    const r = st?.capable[h] ? st.ratios : undefined, m = this.local, eye = camera.position, v = camera.view;
    if (this.visibility?.hidden(tr[o], tr[o + 1], tr[o + 2], set.cullRadius[h] * s)) return -1;
    const factor = m[6];
    const g = e.groups, ortho = camera.projection === 'orthographic';
    const sx = s * (r?.[j] ?? 1), sy = s * (r?.[j + 1] ?? 1), sz = s * (r?.[j + 2] ?? 1);
    if (!ortho) {
      inverseRotate(m, 0, tr, o, eye[0] - tr[o], eye[1] - tr[o + 1], eye[2] - tr[o + 2]);
      inverseRotate(m, 3, tr, o, -v[2], -v[6], -v[10]);
    }
    // A group contains the bounds and error of all its producers. Descend only through rejected groups.
    // Shared inputs can be reached through several parents, but each group is decided and queued just once.
    const { state, chosen, stack, head, next, clusters, paged } = e;
    state.fill(0);
    chosen.fill(0);
    stack[0] = 0;
    let top = 1, rejected = false, accepted = false;
    while (top > 0) {
      for (let k = head[stack[--top]]; k !== -1; k = next[k]) {
        const id = clusters[k * 4];
        if (id >= 0 && !state[id]) {
          const i = id * 5, error = g[i + 4] * s * factor;
          let accept = error <= e.pixelError, pixels = error;
          if (!ortho) {
            const radius = g[i + 3] * s;
            const x = g[i] * sx - m[0], y = g[i + 1] * sy - m[1], z = g[i + 2] * sz - m[2];
            const depth = x * m[3] + y * m[4] + z * m[5], closest = depth - radius;
            const lateral = Math.sqrt(Math.max(0, x * x + y * y + z * z - depth * depth)) + radius;
            const slant = error * Math.sqrt(1 + (lateral / closest) ** 2);
            accept = closest > camera.near && slant <= e.pixelError * closest;
            // A group that reaches the near plane outranks every other request.
            pixels = closest > camera.near ? slant / closest : 1e30;
          }
          if (paged !== undefined && !accept) {
            if (paged.eligible[id]) paged.used[id] = Math.max(paged.used[id], pixels);
            else {
              paged.wanted[id] = Math.max(paged.wanted[id], pixels);
              accept = true;
            }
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
        if (id < 0 || state[id] === 1) {
          const at = paged === undefined ? k : paged.clusterPlace[k];
          chosen[at >>> 5] |= 1 << (at & 31);
        }
      }
    }
    // A paged mesh's full range is its root cut, so its leaves are emitted from the table like any other cut.
    return !accepted ? (paged === undefined ? 0 : 1) : rejected ? 1 : 2;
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

  /**
   * Gives a shadow view's draws their index ranges: a mesh with a caster cut (ClusterLodData.caster) casts that cut,
   * every other draw its whole geometry. A list that never held such a mesh stays without ranges.
   */
  cast(list: DrawList, g: GeometryTable): void {
    const d = list.data;
    let ranges = list.ranges;
    for (let i = 0; i < list.count; i++) {
      const geo = d[i * DRAW_FIELDS + D_GEOMETRY], cut = this.rows[g.mesh[geo]]?.caster;
      if (ranges === undefined) {
        if (cut === undefined) continue;
        ranges = list.ranges = new Uint32Array(2 * list.capacity);
        // Start over: the draws before this one need their ranges too.
        i = -1;
        continue;
      }
      ranges[2 * i] = g.firstIndex[geo] + (cut === undefined ? 0 : cut[0]);
      ranges[2 * i + 1] = cut === undefined ? g.indexCount[geo] : cut[1];
    }
  }

  /** Without a `device` nothing is written; a renderer passes it and its `buffers`. */
  prepare(set: DynamicSet, g: GeometryTable, camera: Camera, width: number, height: number, mask = -1,
    device?: ClusterDevice, buffers?: ClusterBuffers): void {
    if (device !== undefined) this.upload(g, device, buffers!);
    this.visibility?.begin(camera.viewProj, mask);
    const list = set.list, src = list.data;
    this.local[6] = Math.max(height, width / camera.aspect) /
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
      if (e === undefined || (!e.pixelError && e.paged === undefined)) {
        this.emit(src, o, first, n, base, full);
        indices += full * n;
        continue;
      }
      const c = e.clusters;
      let run = first, previous = -1;
      for (let j = first; j <= first + n; j++) {
        const selected = j === first + n ? -1 : this.select(e, set, set.itemInstance[set.drawOrder[j]], camera);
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
              while (k + 4 < c.length && c[k + 5] === -1 && c[k + 6] === start + count) { k += 4; count += c[k + 3]; }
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
              const at = word * 32 + 31 - Math.clz32(bits & -bits), k = 4 * (e.paged === undefined ? at : e.paged.clusterAt[at]);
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
