// Procedural meshes in the engine's real quantised vertex layouts. Tangents
// follow the glTF / MikkTSpace convention: tangent = ∂P/∂u, and the
// bitangent sign is chosen so sign · cross(N, T) points along −∂P/∂v (image
// "up", since uv origin is top-left). Mirrored UVs therefore get sign −1.

import type { MeshDesc, VertexLayoutName } from '../../src/render/content-types.ts';
import { encodeVertices } from '../../src/render/vertex-layout.ts';

export interface MeshBuilder {
  pos: number[];
  nrm: number[];
  tan: number[];
  uv0: number[];
  uv1: number[];
  joints: number[];
  weights: number[];
  idx: number[];
  submeshes: { firstIndex: number; indexCount: number; material: number }[];
  open: number;
}

export function builder(): MeshBuilder {
  return { pos: [], nrm: [], tan: [], uv0: [], uv1: [], joints: [], weights: [], idx: [], submeshes: [], open: -1 };
}

export function beginSubmesh(b: MeshBuilder, material: number): void {
  endSubmesh(b);
  b.submeshes.push({ firstIndex: b.idx.length, indexCount: 0, material });
  b.open = b.submeshes.length - 1;
}

export function endSubmesh(b: MeshBuilder): void {
  if (b.open < 0) return;
  const s = b.submeshes[b.open];
  s.indexCount = b.idx.length - s.firstIndex;
  b.open = -1;
}

type V3 = [number, number, number];

export interface Sample {
  p: V3;
  n: V3;
}

/** Surface callback: position and unit normal at parameters (u, v) ∈ [0, 1]². */
export type Surface = (u: number, v: number, out: Sample) => void;
/** Texture mapping callback: uv0 at parameters (u, v). */
export type UvMap = (u: number, v: number) => [number, number];

const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: V3, b: V3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a: V3): V3 => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

/** Tangent frame from the surface and UV Jacobians at (u, v). */
function tangentAt(surface: Surface, uvMap: UvMap, u: number, v: number, n: V3): [number, number, number, number] {
  const h = 1e-4;
  const cu = Math.min(1 - h, Math.max(h, u)), cv = Math.min(1 - h, Math.max(h, v));
  const s0: Sample = { p: [0, 0, 0], n: [0, 0, 0] }, s1: Sample = { p: [0, 0, 0], n: [0, 0, 0] };
  surface(cu + h, cv, s1); surface(cu - h, cv, s0);
  const dPdu = sub(s1.p, s0.p);
  surface(cu, cv + h, s1); surface(cu, cv - h, s0);
  const dPdv = sub(s1.p, s0.p);
  const a1 = uvMap(cu + h, cv), a0 = uvMap(cu - h, cv), b1 = uvMap(cu, cv + h), b0 = uvMap(cu, cv - h);
  const Uu = a1[0] - a0[0], Vu = a1[1] - a0[1], Uv = b1[0] - b0[0], Vv = b1[1] - b0[1];
  const det = Uu * Vv - Uv * Vu || 1e-12;
  const dPdU: V3 = [(dPdu[0] * Vv - dPdv[0] * Vu) / det, (dPdu[1] * Vv - dPdv[1] * Vu) / det, (dPdu[2] * Vv - dPdv[2] * Vu) / det];
  const dPdV: V3 = [(dPdv[0] * Uu - dPdu[0] * Uv) / det, (dPdv[1] * Uu - dPdu[1] * Uv) / det, (dPdv[2] * Uu - dPdu[2] * Uv) / det];
  let t = sub(dPdU, [n[0] * dot(n, dPdU), n[1] * dot(n, dPdU), n[2] * dot(n, dPdU)]);
  if (Math.hypot(t[0], t[1], t[2]) < 1e-9) t = Math.abs(n[0]) < 0.9 ? cross([1, 0, 0], n) : cross([0, 1, 0], n);
  t = norm(t);
  const up: V3 = [-dPdV[0], -dPdV[1], -dPdV[2]];
  const sign = dot(cross(n, t), up) < 0 ? -1 : 1;
  return [t[0], t[1], t[2], sign];
}

export interface GridOptions {
  uv?: UvMap;
  uv1?: UvMap;
  /** Skin weights for a vertex at position p (skinned layout). */
  skin?: (p: V3) => { joints: number[]; weights: number[] };
}

