// Test fixtures: a tiny GLB writer and a seeded PRNG, so tests build their
// own inputs and no binary fixture is committed. No top-level side effects.

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function randomUnit(rand: () => number): [number, number, number] {
  for (;;) {
    const x = rand() * 2 - 1, y = rand() * 2 - 1, z = rand() * 2 - 1;
    const l = Math.hypot(x, y, z);
    if (l > 1e-3 && l <= 1) return [x / l, y / l, z / l];
  }
}

const COMPONENTS: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };
const SIZES: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };

function writeComponent(dv: DataView, pos: number, type: number, v: number): void {
  switch (type) {
    case 5120: dv.setInt8(pos, v); break;
    case 5121: dv.setUint8(pos, v); break;
    case 5122: dv.setInt16(pos, v, true); break;
    case 5123: dv.setUint16(pos, v, true); break;
    case 5125: dv.setUint32(pos, v, true); break;
    default: dv.setFloat32(pos, v, true);
  }
}

export interface AccessorOptions {
  componentType?: number;
  normalized?: boolean;
  target?: number;
  minMax?: boolean;
}

/** Builds glTF JSON plus one BIN buffer; `glb()` returns the container bytes. */
export class GltfBuilder {
  json: any = { asset: { version: '2.0', generator: 'Zorza.js test fixture' } };
  private chunks: Uint8Array[] = [];
  private length = 0;

  private push(bytes: Uint8Array): number {
    const pad = (4 - (this.length % 4)) % 4;
    if (pad) {
      this.chunks.push(new Uint8Array(pad));
      this.length += pad;
    }
    const at = this.length;
    this.chunks.push(bytes);
    this.length += bytes.length;
    return at;
  }

  private list(key: string): any[] {
    if (!this.json[key]) this.json[key] = [];
    return this.json[key];
  }

  bufferView(bytes: Uint8Array, extra: Record<string, unknown> = {}): number {
    const byteOffset = this.push(bytes);
    return this.list('bufferViews').push({ buffer: 0, byteOffset, byteLength: bytes.length, ...extra }) - 1;
  }

  accessor(values: ArrayLike<number>, type: string, opts: AccessorOptions = {}): number {
    const componentType = opts.componentType ?? 5126;
    const n = COMPONENTS[type];
    const size = SIZES[componentType];
    const count = values.length / n;
    const bytes = new Uint8Array(Math.ceil((values.length * size) / 4) * 4);
    const dv = new DataView(bytes.buffer);
    for (let i = 0; i < values.length; i++) writeComponent(dv, i * size, componentType, values[i]);
    const view = this.bufferView(bytes.subarray(0, values.length * size), opts.target ? { target: opts.target } : {});
    const acc: any = { bufferView: view, componentType, count, type };
    if (opts.normalized) acc.normalized = true;
    if (opts.minMax) {
      acc.min = [];
      acc.max = [];
      for (let c = 0; c < n; c++) {
        let lo = Infinity, hi = -Infinity;
        for (let i = 0; i < count; i++) {
          lo = Math.min(lo, values[i * n + c]);
          hi = Math.max(hi, values[i * n + c]);
        }
        acc.min.push(lo);
        acc.max.push(hi);
      }
    }
    return this.list('accessors').push(acc) - 1;
  }

  /**
   * Several attributes interleaved in one bufferView with byteStride. Each
   * entry gives values, type and component type; returns accessor indices.
   */
  interleaved(count: number, attrs: { values: ArrayLike<number>; type: string; componentType?: number; normalized?: boolean }[]): number[] {
    const layout = attrs.map((a) => ({ n: COMPONENTS[a.type], size: SIZES[a.componentType ?? 5126] }));
    const offsets: number[] = [];
    let stride = 0;
    for (const l of layout) {
      stride = Math.ceil(stride / l.size) * l.size;
      offsets.push(stride);
      stride += l.n * l.size;
    }
    stride = Math.ceil(stride / 4) * 4;
    const bytes = new Uint8Array(stride * count);
    const dv = new DataView(bytes.buffer);
    attrs.forEach((a, k) => {
      for (let i = 0; i < count; i++) {
        for (let c = 0; c < layout[k].n; c++) {
          writeComponent(dv, i * stride + offsets[k] + c * layout[k].size, a.componentType ?? 5126, a.values[i * layout[k].n + c]);
        }
      }
    });
    const view = this.bufferView(bytes, { byteStride: stride, target: 34962 });
    return attrs.map((a, k) => {
      const acc: any = { bufferView: view, byteOffset: offsets[k], componentType: a.componentType ?? 5126, count, type: a.type };
      if (a.normalized) acc.normalized = true;
      return this.list('accessors').push(acc) - 1;
    });
  }

