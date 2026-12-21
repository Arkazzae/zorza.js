import { fail } from '../../core/assert.ts';
import type { BottomTree } from './bottom.ts';
import { TreeBuilder } from './build.ts';
import {
  INSTANCE_DOUBLES, INSTANCE_IDENTITY, INSTANCE_MIRRORED, INSTANCE_WORDS, NODE_COUNT, NODE_FIRST, NODE_WORDS, PAD_SCALE,
  storeDown, storeUp, TRIANGLE_MESH, TRIANGLE_WORDS,
} from './layout.ts';

/**
 * Bound on the magnitude of a position or scale component: 2^128 − 2^103, below which rounding to f32 stays finite,
 * as the GI producer checks its poses (FLOAT32_LIMIT in gi/geometry.ts).
 */
const LIMIT = 3.4028235677973366e38;

/**
 * Two-level scene: bottom trees concatenated into one node array and one triangle array, then a top tree over
 * instance boxes in the same node array. This is the buffer pair the WGSL traversal will bind.
 *
 * Instances carry an affine map. The traversal moves the ray into instance space as M (o − p) and M d without
 * normalising the direction, so a hit's distance is the same parameter in both spaces and stays in world units.
 * The top tree is rebuilt from scratch, without refitting, on the first trace after any instance moves. The rebuild
 * allocates nothing, so a moving instance can be set every frame.
 */
export class TraceScene {
  readonly meshCount: number;
  readonly instanceCount: number;
  readonly nodes: Float32Array;
  readonly nodeWords: Uint32Array;
  readonly triangles: Float32Array;
  readonly triangleWords: Uint32Array;
  /** Node index of each mesh's bottom root, and the index of its first triangle record. */
  readonly meshRoots: Uint32Array;
  readonly meshTriangles: Uint32Array;
  /** INSTANCE_DOUBLES per instance: M (row-major world-to-object linear map), p, A = M⁻¹ (object-to-world). */
  readonly instances: Float64Array;
  /** INSTANCE_WORDS per instance: bottom root node, mesh, flags, 0. */
  readonly instanceWords: Int32Array;
  /** Node index of the top tree's root; the top tree occupies the records from here to the end. */
  readonly topRoot: number;
  /** Set by every transform change; the next trace rebuilds the top tree. */
  dirty = true;
  /** Counts transform changes, so a copy of the scene (the GPU's) knows when it is stale, whoever committed. */
  revision = 0;
  readonly #builder: TreeBuilder;
  readonly #boxes: Float32Array;
  readonly #boxWords: Uint32Array;
  readonly #topNodes: Float32Array;
  readonly #topWords: Uint32Array;
  readonly #corner = new Float64Array(6);

  /** `instanceMeshes[i]` is the mesh drawn by instance i. Every instance starts at the identity. */
  constructor(meshes: readonly BottomTree[], instanceMeshes: ArrayLike<number>) {
    this.meshCount = meshes.length;
    const instanceCount = this.instanceCount = instanceMeshes.length;
    let nodeCount = 0, triangleCount = 0;
    for (const mesh of meshes) { nodeCount += mesh.nodeCount; triangleCount += mesh.triangleCount; }
    const topCount = Math.max(1, 2 * instanceCount - 1);
    this.topRoot = nodeCount;
    this.nodes = new Float32Array((nodeCount + topCount) * NODE_WORDS);
    this.nodeWords = new Uint32Array(this.nodes.buffer);
    this.triangles = new Float32Array(triangleCount * TRIANGLE_WORDS);
    this.triangleWords = new Uint32Array(this.triangles.buffer);
    this.meshRoots = new Uint32Array(meshes.length);
    this.meshTriangles = new Uint32Array(meshes.length);
    let nodeBase = 0, triangleBase = 0;
    for (let m = 0; m < meshes.length; m++) {
      const mesh = meshes[m];
      this.meshRoots[m] = nodeBase;
      this.meshTriangles[m] = triangleBase;
      this.nodes.set(mesh.nodes, nodeBase * NODE_WORDS);
      for (let i = 0; i < mesh.nodeCount; i++) {
        const o = (nodeBase + i) * NODE_WORDS;
        this.nodeWords[o + NODE_FIRST] += this.nodeWords[o + NODE_COUNT] === 0 ? nodeBase : triangleBase;
      }
      this.triangles.set(mesh.triangles, triangleBase * TRIANGLE_WORDS);
      for (let i = 0; i < mesh.triangleCount; i++) this.triangleWords[(triangleBase + i) * TRIANGLE_WORDS + TRIANGLE_MESH] = m;
      nodeBase += mesh.nodeCount;
      triangleBase += mesh.triangleCount;
    }
    this.instances = new Float64Array(instanceCount * INSTANCE_DOUBLES);
    this.instanceWords = new Int32Array(instanceCount * INSTANCE_WORDS);
    for (let i = 0; i < instanceCount; i++) {
      const mesh = instanceMeshes[i];
      if (!Number.isInteger(mesh) || mesh < 0 || mesh >= meshes.length) fail('Trace instance names a mesh outside the scene');
      const o = i * INSTANCE_DOUBLES, w = i * INSTANCE_WORDS;
      this.instances[o] = this.instances[o + 4] = this.instances[o + 8] = 1;
      this.instances[o + 12] = this.instances[o + 16] = this.instances[o + 20] = 1;
      this.instanceWords[w] = this.meshRoots[mesh];
      this.instanceWords[w + 1] = mesh;
      this.instanceWords[w + 2] = INSTANCE_IDENTITY;
    }
    this.#builder = new TreeBuilder(instanceCount);
    this.#boxes = new Float32Array(instanceCount * 6);
    this.#boxWords = new Uint32Array(this.#boxes.buffer);
    this.#topNodes = this.nodes.subarray(this.topRoot * NODE_WORDS);
    this.#topWords = this.nodeWords.subarray(this.topRoot * NODE_WORDS);
  }

