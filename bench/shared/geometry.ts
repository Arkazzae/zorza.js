// Procedural meshes as plain float arrays (the neutral format every adapter
// translates). Parametric surfaces are tessellated on a (segU+1)×(segV+1)
// grid; triangles collapsed at poles are dropped; winding is chosen so front
// faces are counter-clockwise seen from the normal side.

import type { MeshData } from './types.ts';

interface Builder {
  pos: number[];
  nrm: number[];
  uv: number[];
  idx: number[];
  joints: number[];
  weights: number[];
}

export function builder(): Builder {
  return { pos: [], nrm: [], uv: [], idx: [], joints: [], weights: [] };
}

type V3 = [number, number, number];
interface Sample { p: V3; n: V3 }
type Surface = (u: number, v: number, o: Sample) => void;
type UvMap = (u: number, v: number) => [number, number];

const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a: V3, b: V3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

export function grid(b: Builder, segU: number, segV: number, surface: Surface, uvMap: UvMap = (u, v) => [u, v],
  skin?: (p: V3) => { j: number[]; w: number[] }): void {
  const base = b.pos.length / 3;
  const s: Sample = { p: [0, 0, 0], n: [0, 0, 0] };
  for (let j = 0; j <= segV; j++) {
    for (let i = 0; i <= segU; i++) {
      surface(i / segU, j / segV, s);
      const l = Math.hypot(s.n[0], s.n[1], s.n[2]) || 1;
      b.pos.push(s.p[0], s.p[1], s.p[2]);
      b.nrm.push(s.n[0] / l, s.n[1] / l, s.n[2] / l);
      const uv = uvMap(i / segU, j / segV);
      b.uv.push(uv[0], uv[1]);
      if (skin) { const w = skin(s.p); b.joints.push(...w.j); b.weights.push(...w.w); }
    }
  }
  const m0: Sample = { p: [0, 0, 0], n: [0, 0, 0] }, m1: Sample = { p: [0, 0, 0], n: [0, 0, 0] };
  surface(0.5 + 1e-3, 0.37, m1); surface(0.5 - 1e-3, 0.37, m0);
  const du: V3 = [m1.p[0] - m0.p[0], m1.p[1] - m0.p[1], m1.p[2] - m0.p[2]];
  surface(0.5, 0.37 + 1e-3, m1); surface(0.5, 0.37 - 1e-3, m0);
  const dv: V3 = [m1.p[0] - m0.p[0], m1.p[1] - m0.p[1], m1.p[2] - m0.p[2]];
  surface(0.5, 0.37, m0);
  const flip = dot(cross(du, dv), m0.n) < 0;
  const P = b.pos;
  const same = (x: number, y: number): boolean =>
    Math.abs(P[x * 3] - P[y * 3]) < 1e-7 && Math.abs(P[x * 3 + 1] - P[y * 3 + 1]) < 1e-7 && Math.abs(P[x * 3 + 2] - P[y * 3 + 2]) < 1e-7;
  const tri = (x: number, y: number, z: number): void => {
    if (same(x, y) || same(y, z) || same(x, z)) return;
    if (flip) b.idx.push(x, z, y); else b.idx.push(x, y, z);
  };
  const row = segU + 1;
  for (let j = 0; j < segV; j++) {
    for (let i = 0; i < segU; i++) {
      const a = base + j * row + i;
      tri(a, a + 1, a + row + 1);
      tri(a, a + row + 1, a + row);
    }
  }
}

export function finish(b: Builder, name: string): MeshData {
  const count = b.pos.length / 3;
  const positions = Float32Array.from(b.pos), normals = Float32Array.from(b.nrm);
  const min = new Float32Array([Infinity, Infinity, Infinity]), max = new Float32Array([-Infinity, -Infinity, -Infinity]);
  for (let i = 0; i < count; i++) for (let k = 0; k < 3; k++) {
    const v = positions[i * 3 + k];
    if (v < min[k]) min[k] = v;
    if (v > max[k]) max[k] = v;
  }
  // No material uses a normal map, so any unit tangent perpendicular to the normal will do.
  const tangents = new Float32Array(count * 4);
  for (let i = 0; i < count; i++) {
    const nx = normals[i * 3], ny = normals[i * 3 + 1], nz = normals[i * 3 + 2];
    let tx = nz, ty = 0, tz = -nx; // cross((0,1,0), n)
    if (tx * tx + tz * tz < 1e-6) { tx = 0; ty = -nz; tz = ny; } // cross((1,0,0), n)
    const l = Math.hypot(tx, ty, tz) || 1;
    tangents[i * 4] = tx / l; tangents[i * 4 + 1] = ty / l; tangents[i * 4 + 2] = tz / l; tangents[i * 4 + 3] = 1;
  }
  const mesh: MeshData = {
    name, positions, normals, tangents, uvs: Float32Array.from(b.uv),
    indices: count > 65535 ? Uint32Array.from(b.idx) : Uint16Array.from(b.idx),
    min, max,
    ...(b.joints.length ? { joints: Uint8Array.from(b.joints), weights: Float32Array.from(b.weights) } : {}),
  };
  return mesh;
}

export function triangleCount(m: MeshData): number {
  return m.indices.length / 3;
}

// ---- shapes (same family as examples/shared/mesh-gen.ts) ----