  image(bytes: Uint8Array, mimeType: string, name?: string): number {
    const view = this.bufferView(bytes);
    return this.list('images').push({ bufferView: view, mimeType, ...(name ? { name } : {}) }) - 1;
  }

  texture(source: number, sampler?: number): number {
    return this.list('textures').push({ source, ...(sampler !== undefined ? { sampler } : {}) }) - 1;
  }

  sampler(def: Record<string, number>): number {
    return this.list('samplers').push(def) - 1;
  }

  material(def: any): number {
    return this.list('materials').push(def) - 1;
  }

  mesh(def: any): number {
    return this.list('meshes').push(def) - 1;
  }

  node(def: any): number {
    return this.list('nodes').push(def) - 1;
  }

  skin(def: any): number {
    return this.list('skins').push(def) - 1;
  }

  animation(def: any): number {
    return this.list('animations').push(def) - 1;
  }

  scene(nodes: number[]): void {
    this.json.scenes = [{ nodes }];
    this.json.scene = 0;
  }

  glb(): Uint8Array {
    const bin = new Uint8Array(Math.ceil(this.length / 4) * 4);
    let at = 0;
    for (const c of this.chunks) {
      bin.set(c, at);
      at += c.length;
    }
    const json = { ...this.json };
    if (this.length > 0) json.buffers = [{ byteLength: this.length }];
    let text = new TextEncoder().encode(JSON.stringify(json));
    const padded = new Uint8Array(Math.ceil(text.length / 4) * 4).fill(0x20);
    padded.set(text);
    text = padded;
    const total = 12 + 8 + text.length + (this.length > 0 ? 8 + bin.length : 0);
    const out = new Uint8Array(total);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, 0x46546c67, true);
    dv.setUint32(4, 2, true);
    dv.setUint32(8, total, true);
    dv.setUint32(12, text.length, true);
    dv.setUint32(16, 0x4e4f534a, true);
    out.set(text, 20);
    if (this.length > 0) {
      const o = 20 + text.length;
      dv.setUint32(o, bin.length, true);
      dv.setUint32(o + 4, 0x004e4942, true);
      out.set(bin, o + 8);
    }
    return out;
  }
}

/**
 * Bytes that look like a PNG to a header sniffer (signature + IHDR) plus
 * `salt` so distinct fixtures hash differently. Never decoded by the packer.
 */
export function fakePng(width: number, height: number, salt = 0): Uint8Array {
  const b = new Uint8Array(8 + 25 + 16);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const dv = new DataView(b.buffer);
  dv.setUint32(8, 13);
  b.set([0x49, 0x48, 0x44, 0x52], 12); // IHDR
  dv.setUint32(16, width);
  dv.setUint32(20, height);
  b[24] = 8;
  b[25] = 6;
  dv.setUint32(b.length - 4, salt);
  return b;
}

/** A regular grid of (n+1)² vertices in the XZ plane facing +Y, UVs over [0, 1]. */
export function grid(n: number, size = 1): { positions: number[]; normals: number[]; uvs: number[]; indices: number[] } {
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  for (let j = 0; j <= n; j++) {
    for (let i = 0; i <= n; i++) {
      positions.push((i / n - 0.5) * size, 0, (j / n - 0.5) * size);
      normals.push(0, 1, 0);
      uvs.push(i / n, j / n);
    }
  }
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const a = j * (n + 1) + i, b = a + 1, c = a + n + 1, d = c + 1;
      // Counter-clockwise seen from +Y.
      indices.push(a, c, b, b, c, d);
    }
  }
  return { positions, normals, uvs, indices };
}

