// The scene every engine of the quality suite is given: camera, lights and
// animation time, computed once in Node from the GLB itself and handed to all
// three pages as numbers. Nothing here asks an engine, a loader or the pack for
// anything: a camera fitted to one engine's idea of the bounds would move with
// that engine's mistakes. Pure and tested (test/bench/quality-fit.test.ts).

import type { HemisphereLight, ImageBasedLight } from '../shared/lighting.ts';

export interface GlbDoc {
  json: any;
  /** The BIN chunk, when the file has one. */
  bin: Uint8Array | null;
}

export interface Bounds {
  min: [number, number, number];
  max: [number, number, number];
}

export interface CameraSpec {
  eye: [number, number, number];
  target: [number, number, number];
  /** Vertical field of view, radians. */
  fovY: number;
  near: number;
  far: number;
}

export interface LightSpec {
  position: [number, number, number];
  /** Linear RGB. */
  color: [number, number, number];
  /** Luminous intensity with the bench's falloff: I / d² · (1 − (d / range)⁴)² (bench/shared/types.ts). */
  intensity: number;
  range: number;
}

export interface AnimationSpec {
  /** glTF animation indices that play together. */
  indices: number[];
  /** Their names as tools/pack.ts names clips: the animation's name, or `animation<index>` without one. */
  names: string[];
  /** Longest of them, seconds. */
  duration: number;
  /** The moment photographed, seconds. */
  time: number;
}

/**
 * Exponential-squared fog: a surface at distance d from the camera is mixed towards `color` by
 * f = 1 − exp(−(density · d)²) (three.js FogExp2, Babylon.js FOGMODE_EXP2). The background is never
 * fogged. Each reference adapter turns this into its engine's own convention and records how in its
 * notes (bench/README.md, Fog); what d is (view depth or distance from the camera) differs between
 * them and is not equalised.
 */
export interface FogSpec {
  /**
   * Linear Rec. 709 (sRGB primaries), scene-referred: the colour is mixed into the lit surface colour
   * before exposure and tone mapping, as both reference engines mix it, so a fully fogged surface
   * shows the tone-mapped colour, not this one.
   */
  color: [number, number, number];
  /** Per scene unit. */
  density: number;
  /** Materials (glTF material names) drawn without fog: three.js `material.fog = false`, Babylon.js `material.fogEnabled = false`. */
  exempt?: string[];
}

export interface SceneSpec {
  camera: CameraSpec;
  lights: LightSpec[];
  /** null: the file has no animation and is drawn as it is. */
  animation: AnimationSpec | null;
  /**
   * The model drawn several times: one world translation per copy, added to the file's own
   * placement (copyOffsets). Absent: drawn once, where the file puts it.
   */
  copies?: [number, number, number][];
  /**
   * With `copies`, when the case scales them (CopiesSpec.scales): per copy, its scale per axis,
   * negative on a mirrored axis. Copy k is translate(copies[k]) · scale(copyScales[k]) · the file's
   * scene: its root node scaled about the file's origin, then moved. Absent: every copy at scale 1.
   */
  copyScales?: [number, number, number][];
  /** Fog over the scene (absent: none). */
  fog?: FogSpec;
  ambient?: HemisphereLight;
  ibl?: ImageBasedLight;
}

/** Copies of one model (copyOffsets). */
export interface CopiesSpec {
  count: number;
  /**
   * Distance from one copy to the next, in diameters of the bounding sphere of the file's box (with
   * `scales`, of the largest scaled box).
   */
  spacing: number;
  /**
   * Where the copies stand. 'depth' (the default): each next one further along the horizontal
   * direction the camera looks in, so what changes from copy to copy is the distance. 'across': side
   * by side in the plane that faces the camera, in rows of `columns` (default: one row), left to
   * right and top to bottom, all at one distance.
   */
  layout?: 'depth' | 'across';
  columns?: number;
  /**
   * Per copy, a scale per axis (negative on a mirrored axis, none 0) of the whole model about the
   * file's origin, as a scale of its root node: copy k is translate(offset k) · scale(scales[k]) ·
   * the file's scene (SceneSpec.copyScales). Absent: 1.
   */
  scales?: readonly (readonly [number, number, number])[];
}

