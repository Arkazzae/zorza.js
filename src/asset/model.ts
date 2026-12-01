// Models built from parts: a tree of geometries (primitives.ts, or your own arrays), each placed with a position,
// rotation and scale as a three.js Object3D is, under groups that have transforms of their own, baked into one
// mesh with one submesh per material. Code written for three.js as Group → Mesh(geometry, material) with
// position, rotation and scale maps onto it one call per mesh:
//
//   const cart = createModel();
//   cart.add(box(2, 0.5, 1), { position: [0, 0.6, 0], material: 0, color: 0x8b5a2b });
//   const wheels = cart.group({ position: [0, 0.35, 0] });
//   for (const x of [-0.7, 0.7]) for (const z of [-0.55, 0.55]) {
//     wheels.add(cylinder(0.35, 0.35, 0.1, 16), { position: [x, 0, z], rotation: [Math.PI / 2, 0, 0], material: 1 });
//   }
//   const mesh = cart.build('cart', { flat: true });   // a MeshDesc for SceneContent.meshes
//
// A part's vertex is placed as three places it: scale, then rotation, then position, then the same for each group
// above it. Normals go through the inverse transpose, so they stay perpendicular under a non-uniform scale, and a
// mirror (an odd number of negative scales) reverses the part's triangles so they stay counter-clockwise from
// outside. Everything is baked into one static mesh, drawn in one draw call per material: a part that has to move
// on its own at run time is a mesh of its own (build it from a model of its own and attach it with scene.attach).
// Load-time code: it allocates and validates, failing with an EngineError that names the part.
//
// quatFromEuler and the local matrix follow three.js r187's Quaternion.setFromEuler and Matrix4.compose, MIT
// License, Copyright © 2010-2026 three.js authors; full notice in THIRD_PARTY_NOTICES.md.

import { fail } from '../core/assert.ts';
import { srgbToLinear } from '../core/math/color.ts';
import type { EulerOrder } from '../core/math/quat.ts';
import type { MeshDesc } from '../render/content-types.ts';
import { buildMesh, type MeshInput, type SubmeshInput } from './mesh-builder.ts';
import type { GeometryGroup } from './primitives.ts';

/** The order of the three Euler angles, as three.js's Euler.order ('XYZ' is three's default and this one's). */
export type { EulerOrder };

/**
 * A colour: a 0xRRGGBB number or a '#rrggbb' or '#rgb' string in sRGB, converted to linear as three.js's Color
 * converts them, or linear [r, g, b] or [r, g, b, a] in [0, 1] (three's `new Color(r, g, b)` is linear too).
 */
export type ColorLike = number | string | ArrayLike<number>;

/**
 * Arrays a part is made from: a Geometry from primitives.ts, or your own. `indices` absent (or null) means
 * three vertices per triangle in order, as a three.js geometry without an index. `normals` absent: smooth normals,
 * area-weighted over the triangles at each vertex, computed after the part's transform. `uvs` absent: 0. `colors`:
 * linear vertex colours, 3 or 4 per vertex, floats in [0, 1] or bytes in a Uint8Array; they multiply the part's
 * `color`. `groups`: three's material groups, used when the part's `material` is an array.
 */
export interface GeometryInput {
  readonly positions: ArrayLike<number>;
  readonly indices?: ArrayLike<number> | null;
  readonly normals?: ArrayLike<number>;
  readonly uvs?: ArrayLike<number>;
  readonly colors?: ArrayLike<number>;
  readonly groups?: readonly GeometryGroup[];
}

/** Where a part or a group sits in its parent, as three.js's Object3D position, rotation (or quaternion) and scale. */
export interface Transform {
  /** x, y, z in metres (default 0, 0, 0). */
  readonly position?: ArrayLike<number>;
  /**
   * Euler angles in radians, [x, y, z] in the order 'XYZ' (three.js's default), or [x, y, z, order] as three's
   * Euler.toArray gives them. Not with `quaternion`.
   */
  readonly rotation?: ArrayLike<number> | readonly [number, number, number, EulerOrder];
  /** A rotation as a quaternion [x, y, z, w] (normalised here). Not with `rotation`. */
  readonly quaternion?: ArrayLike<number>;
  /** One factor, or [sx, sy, sz]; negative factors mirror, none may be 0 (default 1). */
  readonly scale?: number | ArrayLike<number>;
}