/** Tessellates a parametric surface into a (segU+1) × (segV+1) vertex grid. */
export function grid(b: MeshBuilder, segU: number, segV: number, surface: Surface, opts: GridOptions = {}): void {
  const uvMap = opts.uv ?? ((u, v) => [u, v]);
  const base = b.pos.length / 3;
  const s: Sample = { p: [0, 0, 0], n: [0, 0, 0] };
  for (let j = 0; j <= segV; j++) {
    for (let i = 0; i <= segU; i++) {
      const u = i / segU, v = j / segV;
      surface(u, v, s);
      const n = norm(s.n);
      const t = tangentAt(surface, uvMap, u, v, n);
      const uv = uvMap(u, v);
      const uv1 = opts.uv1 ? opts.uv1(u, v) : [0, 0];
      b.pos.push(s.p[0], s.p[1], s.p[2]);
      b.nrm.push(n[0], n[1], n[2]);
      b.tan.push(t[0], t[1], t[2], t[3]);
      b.uv0.push(uv[0], uv[1]);
      b.uv1.push(uv1[0], uv1[1]);
      if (opts.skin) {
        const w = opts.skin([s.p[0], s.p[1], s.p[2]]);
        b.joints.push(...w.joints);
        b.weights.push(...w.weights);
      }
    }
  }
  // Winding: (a, b, c) with a→b along +u and b→c along +v is CCW from the
  // side cross(∂P/∂u, ∂P/∂v) points to; flip when that side is not the normal side.
  const m0: Sample = { p: [0, 0, 0], n: [0, 0, 0] }, m1: Sample = { p: [0, 0, 0], n: [0, 0, 0] };
  surface(0.5 + 1e-3, 0.37, m1); surface(0.5 - 1e-3, 0.37, m0);
  const du = sub(m1.p, m0.p);
  surface(0.5, 0.37 + 1e-3, m1); surface(0.5, 0.37 - 1e-3, m0);
  const dv = sub(m1.p, m0.p);
  surface(0.5, 0.37, m0);
  const flip = dot(cross(du, dv), m0.n) < 0;
  const row = segU + 1;
  const same = (x: number, y: number): boolean => {
    const P = b.pos;
    return Math.abs(P[x * 3] - P[y * 3]) < 1e-7 && Math.abs(P[x * 3 + 1] - P[y * 3 + 1]) < 1e-7 && Math.abs(P[x * 3 + 2] - P[y * 3 + 2]) < 1e-7;
  };
  const tri = (x: number, y: number, z: number): void => {
    if (same(x, y) || same(y, z) || same(x, z)) return; // collapsed pole / centre triangles
    if (flip) b.idx.push(x, z, y); else b.idx.push(x, y, z);
  };
  for (let j = 0; j < segV; j++) {
    for (let i = 0; i < segU; i++) {
      const a = base + j * row + i, bb = a + 1, c = a + row + 1, d = a + row;
      tri(a, bb, c);
      tri(a, c, d);
    }
  }
}

export interface MeshOptions {
  layout?: VertexLayoutName;
  /** Default material when no submesh was opened. */
  material?: number;
}

export function finish(b: MeshBuilder, name: string, opts: MeshOptions = {}): MeshDesc {
  endSubmesh(b);
  if (b.submeshes.length === 0) b.submeshes.push({ firstIndex: 0, indexCount: b.idx.length, material: opts.material ?? 0 });
  const layout = opts.layout ?? 'static';
  const count = b.pos.length / 3;
  const enc = encodeVertices(layout, {
    count,
    positions: Float32Array.from(b.pos), normals: Float32Array.from(b.nrm), tangents: Float32Array.from(b.tan),
    uv0: Float32Array.from(b.uv0), uv1: Float32Array.from(b.uv1),
    joints: layout === 'skinned' ? Uint8Array.from(b.joints) : undefined,
    weights: layout === 'skinned' ? Float32Array.from(b.weights) : undefined,
  });
  const wide = count > 65535;
  const indices = wide ? Uint32Array.from(b.idx) : Uint16Array.from(b.idx);
  return {
    name, layout, vertexCount: count, vertices: enc.bytes,
    indices: new Uint8Array(indices.buffer), indexFormat: wide ? 'uint32' : 'uint16',
    aabbMin: enc.aabbMin, aabbMax: enc.aabbMax, uvMin: enc.uvMin, uvMax: enc.uvMax,
    submeshes: b.submeshes.map(s => ({ ...s })),
  };
}

// ---------------------------------------------------------------------------
// Shapes

export function plane(b: MeshBuilder, sizeX: number, sizeZ: number, segX: number, segZ: number, uvRepeat: number, lightmapUv = false): void {
  grid(b, segX, segZ, (u, v, o) => { o.p = [(u - 0.5) * sizeX, 0, (v - 0.5) * sizeZ]; o.n = [0, 1, 0]; },
    { uv: (u, v) => [u * uvRepeat, v * uvRepeat], uv1: lightmapUv ? (u, v) => [u, v] : undefined });
}

/** Vertical plane facing +Z, centred at the origin. */
export function quad(b: MeshBuilder, sizeX: number, sizeY: number, uvRepeat = 1): void {
  grid(b, 1, 1, (u, v, o) => { o.p = [(u - 0.5) * sizeX, (0.5 - v) * sizeY, 0]; o.n = [0, 0, 1]; }, { uv: (u, v) => [u * uvRepeat, v * uvRepeat] });
}