/** Default camera direction (yaw, pitch in degrees): three quarters from the front, a little above. */
export const DEFAULT_VIEW: readonly [number, number] = [25, 12];
/**
 * Default moment of an animated model, as a fraction of the animation's length: off both ends,
 * where clips often hold the rest pose, and off the round fractions where keyframes tend to sit,
 * so interpolation is on show.
 */
export const DEFAULT_TIME = 0.35;
/** Narrow enough that a flat test card is not visibly bent by perspective. */
export const FOV_Y = (30 * Math.PI) / 180;
/** The fitted distance is multiplied by this, which leaves a rim of background around the model. */
export const FIT_MARGIN = 1.12;

// ---------------------------------------------------------------------------
// GLB container and accessors

export function readGlb(bytes: Uint8Array): GlbDoc {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 20 || dv.getUint32(0, true) !== 0x46546c67) throw new Error('not a GLB: no glTF magic');
  const end = Math.min(dv.getUint32(8, true), bytes.length);
  let json: unknown = null;
  let bin: Uint8Array | null = null;
  for (let o = 12; o + 8 <= end;) {
    const length = dv.getUint32(o, true), type = dv.getUint32(o + 4, true);
    const data = bytes.subarray(o + 8, Math.min(o + 8 + length, end));
    if (type === 0x4e4f534a && json === null) json = JSON.parse(new TextDecoder().decode(data));
    else if (type === 0x004e4942 && bin === null) bin = data;
    o += 8 + length;
  }
  if (json === null || typeof json !== 'object') throw new Error('not a GLB: no JSON chunk');
  return { json, bin };
}

const COMPONENT_BYTES: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const TYPE_COMPONENTS: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };
/** What a normalised integer component is divided by (glTF 2.0 §3.6.2.3). */
const NORMALIZE: Record<number, number> = { 5120: 127, 5121: 255, 5122: 32767, 5123: 65535 };

/** An accessor's elements as numbers (normalised integers already divided). */
function readAccessor(doc: GlbDoc, index: number): { data: Float64Array; components: number; count: number } {
  const a = doc.json.accessors?.[index];
  if (!a) throw new Error(`no accessor ${index}`);
  if (a.sparse !== undefined) throw new Error(`accessor ${index} is sparse`);
  const components = TYPE_COMPONENTS[a.type], size = COMPONENT_BYTES[a.componentType];
  if (!components || !size) throw new Error(`accessor ${index} has type ${a.type} / ${a.componentType}`);
  const data = new Float64Array(a.count * components);
  if (a.bufferView === undefined) return { data, components, count: a.count };
  const view = doc.json.bufferViews?.[a.bufferView];
  if (!view || view.buffer !== 0 || !doc.bin) throw new Error(`accessor ${index} is not in the BIN chunk`);
  const start = (view.byteOffset ?? 0) + (a.byteOffset ?? 0), stride = view.byteStride ?? components * size;
  const dv = new DataView(doc.bin.buffer, doc.bin.byteOffset, doc.bin.byteLength);
  const scale = a.normalized === true ? NORMALIZE[a.componentType] ?? 1 : 1;
  for (let i = 0; i < a.count; i++) for (let c = 0; c < components; c++) {
    const o = start + i * stride + c * size;
    const v = a.componentType === 5126 ? dv.getFloat32(o, true) : a.componentType === 5125 ? dv.getUint32(o, true)
      : a.componentType === 5123 ? dv.getUint16(o, true) : a.componentType === 5122 ? dv.getInt16(o, true)
      : a.componentType === 5121 ? dv.getUint8(o) : dv.getInt8(o);
    data[i * components + c] = scale === 1 ? v : Math.max(v / scale, -1);
  }
  return { data, components, count: a.count };
}