/** How a part is placed and drawn (model.add). */
export interface PartOptions extends Transform {
  /**
   * Index into SceneContent.materials (default 0). An array gives a material per geometry group, as three.js's
   * Mesh(geometry, [materials]): the triangles of a group with materialIndex k take material[k], and triangles in
   * no group are left out, as three leaves them undrawn.
   */
  readonly material?: number | readonly number[];
  /** Vertex colour of the whole part, multiplied with the geometry's own colours (see ColorLike). */
  readonly color?: ColorLike;
  /** Faceted normals for this part, overriding BuildOptions.flat (three.js's material.flatShading). */
  readonly flat?: boolean;
}

/** How a model is turned into a mesh (model.build, model.toMeshInput). */
export interface BuildOptions {
  /**
   * Faceted shading: every triangle gets vertices of its own with its face normal, as three.js's
   * `flatShading: true` looks, at three vertices per triangle. Triangles of zero area are left out. Default false.
   */
  readonly flat?: boolean;
  /**
   * Write vertex colours (MeshDesc.vertexColors): every vertex's part colour times its geometry colour, white where
   * neither is given. Default: when any part or geometry in the model has a colour. They multiply the material's
   * base colour, so give the materials of coloured parts a white base colour.
   */
  readonly colors?: boolean;
  /** build only: passed to buildMesh, for a model of more than 65 535 vertices (uint32 indices). */
  readonly wideIndices?: boolean;
}

/** What model.toMeshInput gives: a MeshInput whose arrays are typed arrays, every attribute present. */
export interface BakedMeshInput extends MeshInput {
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  readonly uvs: Float32Array;
  readonly indices: Uint32Array;
  /** Present when BuildOptions.colors is on (see there). */
  readonly colors?: Float32Array;
  readonly submeshes: readonly SubmeshInput[];
}

/** A model, or a group inside one: parts and groups placed in its space. createModel() makes the root. */
export interface Model {
  /**
   * Adds a part, the geometry placed by `options`, and returns this model (so calls chain). Given a model instead of
   * a geometry, adds that model's parts under `options`' transform; a model may be added at several places (each
   * reads it when this one is built), but never inside itself. The geometry's arrays are read when the model is
   * built.
   */
  add(part: GeometryInput | Model, options?: PartOptions): Model;
  /** Adds an empty group placed by `options` and returns it, to add parts in its space (three.js's Group). */
  group(options?: Transform): Model;
  /** The baked arrays and submeshes, as buildMesh takes them: for buildMeshes, or to change before building. */
  toMeshInput(name: string, options?: BuildOptions): BakedMeshInput;
  /** buildMesh(toMeshInput(name, options)): the mesh, for SceneContent.meshes. */
  build(name: string, options?: BuildOptions): MeshDesc;
}

// ---------------------------------------------------------------------------
// Transforms: 3×4 affine matrices, row-major [r00 r01 r02 tx, r10 r11 r12 ty, r20 r21 r22 tz], in float64.

type Affine = Float64Array;

const IDENTITY: Affine = Float64Array.of(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0);

function finiteList(where: string, v: ArrayLike<number> | undefined, n: number): number[] {
  if (v === null || typeof v !== 'object' || typeof v.length !== 'number' || v.length < n) fail(`${where} is not ${n} numbers`);
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    if (typeof v[i] !== 'number' || !Number.isFinite(v[i])) fail(`${where}[${i}] is ${v[i]}, not a finite number`);
    out.push(v[i]);
  }
  return out;
}

const ORDERS: readonly string[] = ['XYZ', 'YXZ', 'ZXY', 'ZYX', 'YZX', 'XZY'];