/** A one-primitive static GLB from raw arrays. */
export function simpleGlb(opts: {
  positions: number[];
  normals?: number[];
  uvs?: number[];
  indices?: number[];
  material?: any;
  name?: string;
  image?: Uint8Array;
}): Uint8Array {
  const g = new GltfBuilder();
  const attributes: Record<string, number> = { POSITION: g.accessor(opts.positions, 'VEC3', { minMax: true }) };
  if (opts.normals) attributes.NORMAL = g.accessor(opts.normals, 'VEC3');
  if (opts.uvs) attributes.TEXCOORD_0 = g.accessor(opts.uvs, 'VEC2');
  const prim: any = { attributes };
  if (opts.indices) prim.indices = g.accessor(opts.indices, 'SCALAR', { componentType: opts.positions.length / 3 > 65535 ? 5125 : 5123 });
  if (opts.material || opts.image) {
    const def = opts.material ?? { pbrMetallicRoughness: {} };
    if (opts.image) def.pbrMetallicRoughness = { ...def.pbrMetallicRoughness, baseColorTexture: { index: g.texture(g.image(opts.image, 'image/png')) } };
    prim.material = g.material(def);
  }
  const mesh = g.mesh({ name: opts.name ?? 'mesh', primitives: [prim] });
  g.scene([g.node({ mesh, name: opts.name ?? 'node' })]);
  return g.glb();
}

export type V3 = [number, number, number];

/** A node or instance transform; a missing part is identity. */
export interface Trs {
  t?: number[];
  r?: number[];
  s?: number[];
}

// A tetrahedron with three different edge lengths and unshared vertices, so no
// rotation or mirror maps it onto itself and every face has its own normal.
// Faces are counter-clockwise seen from outside.
export const TETRA_CORNERS: V3[] = [[0, 0, 0], [1, 0, 0], [0, 2, 0], [0, 0, 3]];
export const TETRA_FACES = [[0, 2, 1], [0, 1, 3], [0, 3, 2], [1, 2, 3]];
export const TETRA_FACE_NORMALS: V3[] = [[0, 0, -1], [0, -1, 0], [-1, 0, 0], [6 / 7, 3 / 7, 2 / 7]];

/** The given faces of that tetrahedron as vertex arrays (three vertices per face). */
export function tetra(faces: number[]): { positions: number[]; normals: number[]; uvs: number[]; indices: number[] } {
  const positions: number[] = [], normals: number[] = [], uvs: number[] = [], indices: number[] = [];
  for (const f of faces) {
    for (let k = 0; k < 3; k++) {
      indices.push(positions.length / 3);
      positions.push(...TETRA_CORNERS[TETRA_FACES[f][k]]);
      normals.push(...TETRA_FACE_NORMALS[f]);
      uvs.push((f * 3 + k) / 11, ((f * 3 + k) * 5 % 12) / 11);
    }
  }
  return { positions, normals, uvs, indices };
}

// glTF transforms applied to points one at a time, without matrices: tests
// compare the packer's output with these, so they share no code and no
// formula with the packer or the runtime.

/** `v` turned by the quaternion `q` (normalised here). */
export function rotatePoint(q: number[], v: number[]): V3 {
  const l = Math.hypot(q[0], q[1], q[2], q[3]);
  const [x, y, z, w] = q.map((c) => c / l);
  const cx = y * v[2] - z * v[1], cy = z * v[0] - x * v[2], cz = x * v[1] - y * v[0];
  const dx = y * cz - z * cy, dy = z * cx - x * cz, dz = x * cy - y * cx;
  return [v[0] + 2 * (w * cx + dx), v[1] + 2 * (w * cy + dy), v[2] + 2 * (w * cz + dz)];
}

/** T · R · S on a point. */
export function applyPoint(trs: Trs, p: number[]): V3 {
  const s = trs.s ?? [1, 1, 1], t = trs.t ?? [0, 0, 0];
  const r = rotatePoint(trs.r ?? [0, 0, 0, 1], [p[0] * s[0], p[1] * s[1], p[2] * s[2]]);
  return [r[0] + t[0], r[1] + t[1], r[2] + t[2]];
}

/** The inverse transpose of R · S on a normal (not normalised). */
export function applyNormal(trs: Trs, n: number[]): V3 {
  const s = trs.s ?? [1, 1, 1];
  return rotatePoint(trs.r ?? [0, 0, 0, 1], [n[0] / s[0], n[1] / s[1], n[2] / s[2]]);
}