export function plane(b: Builder, sizeX: number, sizeZ: number, segX: number, segZ: number, uvRepeat: number): void {
  grid(b, segX, segZ, (u, v, o) => { o.p = [(u - 0.5) * sizeX, 0, (v - 0.5) * sizeZ]; o.n = [0, 1, 0]; }, (u, v) => [u * uvRepeat, v * uvRepeat]);
}

export function sphere(b: Builder, r: number, segU: number, segV: number): void {
  grid(b, segU, segV, (u, v, o) => {
    const th = v * Math.PI, ph = u * Math.PI * 2;
    const n: V3 = [Math.sin(th) * Math.sin(ph), Math.cos(th), Math.sin(th) * Math.cos(ph)];
    o.n = n; o.p = [n[0] * r, n[1] * r, n[2] * r];
  }, (u, v) => [u * 2, v]);
}

export function torus(b: Builder, R: number, r: number, segU: number, segV: number): void {
  grid(b, segU, segV, (u, v, o) => {
    const ph = u * Math.PI * 2, th = v * Math.PI * 2;
    o.n = [Math.cos(th) * Math.sin(ph), Math.sin(th), Math.cos(th) * Math.cos(ph)];
    o.p = [(R + r * Math.cos(th)) * Math.sin(ph), r * Math.sin(th), (R + r * Math.cos(th)) * Math.cos(ph)];
  }, (u, v) => [u * 4, v]);
}

const BOX_FACES: { n: V3; u: V3; v: V3 }[] = [
  { n: [0, 0, 1], u: [1, 0, 0], v: [0, -1, 0] },
  { n: [0, 0, -1], u: [-1, 0, 0], v: [0, -1, 0] },
  { n: [1, 0, 0], u: [0, 0, -1], v: [0, -1, 0] },
  { n: [-1, 0, 0], u: [0, 0, 1], v: [0, -1, 0] },
  { n: [0, 1, 0], u: [1, 0, 0], v: [0, 0, 1] },
  { n: [0, -1, 0], u: [1, 0, 0], v: [0, 0, -1] },
];

export function box(b: Builder, sx: number, sy: number, sz: number, seg = 1): void {
  for (const f of BOX_FACES) {
    const size = (a: V3): number => Math.abs(a[0]) * sx + Math.abs(a[1]) * sy + Math.abs(a[2]) * sz;
    const su = size(f.u), sv = size(f.v);
    const c: V3 = [f.n[0] * sx / 2, f.n[1] * sy / 2, f.n[2] * sz / 2];
    grid(b, seg, seg, (u, v, o) => {
      o.p = [c[0] + f.u[0] * (u - 0.5) * su + f.v[0] * (v - 0.5) * sv, c[1] + f.u[1] * (u - 0.5) * su + f.v[1] * (v - 0.5) * sv, c[2] + f.u[2] * (u - 0.5) * su + f.v[2] * (v - 0.5) * sv];
      o.n = f.n;
    });
  }
}

export function cylinder(b: Builder, r: number, h: number, seg: number, rows = 1): void {
  grid(b, seg, rows, (u, v, o) => {
    const ph = u * Math.PI * 2;
    o.n = [Math.sin(ph), 0, Math.cos(ph)];
    o.p = [r * Math.sin(ph), h / 2 - v * h, r * Math.cos(ph)];
  }, (u, v) => [u * 3, v]);
  for (const side of [1, -1]) {
    grid(b, seg, 1, (u, v, o) => {
      const ph = u * Math.PI * 2 * side, rr = v * r;
      o.p = [rr * Math.sin(ph), side * h / 2, rr * Math.cos(ph)];
      o.n = [0, side, 0];
    }, (u, v) => { const ph = u * Math.PI * 2 * side; return [0.5 + v * 0.5 * Math.sin(ph), 0.5 + v * 0.5 * Math.cos(ph) * side]; });
  }
}

/** Capsule along +Y from 0 to `height`. */
export function capsule(b: Builder, radius: number, height: number, segU: number, segV: number,
  skin?: (p: V3) => { j: number[]; w: number[] }, radiusAt?: (y: number) => number): void {
  const side = Math.max(0, height - 2 * radius);
  const arc = (Math.PI / 2) * radius;
  const total = arc * 2 + side;
  const profile = (v: number): { rho: number; y: number; nr: number; ny: number } => {
    const s = v * total;
    if (s < arc) { const a = Math.PI / 2 - s / radius; return { rho: radius * Math.cos(a), y: height - radius + radius * Math.sin(a), nr: Math.cos(a), ny: Math.sin(a) }; }
    if (s < arc + side) return { rho: radius, y: height - radius - (s - arc), nr: 1, ny: 0 };
    const a = -(s - arc - side) / radius;
    return { rho: radius * Math.cos(a), y: radius + radius * Math.sin(a), nr: Math.cos(a), ny: Math.sin(a) };
  };
  grid(b, segU, segV, (u, v, o) => {
    const ph = u * Math.PI * 2;
    const p = profile(v);
    const k = radiusAt ? radiusAt(p.y) : 1;
    o.p = [p.rho * k * Math.sin(ph), p.y, p.rho * k * Math.cos(ph)];
    o.n = [p.nr * Math.sin(ph), p.ny, p.nr * Math.cos(ph)];
  }, (u, v) => [u * 2, v], skin);
}