/** three.js's Quaternion.setFromEuler, as src/core/math/quat.ts fromEuler, in float64. */
function quatFromEuler(x: number, y: number, z: number, order: EulerOrder): [number, number, number, number] {
  const c1 = Math.cos(x / 2), c2 = Math.cos(y / 2), c3 = Math.cos(z / 2);
  const s1 = Math.sin(x / 2), s2 = Math.sin(y / 2), s3 = Math.sin(z / 2);
  switch (order) {
    case 'XYZ': return [s1 * c2 * c3 + c1 * s2 * s3, c1 * s2 * c3 - s1 * c2 * s3, c1 * c2 * s3 + s1 * s2 * c3, c1 * c2 * c3 - s1 * s2 * s3];
    case 'YXZ': return [s1 * c2 * c3 + c1 * s2 * s3, c1 * s2 * c3 - s1 * c2 * s3, c1 * c2 * s3 - s1 * s2 * c3, c1 * c2 * c3 + s1 * s2 * s3];
    case 'ZXY': return [s1 * c2 * c3 - c1 * s2 * s3, c1 * s2 * c3 + s1 * c2 * s3, c1 * c2 * s3 + s1 * s2 * c3, c1 * c2 * c3 - s1 * s2 * s3];
    case 'ZYX': return [s1 * c2 * c3 - c1 * s2 * s3, c1 * s2 * c3 + s1 * c2 * s3, c1 * c2 * s3 - s1 * s2 * c3, c1 * c2 * c3 + s1 * s2 * s3];
    case 'YZX': return [s1 * c2 * c3 + c1 * s2 * s3, c1 * s2 * c3 + s1 * c2 * s3, c1 * c2 * s3 - s1 * s2 * c3, c1 * c2 * c3 - s1 * s2 * s3];
    case 'XZY': return [s1 * c2 * c3 - c1 * s2 * s3, c1 * s2 * c3 - s1 * c2 * s3, c1 * c2 * s3 + s1 * s2 * c3, c1 * c2 * c3 + s1 * s2 * s3];
  }
}

/** The local matrix of `t` (three.js's Matrix4.compose: translation · rotation · scale). */
function localOf(where: string, t: Transform | undefined): Affine {
  if (t === undefined) return IDENTITY;
  if (t === null || typeof t !== 'object') fail(`${where}: the options are not an object`);
  const p = t.position === undefined ? [0, 0, 0] : finiteList(`${where}: position`, t.position, 3);
  let q: [number, number, number, number] = [0, 0, 0, 1];
  if (t.rotation !== undefined && t.quaternion !== undefined) fail(`${where}: give rotation or quaternion, not both`);
  if (t.rotation !== undefined) {
    const r = t.rotation as ArrayLike<unknown>;
    if (r === null || typeof r !== 'object' || typeof r.length !== 'number') fail(`${where}: rotation is not [x, y, z] or [x, y, z, order]`);
    const angles = finiteList(`${where}: rotation`, r as ArrayLike<number>, 3);
    let order: EulerOrder = 'XYZ';
    if (r.length > 3) {
      if (typeof r[3] !== 'string' || !ORDERS.includes(r[3])) {
        fail(`${where}: rotation[3] is ${String(r[3])}, not an Euler order ('XYZ', 'YXZ', 'ZXY', 'ZYX', 'YZX' or 'XZY'); give a quaternion as quaternion`);
      }
      order = r[3] as EulerOrder;
    }
    q = quatFromEuler(angles[0], angles[1], angles[2], order);
  } else if (t.quaternion !== undefined) {
    const v = finiteList(`${where}: quaternion`, t.quaternion, 4);
    const l = Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2] + v[3] * v[3]);
    if (!(l > 1e-12)) fail(`${where}: quaternion has zero length`);
    q = [v[0] / l, v[1] / l, v[2] / l, v[3] / l];
  }
  let s: number[];
  if (t.scale === undefined) s = [1, 1, 1];
  else if (typeof t.scale === 'number') s = finiteList(`${where}: scale`, [t.scale, t.scale, t.scale], 3);
  else s = finiteList(`${where}: scale`, t.scale, 3);
  for (let i = 0; i < 3; i++) if (s[i] === 0) fail(`${where}: scale[${i}] is 0, which flattens the part and leaves its normals undefined`);
  const [x, y, z, w] = q;
  const x2 = x + x, y2 = y + y, z2 = z + z;
  const xx = x * x2, xy = x * y2, xz = x * z2, yy = y * y2, yz = y * z2, zz = z * z2, wx = w * x2, wy = w * y2, wz = w * z2;
  return Float64Array.of(
    (1 - (yy + zz)) * s[0], (xy - wz) * s[1], (xz + wy) * s[2], p[0],
    (xy + wz) * s[0], (1 - (xx + zz)) * s[1], (yz - wx) * s[2], p[1],
    (xz - wy) * s[0], (yz + wx) * s[1], (1 - (xx + yy)) * s[2], p[2],
  );
}