// ---------------------------------------------------------------------------
// Column-major 4×4 matrices, in doubles (the numbers come straight from JSON)

type Mat4 = number[];
const IDENTITY: Mat4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

function mul(a: Mat4, b: ArrayLike<number>, bo = 0): Mat4 {
  const out = new Array<number>(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    out[c * 4 + r] = a[r] * b[bo + c * 4] + a[4 + r] * b[bo + c * 4 + 1] + a[8 + r] * b[bo + c * 4 + 2] + a[12 + r] * b[bo + c * 4 + 3];
  }
  return out;
}

function compose(t: ArrayLike<number>, q: ArrayLike<number>, s: ArrayLike<number>): Mat4 {
  const [x, y, z, w] = [q[0], q[1], q[2], q[3]];
  const xx = x * x, yy = y * y, zz = z * z, xy = x * y, xz = x * z, yz = y * z, wx = w * x, wy = w * y, wz = w * z;
  return [
    (1 - 2 * (yy + zz)) * s[0], 2 * (xy + wz) * s[0], 2 * (xz - wy) * s[0], 0,
    2 * (xy - wz) * s[1], (1 - 2 * (xx + zz)) * s[1], 2 * (yz + wx) * s[1], 0,
    2 * (xz + wy) * s[2], 2 * (yz - wx) * s[2], (1 - 2 * (xx + yy)) * s[2], 0,
    t[0], t[1], t[2], 1,
  ];
}

const localMatrix = (node: any): Mat4 =>
  Array.isArray(node.matrix) ? node.matrix : compose(node.translation ?? [0, 0, 0], node.rotation ?? [0, 0, 0, 1], node.scale ?? [1, 1, 1]);

// ---------------------------------------------------------------------------
// Bounds

/**
 * World-space bounding box of the default scene in its rest pose, from the POSITION accessors'
 * declared min and max (glTF requires them) carried through the node transforms. An instanced node
 * (EXT_mesh_gpu_instancing) counts once per instance. A skinned mesh is not placed by its own node
 * but by its joints, so its box is carried through every joint's world × inverse-bind matrix: each
 * vertex is a weighted mean of those images, which the union of the boxes contains.
 */