export function sphere(b: MeshBuilder, radius: number, segU: number, segV: number, uvRepeat = 1, opts: GridOptions = {}): void {
  grid(b, segU, segV, (u, v, o) => {
    const th = v * Math.PI, ph = u * Math.PI * 2;
    const n: V3 = [Math.sin(th) * Math.sin(ph), Math.cos(th), Math.sin(th) * Math.cos(ph)];
    o.n = n; o.p = [n[0] * radius, n[1] * radius, n[2] * radius];
  }, { uv: (u, v) => [u * uvRepeat * 2, v * uvRepeat], ...opts });
}

export function torus(b: MeshBuilder, R: number, r: number, segU: number, segV: number, uvRepeat = 1): void {
  grid(b, segU, segV, (u, v, o) => {
    const ph = u * Math.PI * 2, th = v * Math.PI * 2;
    const n: V3 = [Math.cos(th) * Math.sin(ph), Math.sin(th), Math.cos(th) * Math.cos(ph)];
    o.n = n;
    o.p = [(R + r * Math.cos(th)) * Math.sin(ph), r * Math.sin(th), (R + r * Math.cos(th)) * Math.cos(ph)];
  }, { uv: (u, v) => [u * uvRepeat * 4, v * uvRepeat] });
}

const BOX_FACES: { n: V3; u: V3; v: V3 }[] = [
  { n: [0, 0, 1], u: [1, 0, 0], v: [0, -1, 0] },
  { n: [0, 0, -1], u: [-1, 0, 0], v: [0, -1, 0] },
  { n: [1, 0, 0], u: [0, 0, -1], v: [0, -1, 0] },
  { n: [-1, 0, 0], u: [0, 0, 1], v: [0, -1, 0] },
  { n: [0, 1, 0], u: [1, 0, 0], v: [0, 0, 1] },
  { n: [0, -1, 0], u: [1, 0, 0], v: [0, 0, -1] },
];

/**
 * Axis-aligned box centred at the origin. `mirrorFace` (0–5) mirrors that
 * face's u so its tangent frame has bitangent sign −1.
 */
export function box(b: MeshBuilder, sx: number, sy: number, sz: number, seg = 1, uvScale = 1, mirrorFace = -1): void {
  const half: V3 = [sx / 2, sy / 2, sz / 2];
  BOX_FACES.forEach((f, fi) => {
    const size = (a: V3): number => Math.abs(a[0]) * sx + Math.abs(a[1]) * sy + Math.abs(a[2]) * sz;
    const su = size(f.u), sv = size(f.v);
    const c: V3 = [f.n[0] * half[0], f.n[1] * half[1], f.n[2] * half[2]];
    grid(b, seg, seg, (u, v, o) => {
      o.p = [c[0] + f.u[0] * (u - 0.5) * su + f.v[0] * (v - 0.5) * sv, c[1] + f.u[1] * (u - 0.5) * su + f.v[1] * (v - 0.5) * sv, c[2] + f.u[2] * (u - 0.5) * su + f.v[2] * (v - 0.5) * sv];
      o.n = f.n;
    }, { uv: fi === mirrorFace ? (u, v) => [(1 - u) * uvScale, v * uvScale] : (u, v) => [u * uvScale, v * uvScale] });
  });
}

/** Cylinder along Y from −h/2 to h/2 with flat caps (a disc when h is small). */
export function cylinder(b: MeshBuilder, radius: number, height: number, seg: number, rows = 1, uvRepeat = 1): void {
  grid(b, seg, rows, (u, v, o) => {
    const ph = u * Math.PI * 2;
    o.n = [Math.sin(ph), 0, Math.cos(ph)];
    o.p = [radius * Math.sin(ph), height / 2 - v * height, radius * Math.cos(ph)];
  }, { uv: (u, v) => [u * uvRepeat * 3, v * uvRepeat] });
  for (const side of [1, -1]) {
    grid(b, seg, 1, (u, v, o) => {
      const ph = u * Math.PI * 2 * side;
      const rr = v * radius;
      o.p = [rr * Math.sin(ph), (side * height) / 2, rr * Math.cos(ph)];
      o.n = [0, side, 0];
    }, {
      uv: (u, v) => {
        const ph = u * Math.PI * 2 * side, rr = v * 0.5;
        return [0.5 + rr * Math.sin(ph), 0.5 + rr * Math.cos(ph) * side];
      },
    });
  }
}