/** a · b for 3×4 affine matrices. */
function mul(a: Affine, b: Affine): Affine {
  const o = new Float64Array(12);
  for (let r = 0; r < 3; r++) {
    const a0 = a[r * 4], a1 = a[r * 4 + 1], a2 = a[r * 4 + 2];
    o[r * 4] = a0 * b[0] + a1 * b[4] + a2 * b[8];
    o[r * 4 + 1] = a0 * b[1] + a1 * b[5] + a2 * b[9];
    o[r * 4 + 2] = a0 * b[2] + a1 * b[6] + a2 * b[10];
    o[r * 4 + 3] = a0 * b[3] + a1 * b[7] + a2 * b[11] + a[r * 4 + 3];
  }
  return o;
}

// ---------------------------------------------------------------------------
// Colours

function parseColor(where: string, c: ColorLike): [number, number, number, number] {
  if (typeof c === 'number') {
    if (!(Number.isInteger(c) && c >= 0 && c <= 0xffffff)) fail(`${where}: color is ${c}, not a 0xRRGGBB number`);
    return [srgbToLinear(((c >> 16) & 255) / 255), srgbToLinear(((c >> 8) & 255) / 255), srgbToLinear((c & 255) / 255), 1];
  }
  if (typeof c === 'string') {
    const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(c);
    if (!m) fail(`${where}: color is '${c}', not '#rrggbb' or '#rgb'`);
    const h = m[1].length === 3 ? m[1].replace(/./g, ch => ch + ch) : m[1];
    return parseColor(where, parseInt(h, 16));
  }
  if (c === null || typeof c !== 'object' || (c.length !== 3 && c.length !== 4)) fail(`${where}: color is not a number, a string or 3 or 4 numbers`);
  const v = finiteList(`${where}: color`, c, c.length);
  for (let i = 0; i < v.length; i++) if (v[i] < 0 || v[i] > 1) fail(`${where}: color[${i}] is ${v[i]}, outside [0, 1] (linear)`);
  return [v[0], v[1], v[2], v.length === 4 ? v[3] : 1];
}

// ---------------------------------------------------------------------------
// The tree

interface PartNode {
  readonly kind: 'part';
  readonly geometry: GeometryInput;
  readonly count: number;
  readonly local: Affine;
  readonly material: number | readonly number[];
  readonly color: readonly [number, number, number, number] | null;
  /** Components per vertex colour in geometry.colors (3 or 4), 0 without, and whether they are bytes. */
  readonly colorSize: number;
  readonly colorBytes: boolean;
  readonly flat: boolean | undefined;
}

interface ModelNode {
  readonly kind: 'model';
  readonly model: ModelImpl;
  readonly local: Affine;
}

class ModelImpl implements Model {
  readonly children: (PartNode | ModelNode)[] = [];

  add(part: GeometryInput | Model, options?: PartOptions): Model {
    const where = `model.add (part ${this.children.length})`;
    if (part instanceof ModelImpl) {
      const child = part;
      if (options !== undefined && options !== null && typeof options === 'object') {
        for (const key of ['material', 'color', 'flat'] as const) {
          if (options[key] !== undefined) fail(`${where}: ${key} is for a geometry; give it on the parts of the model being added`);
        }
      }
      if (child === this || child.contains(this)) fail(`${where}: the model would contain itself`);
      this.children.push({ kind: 'model', model: child, local: localOf(where, options) });
      return this;
    }
    this.children.push(preparePart(where, part as GeometryInput, options));
    return this;
  }