export function sceneBounds(doc: GlbDoc): Bounds {
  const j = doc.json;
  const nodes: any[] = j.nodes ?? [];
  const world: (Mat4 | null)[] = nodes.map(() => null);
  const visit = (i: number, parent: Mat4, depth: number): void => {
    const n = nodes[i];
    if (!n || world[i] || depth > 256) return;
    world[i] = mul(parent, localMatrix(n));
    for (const c of n.children ?? []) visit(c, world[i] as Mat4, depth + 1);
  };
  const scene = j.scenes?.[j.scene ?? 0];
  const children = new Set<number>(nodes.flatMap((n) => n?.children ?? []));
  for (const r of scene?.nodes ?? nodes.map((_, i) => i).filter((i) => !children.has(i))) visit(r, IDENTITY, 0);

  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  const grow = (m: Mat4, lo: number[], hi: number[]): void => {
    for (let k = 0; k < 8; k++) {
      const x = k & 1 ? hi[0] : lo[0], y = k & 2 ? hi[1] : lo[1], z = k & 4 ? hi[2] : lo[2];
      for (let r = 0; r < 3; r++) {
        const v = m[r] * x + m[4 + r] * y + m[8 + r] * z + m[12 + r];
        if (v < min[r]) min[r] = v;
        if (v > max[r]) max[r] = v;
      }
    }
  };
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i], w = world[i];
    if (!w || n.mesh === undefined) continue;
    const placements: Mat4[] = [];
    const instancing = n.extensions?.EXT_mesh_gpu_instancing?.attributes;
    if (n.skin !== undefined) {
      const skin = j.skins?.[n.skin];
      const ibm = skin?.inverseBindMatrices !== undefined ? readAccessor(doc, skin.inverseBindMatrices).data : null;
      (skin?.joints ?? []).forEach((joint: number, k: number) => {
        const jw = world[joint];
        if (jw) placements.push(ibm ? mul(jw, ibm, k * 16) : jw);
      });
    } else if (instancing) {
      const t = instancing.TRANSLATION !== undefined ? readAccessor(doc, instancing.TRANSLATION) : null;
      const r = instancing.ROTATION !== undefined ? readAccessor(doc, instancing.ROTATION) : null;
      const s = instancing.SCALE !== undefined ? readAccessor(doc, instancing.SCALE) : null;
      const count = (t ?? r ?? s)?.count ?? 0;
      for (let k = 0; k < count; k++) {
        placements.push(mul(w, compose(
          t ? t.data.subarray(k * 3, k * 3 + 3) : [0, 0, 0], r ? r.data.subarray(k * 4, k * 4 + 4) : [0, 0, 0, 1], s ? s.data.subarray(k * 3, k * 3 + 3) : [1, 1, 1],
        )));
      }
    } else placements.push(w);
    for (const prim of j.meshes?.[n.mesh]?.primitives ?? []) {
      const a = j.accessors?.[prim.attributes?.POSITION];
      if (!a || !Array.isArray(a.min) || !Array.isArray(a.max)) continue;
      // Declared bounds of a normalised accessor are stored integers (KHR_mesh_quantization).
      const scale = a.normalized === true ? NORMALIZE[a.componentType] ?? 1 : 1;
      const lo = a.min.map((v: number) => v / scale), hi = a.max.map((v: number) => v / scale);
      for (const m of placements) grow(m, lo, hi);
    }
  }
  if (!(min[0] <= max[0])) throw new Error('no mesh with POSITION bounds in the default scene');
  return { min, max };
}

// ---------------------------------------------------------------------------
// Camera and lights

type Vec3 = [number, number, number];
const dot = (a: ArrayLike<number>, b: ArrayLike<number>): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const normalize = (a: Vec3): Vec3 => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

const centreOf = (b: Bounds): Vec3 => [(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, (b.min[2] + b.max[2]) / 2];
/** Radius of the sphere around the box; never zero, so a degenerate model still gets a camera. */
const radiusOf = (b: Bounds): number => Math.max(Math.hypot(b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]) / 2, 1e-6);

/** Unit axes of a camera that looks at the origin from yaw (around +Y, from +Z) and pitch (above the horizon). */
function viewBasis(yawDeg: number, pitchDeg: number): { right: Vec3; up: Vec3; back: Vec3 } {
  const yaw = (yawDeg * Math.PI) / 180, pitch = (pitchDeg * Math.PI) / 180;
  const back: Vec3 = [Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch)];
  const right = normalize(cross([0, 1, 0], back));
  return { right, up: cross(back, right), back };
}

/**
 * The nearest camera, looking at the centre of the box from the given direction, that has all eight
 * corners of the box inside the frame, moved back by FIT_MARGIN. The near and far planes sit one
 * bounding-sphere diameter in front of and behind the centre: tight, so depth resolves coplanar
 * decals the same way in every engine, and still wide enough for a pose that leaves the rest box.
 * With `parts` (boxes inside `bounds`, such as copies side by side), the frame holds their corners
 * instead of the corners of `bounds`, which is tighter where the parts do not fill their union box.
 */