/** Capsule along +Y from 0 to `height`; optional skin over joints 0..2 at 0, h/2, h. */
export function capsule(b: MeshBuilder, radius: number, height: number, segU: number, segV: number, skinned = false): void {
  const side = Math.max(0, height - 2 * radius);
  const arc = (Math.PI / 2) * radius;
  const total = arc * 2 + side;
  const profile = (v: number): { rho: number; y: number; nr: number; ny: number } => {
    const s = v * total; // from the top down
    if (s < arc) { const a = Math.PI / 2 - s / radius; return { rho: radius * Math.cos(a), y: height - radius + radius * Math.sin(a), nr: Math.cos(a), ny: Math.sin(a) }; }
    if (s < arc + side) return { rho: radius, y: height - radius - (s - arc), nr: 1, ny: 0 };
    const a = -(s - arc - side) / radius;
    return { rho: radius * Math.cos(a), y: radius + radius * Math.sin(a), nr: Math.cos(a), ny: Math.sin(a) };
  };
  grid(b, segU, segV, (u, v, o) => {
    const ph = u * Math.PI * 2;
    const p = profile(v);
    o.p = [p.rho * Math.sin(ph), p.y, p.rho * Math.cos(ph)];
    o.n = [p.nr * Math.sin(ph), p.ny, p.nr * Math.cos(ph)];
  }, {
    uv: (u, v) => [u * 2, v],
    skin: skinned ? p => {
      const t = Math.min(1, Math.max(0, p[1] / height)) * 2;
      return t <= 1 ? { joints: [0, 1, 0, 0], weights: [1 - t, t, 0, 0] } : { joints: [1, 2, 0, 0], weights: [2 - t, t - 1, 0, 0] };
    } : undefined,
  });
}

/**
 * Thin rounded panel in the XY plane facing +Z: rounded rectangle front
 * (submesh `frontMaterial`), back and edge (submesh `backMaterial`). The
 * back's u is mirrored so its texture reads correctly from behind.
 */
export function roundedPanel(b: MeshBuilder, w: number, h: number, t: number, r: number, cornerSeg: number, frontMaterial: number, backMaterial: number): void {
  const outline: [number, number][] = [];
  const corners: [number, number, number][] = [[w / 2 - r, h / 2 - r, 0], [-w / 2 + r, h / 2 - r, Math.PI / 2], [-w / 2 + r, -h / 2 + r, Math.PI], [w / 2 - r, -h / 2 + r, Math.PI * 1.5]];
  for (const [cx, cy, a0] of corners) for (let k = 0; k <= cornerSeg; k++) {
    const a = a0 + (k / cornerSeg) * (Math.PI / 2);
    outline.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
  }
  const face = (z: number, nz: number): void => {
    const base = b.pos.length / 3;
    const pts: [number, number][] = [[0, 0], ...outline];
    for (const [x, y] of pts) {
      b.pos.push(x, y, z);
      b.nrm.push(0, 0, nz);
      // Front: T = +X, back: u mirrored so T = −X; both have bitangent +Y (image up) → sign +1.
      b.tan.push(nz > 0 ? 1 : -1, 0, 0, 1);
      b.uv0.push(nz > 0 ? 0.5 + x / w : 0.5 - x / w, 0.5 - y / h);
      b.uv1.push(0, 0);
    }
    const n = outline.length;
    for (let k = 0; k < n; k++) {
      const a = base + 1 + k, c = base + 1 + ((k + 1) % n);
      // outline runs counter-clockwise seen from +Z
      if (nz > 0) b.idx.push(base, a, c); else b.idx.push(base, c, a);
    }
  };
  beginSubmesh(b, frontMaterial);
  face(t / 2, 1);
  beginSubmesh(b, backMaterial);
  face(-t / 2, -1);
  // Edge strip.
  const base = b.pos.length / 3;
  const n = outline.length;
  let perimeter = 0;
  for (let k = 0; k <= n; k++) {
    const [x, y] = outline[k % n];
    const [px, py] = outline[(k + n - 1) % n], [nx, ny] = outline[(k + 1) % n];
    if (k > 0) { const [qx, qy] = outline[k - 1]; perimeter += Math.hypot(x - qx, y - qy); }
    const tx = nx - px, ty = ny - py, tl = Math.hypot(tx, ty) || 1;
    const ox = ty / tl, oy = -tx / tl; // outward normal of a CCW outline
    for (const z of [t / 2, -t / 2]) {
      b.pos.push(x, y, z);
      b.nrm.push(ox, oy, 0);
      // u runs along the outline (tangent), v from front to back: −∂P/∂v = +Z; cross(N, T) for a CCW outline is +Z → sign +1.
      b.tan.push(tx / tl, ty / tl, 0, 1);
      b.uv0.push(perimeter * 4, z > 0 ? 0 : 1);
      b.uv1.push(0, 0);
    }
  }
  for (let k = 0; k < n; k++) {
    const a = base + k * 2, c = base + (k + 1) * 2;
    b.idx.push(a, a + 1, c + 1, a, c + 1, c);
  }
}