  /**
   * Places an instance with a rotation (row-major 3 × 3, object to world, assumed orthonormal) and a translation,
   * keeping the caller's matrix entries bit for bit: M is its transpose. `rotated` false marks the identity, which
   * skips the multiplication. This is the map of a GI mesh (DiffuseMesh.rotation and .position).
   */
  setRigid(instance: number, position: ArrayLike<number>, rotation: ArrayLike<number>, rotated: boolean): void {
    this.#check(instance);
    const px = position[0], py = position[1], pz = position[2];
    if (!(px > -LIMIT && px < LIMIT && py > -LIMIT && py < LIMIT && pz > -LIMIT && pz < LIMIT)) fail('Trace instance position contains an invalid component');
    const x = this.instances, o = instance * INSTANCE_DOUBLES;
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 3; c++) {
        const value = rotation[r * 3 + c];
        if (!(value > -2 && value < 2)) fail('Trace instance rotation contains an invalid component');
        x[o + c * 3 + r] = value;
        x[o + 12 + r * 3 + c] = value;
      }
    }
    x[o + 9] = px; x[o + 10] = py; x[o + 11] = pz;
    this.instanceWords[instance * INSTANCE_WORDS + 2] = rotated ? 0 : INSTANCE_IDENTITY;
    this.dirty = true;
    this.revision++;
  }

  /**
   * Places an instance by translation, rotation quaternion [x, y, z, w] and per-axis scale: object to world is
   * p + R S. A negative scale product mirrors the instance; the traversal then flips the side it reports.
   */
  setTransform(instance: number, position: ArrayLike<number>, rotation: ArrayLike<number>, scale: ArrayLike<number>): void {
    this.#check(instance);
    const px = position[0], py = position[1], pz = position[2];
    if (!(px > -LIMIT && px < LIMIT && py > -LIMIT && py < LIMIT && pz > -LIMIT && pz < LIMIT)) fail('Trace instance position contains an invalid component');
    const qx = rotation[0], qy = rotation[1], qz = rotation[2], qw = rotation[3];
    const length = Math.sqrt(qx * qx + qy * qy + qz * qz + qw * qw);
    if (!(length > 0 && length < Infinity)) fail('Trace instance rotation must be a nonzero finite quaternion');
    const sx = scale[0], sy = scale[1], sz = scale[2];
    if (!(sx > -LIMIT && sx < LIMIT && sy > -LIMIT && sy < LIMIT && sz > -LIMIT && sz < LIMIT && sx !== 0 && sy !== 0 && sz !== 0)) {
      fail('Trace instance scale must be finite and nonzero');
    }
    const x = qx / length, y = qy / length, z = qz / length, w = qw / length;
    const r0 = 1 - 2 * (y * y + z * z), r1 = 2 * (x * y - z * w), r2 = 2 * (x * z + y * w);
    const r3 = 2 * (x * y + z * w), r4 = 1 - 2 * (x * x + z * z), r5 = 2 * (y * z - x * w);
    const r6 = 2 * (x * z - y * w), r7 = 2 * (y * z + x * w), r8 = 1 - 2 * (x * x + y * y);
    const t = this.instances, o = instance * INSTANCE_DOUBLES;
    // A = R S: column c of R scaled by s_c. M = S⁻¹ Rᵀ: row r of Rᵀ divided by s_r.
    t[o + 12] = r0 * sx; t[o + 13] = r1 * sy; t[o + 14] = r2 * sz;
    t[o + 15] = r3 * sx; t[o + 16] = r4 * sy; t[o + 17] = r5 * sz;
    t[o + 18] = r6 * sx; t[o + 19] = r7 * sy; t[o + 20] = r8 * sz;
    t[o] = r0 / sx; t[o + 1] = r3 / sx; t[o + 2] = r6 / sx;
    t[o + 3] = r1 / sy; t[o + 4] = r4 / sy; t[o + 5] = r7 / sy;
    t[o + 6] = r2 / sz; t[o + 7] = r5 / sz; t[o + 8] = r8 / sz;
    t[o + 9] = px; t[o + 10] = py; t[o + 11] = pz;
    const identity = t[o] === 1 && t[o + 1] === 0 && t[o + 2] === 0 && t[o + 3] === 0 && t[o + 4] === 1 && t[o + 5] === 0
      && t[o + 6] === 0 && t[o + 7] === 0 && t[o + 8] === 1;
    const mirrored = (sx < 0) !== (sy < 0) !== (sz < 0);
    this.instanceWords[instance * INSTANCE_WORDS + 2] = (identity ? INSTANCE_IDENTITY : 0) | (mirrored ? INSTANCE_MIRRORED : 0);
    this.dirty = true;
    this.revision++;
  }

  /** Rebuilds the top tree from the instances' current boxes. The trace calls it when the scene is dirty. */
  commit(): void {
    const n = this.instanceCount, nodes = this.#topNodes, words = this.#topWords, corner = this.#corner;
    this.dirty = false;
    if (n === 0) {
      // An inverted box that no slab test accepts.
      nodes[0] = nodes[1] = nodes[2] = 1;
      nodes[4] = nodes[5] = nodes[6] = -1;
      words[NODE_FIRST] = 0; words[NODE_COUNT] = 1;
      return;
    }
    const t = this.instances, boxes = this.#boxes, boxWords = this.#boxWords, local = this.nodes;
    for (let i = 0; i < n; i++) {
      const o = i * INSTANCE_DOUBLES, root = this.instanceWords[i * INSTANCE_WORDS] * NODE_WORDS;
      let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
      for (let k = 0; k < 8; k++) {
        const x = local[root + ((k & 1) !== 0 ? 4 : 0)], y = local[root + 1 + ((k & 2) !== 0 ? 4 : 0)];
        const z = local[root + 2 + ((k & 4) !== 0 ? 4 : 0)];
        const wx = t[o + 12] * x + t[o + 13] * y + t[o + 14] * z + t[o + 9];
        const wy = t[o + 15] * x + t[o + 16] * y + t[o + 17] * z + t[o + 10];
        const wz = t[o + 18] * x + t[o + 19] * y + t[o + 20] * z + t[o + 11];
        if (wx < minX) minX = wx;
        if (wx > maxX) maxX = wx;
        if (wy < minY) minY = wy;
        if (wy > maxY) maxY = wy;
        if (wz < minZ) minZ = wz;
        if (wz > maxZ) maxZ = wz;
      }
      // The traversal maps the ray rather than the box, with its own rounding: widen as a bottom tree is widened.
      let largest = maxX > -minX ? maxX : -minX;
      if (maxY > largest) largest = maxY;
      if (-minY > largest) largest = -minY;
      if (maxZ > largest) largest = maxZ;
      if (-minZ > largest) largest = -minZ;
      const pad = largest * PAD_SCALE;
      corner[0] = minX - pad; corner[1] = minY - pad; corner[2] = minZ - pad;
      corner[3] = maxX + pad; corner[4] = maxY + pad; corner[5] = maxZ + pad;
      const b = i * 6;
      storeDown(corner, 0, boxes, boxWords, b); storeDown(corner, 1, boxes, boxWords, b + 1); storeDown(corner, 2, boxes, boxWords, b + 2);
      storeUp(corner, 3, boxes, boxWords, b + 3); storeUp(corner, 4, boxes, boxWords, b + 4); storeUp(corner, 5, boxes, boxWords, b + 5);
    }
    const builder = this.#builder, count = builder.build(boxes, n, nodes, words, 1, 0), order = builder.order;
    for (let i = 0; i < count; i++) {
      const o = i * NODE_WORDS, first = words[o + NODE_FIRST] | 0;
      // Interior: relocate the child index. Leaf: one instance, named directly.
      words[o + NODE_FIRST] = (words[o + NODE_COUNT] | 0) === 0 ? first + this.topRoot : order[first] | 0;
    }
  }

  /** Depth of the top tree built by the last commit. */
  get topDepth(): number {
    return this.#builder.depth;
  }

  #check(instance: number): void {
    if (!Number.isInteger(instance) || instance < 0 || instance >= this.instanceCount) fail('Trace instance index is outside the scene');
  }
}

/**
 * Writes the WGSL instance records of layout.ts, 16 words per instance: three rows (M row, p component) as f32,
 * then (root node, mesh, flags, 0) as u32.
 */
export function writeInstanceRecords(scene: TraceScene, floats: Float32Array, words: Uint32Array): void {
  const t = scene.instances, w = scene.instanceWords;
  for (let i = 0; i < scene.instanceCount; i++) {
    const o = i * INSTANCE_DOUBLES, r = i * 16;
    for (let row = 0; row < 3; row++) {
      floats[r + row * 4] = t[o + row * 3];
      floats[r + row * 4 + 1] = t[o + row * 3 + 1];
      floats[r + row * 4 + 2] = t[o + row * 3 + 2];
      floats[r + row * 4 + 3] = t[o + 9 + row];
    }
    words[r + 12] = w[i * INSTANCE_WORDS];
    words[r + 13] = w[i * INSTANCE_WORDS + 1];
    words[r + 14] = w[i * INSTANCE_WORDS + 2];
    words[r + 15] = 0;
  }
}