export function fitCamera(
  bounds: Bounds, aspect: number, yawDeg: number = DEFAULT_VIEW[0], pitchDeg: number = DEFAULT_VIEW[1], fovY: number = FOV_Y,
  parts: readonly Bounds[] = [bounds],
): CameraSpec {
  const c = centreOf(bounds), radius = radiusOf(bounds);
  const { right, up, back } = viewBasis(yawDeg, pitchDeg);
  const ty = Math.tan(fovY / 2), tx = ty * aspect;
  let distance = 0;
  for (const b of parts) for (let k = 0; k < 8; k++) {
    const p: Vec3 = [(k & 1 ? b.max[0] : b.min[0]) - c[0], (k & 2 ? b.max[1] : b.min[1]) - c[1], (k & 4 ? b.max[2] : b.min[2]) - c[2]];
    const z = dot(p, back);
    distance = Math.max(distance, z + Math.abs(dot(p, right)) / tx, z + Math.abs(dot(p, up)) / ty);
  }
  distance = Math.max(distance, radius * 1e-3) * FIT_MARGIN;
  return {
    eye: [c[0] + back[0] * distance, c[1] + back[1] * distance, c[2] + back[2] * distance],
    target: c, fovY,
    near: Math.max(distance - 2 * radius, distance * 0.05), far: distance + 2 * radius,
  };
}

/**
 * Three point lights placed relative to the camera, so every model is lit from the same side
 * whatever direction it is seen from: a warm key from the upper right, a cool fill from the left
 * and a white rim from behind. Point lights because that is the light the bench has shown the three
 * engines to agree on (bench/README.md, "Equalised settings"). They stand four bounding radii from
 * the centre with an intensity that grows with the square of that distance, so a model of any size
 * receives the same irradiance at its centre (the `e` values: 2.2 on a white diffuse surface is a
 * radiance of 0.7, under the tone mapper's shoulder). The range is 25 times the distance, so the
 * falloff window is 1 to five decimal places across the model.
 */
const LIGHT_RIG: readonly { dir: Vec3; e: number; color: Vec3 }[] = [
  { dir: [0.6, 0.7, 0.6], e: 2.2, color: [1, 0.95, 0.88] },
  { dir: [-0.8, 0.15, 0.6], e: 0.7, color: [0.8, 0.88, 1] },
  { dir: [0.2, 0.6, -0.8], e: 1.2, color: [1, 1, 1] },
];
/**
 * No light stands nearer than this. Each engine stops the inverse-square falloff from growing
 * below some distance, and not the same one: three.js below 0.1 (LightUtils.js clamps d² at 0.01),
 * Zorza below 0.01 (forward.wgsl.ts clamps d² at 1e-4). Lights four radii from a model of two
 * centimetres stood inside three.js's limit and its picture came out several times darker than the
 * other two (6 % of the frame lit against 26 %), so small models are lit from further away instead.
 */
export const LIGHT_MIN_DISTANCE = 1;

export function fitLights(bounds: Bounds, camera: CameraSpec): LightSpec[] {
  const c = centreOf(bounds), d = Math.max(4 * radiusOf(bounds), LIGHT_MIN_DISTANCE);
  const back = normalize([camera.eye[0] - camera.target[0], camera.eye[1] - camera.target[1], camera.eye[2] - camera.target[2]]);
  const right = normalize(cross([0, 1, 0], back)), up = cross(back, right);
  return LIGHT_RIG.map(({ dir, e, color }) => {
    const n = normalize(dir);
    const along = (k: number): number => c[k] + (right[k] * n[0] + up[k] * n[1] + back[k] * n[2]) * d;
    return { position: [along(0), along(1), along(2)], color: [...color] as Vec3, intensity: e * d * d, range: 25 * d };
  });
}

// ---------------------------------------------------------------------------
// Animation

/**
 * Which animations play and at what moment. `select` is one glTF animation or 'all' (files that
 * animate each object with an animation of its own); `fraction` of the longest one's length is the
 * moment. Lengths come from the sampler inputs, as every loader takes them. null without animations.
 */