  group(options?: Transform): Model {
    const child = new ModelImpl();
    this.children.push({ kind: 'model', model: child, local: localOf(`model.group (part ${this.children.length})`, options) });
    return child;
  }

  contains(other: ModelImpl): boolean {
    for (const c of this.children) if (c.kind === 'model' && (c.model === other || c.model.contains(other))) return true;
    return false;
  }

  toMeshInput(name: string, options: BuildOptions = {}): BakedMeshInput {
    return bake(this, name, options);
  }

  build(name: string, options: BuildOptions = {}): MeshDesc {
    const input = bake(this, name, options);
    return buildMesh(options.wideIndices === undefined ? input : { ...input, wideIndices: options.wideIndices });
  }
}

/** An empty model: add parts and groups to it, then build it into a mesh. */
export function createModel(): Model {
  return new ModelImpl();
}

function preparePart(where: string, g: GeometryInput, options: PartOptions | undefined): PartNode {
  if (g === null || typeof g !== 'object') fail(`${where}: the part is not a geometry (positions, indices, …) or a model`);
  const pos = g.positions;
  if (!pos || typeof pos.length !== 'number' || pos.length === 0 || pos.length % 3 !== 0) {
    fail(`${where}: positions has ${pos?.length} numbers, expected 3 per vertex and at least one vertex`);
  }
  const n = pos.length / 3;
  for (let i = 0; i < pos.length; i++) if (!Number.isFinite(pos[i])) fail(`${where}: positions[${i}] is ${pos[i]}, not finite`);
  const idx = g.indices;
  if (idx !== undefined && idx !== null) {
    if (typeof idx.length !== 'number' || idx.length === 0 || idx.length % 3 !== 0) fail(`${where}: indices has ${idx.length} entries, expected 3 per triangle`);
    for (let i = 0; i < idx.length; i++) {
      if (!(Number.isInteger(idx[i]) && idx[i] >= 0 && idx[i] < n)) fail(`${where}: indices[${i}] is ${idx[i]}, not a vertex (an integer from 0 to ${n - 1})`);
    }
  } else if (n % 3 !== 0) {
    fail(`${where}: without indices the vertices are taken three to a triangle, and there are ${n}`);
  }
  const tris = (idx ? idx.length : n) / 3;
  if (g.normals !== undefined) {
    if (!g.normals || g.normals.length !== n * 3) fail(`${where}: normals has ${g.normals?.length} numbers, expected ${n * 3}`);
    for (let v = 0; v < n; v++) {
      const x = g.normals[v * 3], y = g.normals[v * 3 + 1], z = g.normals[v * 3 + 2];
      if (!(Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z))) fail(`${where}: normals of vertex ${v} are not finite`);
      if (!(x * x + y * y + z * z > 1e-24)) fail(`${where}: normals of vertex ${v} has zero length`);
    }
  }
  if (g.uvs !== undefined) {
    if (!g.uvs || g.uvs.length !== n * 2) fail(`${where}: uvs has ${g.uvs?.length} numbers, expected ${n * 2}`);
    for (let i = 0; i < g.uvs.length; i++) if (!Number.isFinite(g.uvs[i])) fail(`${where}: uvs[${i}] is ${g.uvs[i]}, not finite`);
  }
  let colorSize = 0, colorBytes = false;
  if (g.colors !== undefined) {
    const c = g.colors;
    if (!c || (c.length !== n * 3 && c.length !== n * 4)) fail(`${where}: colors has ${c?.length} numbers, expected ${n * 3} or ${n * 4} (3 or 4 per vertex)`);
    colorSize = c.length / n;
    colorBytes = c instanceof Uint8Array || c instanceof Uint8ClampedArray;
    if (!colorBytes) {
      for (let i = 0; i < c.length; i++) {
        if (!(c[i] >= 0 && c[i] <= 1)) fail(`${where}: colors[${i}] is ${c[i]}, outside [0, 1] (linear); pass a Uint8Array for bytes`);
      }
    }
  }
  const o: PartOptions = options ?? {};
  if (o === null || typeof o !== 'object') fail(`${where}: the options are not an object`);
  const local = localOf(where, o);
  const material = o.material ?? 0;
  if (typeof material === 'number') {
    if (!(Number.isInteger(material) && material >= 0)) fail(`${where}: material is ${material}, not an index (an integer from 0)`);
  } else if (Array.isArray(material)) {
    if (material.length === 0) fail(`${where}: material is an empty array`);
    material.forEach((m, k) => { if (!(Number.isInteger(m) && m >= 0)) fail(`${where}: material[${k}] is ${m}, not an index (an integer from 0)`); });
    const groups = g.groups ?? [];
    if (groups.length === 0) fail(`${where}: material is an array, but the geometry has no groups to give them to`);
    groups.forEach((gr, k) => {
      const s = gr?.start, c = gr?.count, mi = gr?.materialIndex;
      if (!(Number.isInteger(s) && s >= 0 && s % 3 === 0 && Number.isInteger(c) && c >= 0 && c % 3 === 0 && s + c <= tris * 3)) {
        fail(`${where}: groups[${k}] (start ${s}, count ${c}) is not whole triangles within the ${tris * 3} indices`);
      }
      if (!(Number.isInteger(mi) && mi >= 0 && mi < material.length)) {
        fail(`${where}: groups[${k}].materialIndex is ${mi}, and material has ${material.length} entries`);
      }
    });
  } else {
    fail(`${where}: material is not an index or an array of indices`);
  }
  const color = o.color === undefined ? null : parseColor(where, o.color);
  if (o.flat !== undefined && typeof o.flat !== 'boolean') fail(`${where}: flat is ${String(o.flat)}, not a boolean`);
  return { kind: 'part', geometry: g, count: n, local, material, color, colorSize, colorBytes, flat: o.flat };
}