export function animationSpec(doc: GlbDoc, select: number | 'all' = 0, fraction: number = DEFAULT_TIME): AnimationSpec | null {
  const animations: any[] = doc.json.animations ?? [];
  if (animations.length === 0) return null;
  const indices = select === 'all' ? animations.map((_, i) => i) : [select];
  let duration = 0;
  for (const i of indices) {
    const a = animations[i];
    if (!a) throw new Error(`no animation ${i} (the file has ${animations.length})`);
    for (const s of a.samplers ?? []) {
      const acc = doc.json.accessors?.[s.input];
      const last = Array.isArray(acc?.max) ? acc.max[0] : Math.max(...readAccessor(doc, s.input).data);
      if (Number.isFinite(last) && last > duration) duration = last;
    }
  }
  const names = indices.map((i) => (typeof animations[i].name === 'string' && animations[i].name ? animations[i].name : `animation${i}`));
  return { indices, names, duration, time: fraction * duration };
}

// ---------------------------------------------------------------------------
// Copies at depth

/** The box of `bounds` scaled per axis about the origin: a negative axis swaps its two ends. */
export function scaleBounds(bounds: Bounds, s: readonly number[]): Bounds {
  const min: [number, number, number] = [0, 0, 0], max: [number, number, number] = [0, 0, 0];
  for (let k = 0; k < 3; k++) {
    const a = bounds.min[k] * s[k], b = bounds.max[k] * s[k];
    min[k] = Math.min(a, b) + 0;
    max[k] = Math.max(a, b) + 0;
  }
  return { min, max };
}

/** The case's scales, checked: one per copy, three finite non-zero numbers each. */
function checkedScales(copies: CopiesSpec): readonly (readonly [number, number, number])[] | null {
  const scales = copies.scales;
  if (scales === undefined) return null;
  if (scales.length !== copies.count) throw new Error(`copies: ${scales.length} scales for ${copies.count} copies`);
  for (const s of scales) {
    if (s.length !== 3 || !s.every((v) => Number.isFinite(v) && v !== 0)) throw new Error(`copies: scale (${s.join(', ')}) is not three finite non-zero numbers`);
  }
  return scales;
}

/**
 * Translations of `count` copies of a model whose box is `bounds`. Layout 'depth' (the default):
 * the first where the file puts it and each next one `spacing` bounding-sphere diameters further
 * along the horizontal direction the camera looks in (yaw only: the copies stand on one level).
 * Seen from above the horizon (a positive pitch), each copy shows above the one in front of it; the
 * model list picks a pitch at which they do not overlap. What changes from copy to copy is the
 * distance alone. Layout 'across': a grid of `columns` in the plane through the file's box centre
 * that faces the camera (the camera's right and up, from yaw and pitch), cells `spacing` diameters
 * of the largest (scaled) box apart, each copy's own scaled box centred on its cell, so every copy is
 * at one distance and none is in front of another. With `scales`, the offsets are those of the
 * scaled copies (translate(offset) · scale(s) · the file's scene).
 */
export function copyOffsets(
  bounds: Bounds, copies: CopiesSpec, yawDeg: number = DEFAULT_VIEW[0], pitchDeg: number = DEFAULT_VIEW[1],
): [number, number, number][] {
  if (!(Number.isInteger(copies.count) && copies.count >= 1)) throw new Error(`copies: count ${copies.count} is not a positive integer`);
  if (!(copies.spacing > 0)) throw new Error(`copies: spacing ${copies.spacing} is not positive`);
  const layout = copies.layout ?? 'depth';
  if (layout !== 'depth' && layout !== 'across') throw new Error(`copies: layout ${layout} is not 'depth' or 'across'`);
  const scales = checkedScales(copies);
  const boxes = Array.from({ length: copies.count }, (_, k) => (scales ? scaleBounds(bounds, scales[k]) : bounds));
  const step = copies.spacing * 2 * Math.max(...boxes.map(radiusOf));
  if (layout === 'depth') {
    const yaw = (yawDeg * Math.PI) / 180;
    // The camera looks along −back; back's horizontal part is (sin yaw, 0, cos yaw) (viewBasis).
    const away: Vec3 = [-Math.sin(yaw), 0, -Math.cos(yaw)];
    // + 0 turns the first copy's −0 into 0.
    return Array.from({ length: copies.count }, (_, k): [number, number, number] => [away[0] * step * k + 0, away[1] * step * k + 0, away[2] * step * k + 0]);
  }
  const columns = copies.columns ?? copies.count;
  if (!(Number.isInteger(columns) && columns >= 1)) throw new Error(`copies: columns ${columns} is not a positive integer`);
  const rows = Math.ceil(copies.count / columns);
  const { right, up } = viewBasis(yawDeg, pitchDeg);
  const c = centreOf(bounds);
  return boxes.map((box, k): [number, number, number] => {
    const x = (k % columns - (columns - 1) / 2) * step, y = ((rows - 1) / 2 - Math.floor(k / columns)) * step;
    const own = centreOf(box);
    return [0, 1, 2].map((i) => right[i] * x + up[i] * y + c[i] - own[i] + 0) as [number, number, number];
  });
}

/** The box that holds every copy of `bounds` moved by `offsets`, each scaled first by its `scales` entry when given. */
export function boundsOfCopies(
  bounds: Bounds, offsets: readonly (readonly [number, number, number])[], scales?: readonly (readonly number[])[],
): Bounds {
  const min: [number, number, number] = [Infinity, Infinity, Infinity], max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  offsets.forEach((o, j) => {
    const b = scales ? scaleBounds(bounds, scales[j]) : bounds;
    for (let k = 0; k < 3; k++) {
      min[k] = Math.min(min[k], b.min[k] + o[k]);
      max[k] = Math.max(max[k], b.max[k] + o[k]);
    }
  });
  return { min, max };
}

/** Depth of a point in front of the camera, along its view axis (what three.js's fog takes as distance). */
export function viewDepth(camera: CameraSpec, p: readonly number[]): number {
  const v = normalize([camera.target[0] - camera.eye[0], camera.target[1] - camera.eye[1], camera.target[2] - camera.eye[2]]);
  return (p[0] - camera.eye[0]) * v[0] + (p[1] - camera.eye[1]) * v[1] + (p[2] - camera.eye[2]) * v[2];
}

/**
 * The whole scene of one model, from its file and the choices the model list makes. With `copies`
 * the model is drawn that many times (copyOffsets), at depth or side by side, scaled per copy when
 * the case says so, and camera and lights are fitted to the box of all of them; only a model without
 * animation can be copied, since the adapters copy what they loaded as it stands.
 */
export function fitScene(
  doc: GlbDoc, aspect: number, view: readonly [number, number] = DEFAULT_VIEW, select: number | 'all' = 0, fraction: number = DEFAULT_TIME, copies?: CopiesSpec,
): SceneSpec & { bounds: Bounds } {
  const own = sceneBounds(doc);
  const animation = animationSpec(doc, select, fraction);
  const offsets = copies ? copyOffsets(own, copies, view[0], view[1]) : null;
  if (offsets && (animation || (doc.json.skins ?? []).length)) throw new Error('copies of an animated or skinned model are not supported');
  const scales = copies?.scales;
  const bounds = offsets ? boundsOfCopies(own, offsets, scales) : own;
  // Copies side by side are framed by their own boxes: the grid's plane faces the camera, so their union box, aligned
  // with the axes, is much deeper than they are at most yaws. Copies at depth are framed by the union box as before.
  const parts = offsets && copies?.layout === 'across' ? offsets.map((o, k) => boundsOfCopies(own, [o], scales ? [scales[k]] : undefined)) : undefined;
  const camera = fitCamera(bounds, aspect, view[0], view[1], FOV_Y, parts);
  return {
    bounds, camera, lights: fitLights(bounds, camera), animation,
    ...(offsets ? { copies: offsets } : {}),
    ...(offsets && scales ? { copyScales: scales.map((s): [number, number, number] => [s[0], s[1], s[2]]) } : {}),
  };
}