// ---------------------------------------------------------------------------
// Baking

interface Out {
  positions: number[];
  normals: number[];
  uvs: number[];
  colors: number[] | null;
  /** Triangles (global vertex indices) per material. */
  byMaterial: Map<number, number[]>;
}

function hasColor(m: ModelImpl, seen = new Set<ModelImpl>()): boolean {
  if (seen.has(m)) return false;
  seen.add(m);
  for (const c of m.children) {
    if (c.kind === 'part' ? c.color !== null || c.colorSize > 0 : hasColor(c.model, seen)) return true;
  }
  return false;
}

function bake(root: ModelImpl, name: string, options: BuildOptions): BakedMeshInput {
  if (typeof name !== 'string' || name.length === 0) fail('model.build: the mesh needs a name (a non-empty string)');
  if (options === null || typeof options !== 'object') fail(`model.build: mesh '${name}': the options are not an object`);
  for (const key of ['flat', 'colors', 'wideIndices'] as const) {
    if (options[key] !== undefined && typeof options[key] !== 'boolean') fail(`model.build: mesh '${name}': ${key} is ${String(options[key])}, not a boolean`);
  }
  const colors = options.colors ?? hasColor(root);
  const out: Out = { positions: [], normals: [], uvs: [], colors: colors ? [] : null, byMaterial: new Map() };
  // A part is named in messages by its path of child indices from the root ('2.0': child 0 of the root's child 2).
  const walk = (m: ModelImpl, world: Affine, path: string): void => {
    m.children.forEach((c, k) => {
      const w = mul(world, c.local);
      const at = path === '' ? `${k}` : `${path}.${k}`;
      if (c.kind === 'model') walk(c.model, w, at);
      else bakePart(`model.build: mesh '${name}': part ${at}`, c, w, c.flat ?? options.flat ?? false, out);
    });
  };
  walk(root, IDENTITY, '');
  const materials = [...out.byMaterial.keys()].sort((a, b) => a - b);
  let total = 0;
  for (const k of materials) total += out.byMaterial.get(k)!.length;
  if (total === 0) fail(`model.build: mesh '${name}' has no triangles (no parts, or only triangles of zero area under flat shading)`);
  const indices = new Uint32Array(total);
  const submeshes: SubmeshInput[] = [];
  let at = 0;
  for (const k of materials) {
    const t = out.byMaterial.get(k)!;
    indices.set(t, at);
    submeshes.push({ firstIndex: at, indexCount: t.length, material: k });
    at += t.length;
  }
  return {
    name,
    positions: Float32Array.from(out.positions),
    normals: Float32Array.from(out.normals),
    uvs: Float32Array.from(out.uvs),
    indices,
    submeshes,
    ...(out.colors ? { colors: Float32Array.from(out.colors) } : {}),
  };
}

function bakePart(where: string, p: PartNode, w: Affine, flat: boolean, out: Out): void {
  const g = p.geometry, n = p.count;
  // Cofactors of the linear part: the inverse transpose times the determinant.
  const a00 = w[0], a01 = w[1], a02 = w[2], a10 = w[4], a11 = w[5], a12 = w[6], a20 = w[8], a21 = w[9], a22 = w[10];
  const c00 = a11 * a22 - a12 * a21, c01 = a12 * a20 - a10 * a22, c02 = a10 * a21 - a11 * a20;
  const c10 = a02 * a21 - a01 * a22, c11 = a00 * a22 - a02 * a20, c12 = a01 * a20 - a00 * a21;
  const c20 = a01 * a12 - a02 * a11, c21 = a02 * a10 - a00 * a12, c22 = a00 * a11 - a01 * a10;
  const det = a00 * c00 + a01 * c01 + a02 * c02;
  if (!(Number.isFinite(det) && det !== 0)) fail(`${where}: its transform is singular (determinant ${det})`);
  const mirrored = det < 0;
  const sign = mirrored ? -1 : 1;

  // World positions.
  const pos = new Float64Array(n * 3);
  for (let v = 0; v < n; v++) {
    const x = g.positions[v * 3], y = g.positions[v * 3 + 1], z = g.positions[v * 3 + 2];
    pos[v * 3] = a00 * x + a01 * y + a02 * z + w[3];
    pos[v * 3 + 1] = a10 * x + a11 * y + a12 * z + w[7];
    pos[v * 3 + 2] = a20 * x + a21 * y + a22 * z + w[11];
  }

  // Triangles kept, with their materials, counter-clockwise in world space.
  const idx = g.indices ?? null;
  const tris = (idx ? idx.length : n) / 3;
  const corner = (t: number, k: number): number => (idx ? idx[t * 3 + k] : t * 3 + k);
  const material = new Int32Array(tris).fill(-1);
  if (typeof p.material === 'number') material.fill(p.material);
  else {
    for (const gr of g.groups ?? []) {
      for (let t = gr.start / 3; t < (gr.start + gr.count) / 3; t++) if (material[t] < 0) material[t] = p.material[gr.materialIndex];
    }
  }
  const tri = new Uint32Array(tris * 3);
  for (let t = 0; t < tris; t++) {
    tri[t * 3] = corner(t, 0);
    tri[t * 3 + 1] = corner(t, mirrored ? 2 : 1);
    tri[t * 3 + 2] = corner(t, mirrored ? 1 : 2);
  }

  const color = (v: number, o: number[]): void => {
    let r = 1, gg = 1, b = 1, a = 1;
    if (p.colorSize > 0) {
      const c = g.colors!, s = p.colorSize, k = p.colorBytes ? 1 / 255 : 1;
      r = c[v * s] * k; gg = c[v * s + 1] * k; b = c[v * s + 2] * k;
      if (s === 4) a = c[v * s + 3] * k;
    }
    if (p.color) { r *= p.color[0]; gg *= p.color[1]; b *= p.color[2]; a *= p.color[3]; }
    o.push(r, gg, b, a);
  };
  const bucket = (m: number): number[] => {
    let list = out.byMaterial.get(m);
    if (!list) { list = []; out.byMaterial.set(m, list); }
    return list;
  };

  if (flat) {
    for (let t = 0; t < tris; t++) {
      if (material[t] < 0) continue;
      const i0 = tri[t * 3], i1 = tri[t * 3 + 1], i2 = tri[t * 3 + 2];
      const ux = pos[i1 * 3] - pos[i0 * 3], uy = pos[i1 * 3 + 1] - pos[i0 * 3 + 1], uz = pos[i1 * 3 + 2] - pos[i0 * 3 + 2];
      const vx = pos[i2 * 3] - pos[i0 * 3], vy = pos[i2 * 3 + 1] - pos[i0 * 3 + 1], vz = pos[i2 * 3 + 2] - pos[i0 * 3 + 2];
      let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      const l = Math.sqrt(nx * nx + ny * ny + nz * nz);
      // Zero area, relative to the triangle's size: no face normal.
      const size = Math.max(ux * ux + uy * uy + uz * uz, vx * vx + vy * vy + vz * vz);
      if (!(l > 1e-12 * size)) continue;
      nx /= l; ny /= l; nz /= l;
      const base = out.positions.length / 3;
      for (const v of [i0, i1, i2]) {
        out.positions.push(pos[v * 3], pos[v * 3 + 1], pos[v * 3 + 2]);
        out.normals.push(nx, ny, nz);
        out.uvs.push(g.uvs ? g.uvs[v * 2] : 0, g.uvs ? g.uvs[v * 2 + 1] : 0);
        if (out.colors) color(v, out.colors);
      }
      bucket(material[t]).push(base, base + 1, base + 2);
    }
    return;
  }

  // Smooth: the geometry's normals through the inverse transpose, or area-weighted ones from the world triangles.
  const nrm = new Float64Array(n * 3);
  if (g.normals) {
    for (let v = 0; v < n; v++) {
      const x = g.normals[v * 3], y = g.normals[v * 3 + 1], z = g.normals[v * 3 + 2];
      nrm[v * 3] = sign * (c00 * x + c01 * y + c02 * z);
      nrm[v * 3 + 1] = sign * (c10 * x + c11 * y + c12 * z);
      nrm[v * 3 + 2] = sign * (c20 * x + c21 * y + c22 * z);
    }
  } else {
    for (let t = 0; t < tris; t++) {
      const i0 = tri[t * 3], i1 = tri[t * 3 + 1], i2 = tri[t * 3 + 2];
      const ux = pos[i1 * 3] - pos[i0 * 3], uy = pos[i1 * 3 + 1] - pos[i0 * 3 + 1], uz = pos[i1 * 3 + 2] - pos[i0 * 3 + 2];
      const vx = pos[i2 * 3] - pos[i0 * 3], vy = pos[i2 * 3 + 1] - pos[i0 * 3 + 1], vz = pos[i2 * 3 + 2] - pos[i0 * 3 + 2];
      const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      for (const v of [i0, i1, i2]) { nrm[v * 3] += nx; nrm[v * 3 + 1] += ny; nrm[v * 3 + 2] += nz; }
    }
  }
  const base = out.positions.length / 3;
  for (let v = 0; v < n; v++) {
    let x = nrm[v * 3], y = nrm[v * 3 + 1], z = nrm[v * 3 + 2];
    const l = Math.sqrt(x * x + y * y + z * z);
    if (l > 0 && Number.isFinite(l)) { x /= l; y /= l; z /= l; } else { x = 0; y = 1; z = 0; }
    out.positions.push(pos[v * 3], pos[v * 3 + 1], pos[v * 3 + 2]);
    out.normals.push(x, y, z);
    out.uvs.push(g.uvs ? g.uvs[v * 2] : 0, g.uvs ? g.uvs[v * 2 + 1] : 0);
    if (out.colors) color(v, out.colors);
  }
  for (let t = 0; t < tris; t++) {
    if (material[t] < 0) continue;
    bucket(material[t]).push(base + tri[t * 3], base + tri[t * 3 + 1], base + tri[t * 3 + 2]);
  }
}
