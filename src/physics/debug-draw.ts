// Debug line output. The physics module never draws: this writes line
// segments (x0 y0 z0 x1 y1 z1, six floats each) into a caller-provided
// Float32Array and, optionally, one packed 0xRRGGBB colour per segment into a
// Uint32Array. Output stops when the array is full; the return value is the
// number of segments written. Allocation-free.

import { cos, sin, TWO_PI } from './math.ts';
import { SHAPE_BOX, SHAPE_CAPSULE, SHAPE_CYLINDER, SHAPE_HEIGHTFIELD, SHAPE_HULL, SHAPE_MESH, SHAPE_PLANE, SHAPE_SPHERE } from './shapes.ts';
import { BF_AWAKE, BODY_DYNAMIC, BODY_KINEMATIC, CF_SENSOR, MS, M_COUNT, M_NX, M_POINTS, PS } from './store.ts';
import { heightfieldTriangle } from './heightfield.ts';
import type { World } from './world.ts';

export const DEBUG_SHAPES = 1, DEBUG_AABBS = 2, DEBUG_CONTACTS = 4, DEBUG_JOINTS = 8;

export const DEBUG_COLORS = {
  static: 0x8a8f99, kinematic: 0x5fb3d9, awake: 0xf2c14e, sleeping: 0x6c7a89, sensor: 0x7fd17f,
  aabb: 0xd96fd9, contact: 0xff4040, normal: 0xffa040, joint: 0x40d0ff,
};

const SEG = 16;
const CS = new Float64Array(SEG + 1), SN = new Float64Array(SEG + 1);
for (let i = 0; i <= SEG; i++) { CS[i] = cos(TWO_PI * i / SEG); SN[i] = sin(TWO_PI * i / SEG); }

class Writer {
  out: Float32Array = new Float32Array(0);
  colors: Uint32Array | null = null;
  n = 0;
  color = 0;
  // Current collider frame.
  readonly m = new Float64Array(9);
  readonly p = new Float64Array(3);

  line(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): void {
    const o = 6 * this.n;
    if (o + 6 > this.out.length) return;
    const out = this.out;
    out[o] = x0; out[o + 1] = y0; out[o + 2] = z0; out[o + 3] = x1; out[o + 4] = y1; out[o + 5] = z1;
    if (this.colors && this.n < this.colors.length) this.colors[this.n] = this.color;
    this.n++;
  }

  /** Line between local points of the current frame. */
  local(ax: number, ay: number, az: number, bx: number, by: number, bz: number): void {
    const m = this.m, p = this.p;
    this.line(
      m[0] * ax + m[1] * ay + m[2] * az + p[0], m[3] * ax + m[4] * ay + m[5] * az + p[1], m[6] * ax + m[7] * ay + m[8] * az + p[2],
      m[0] * bx + m[1] * by + m[2] * bz + p[0], m[3] * bx + m[4] * by + m[5] * bz + p[1], m[6] * bx + m[7] * by + m[8] * bz + p[2]);
  }

  /** Circle of radius r in a local plane: axis 0 = YZ, 1 = XZ, 2 = XY, centred at (cx, cy, cz). */
  circle(axis: number, r: number, cx: number, cy: number, cz: number): void {
    for (let i = 0; i < SEG; i++) {
      const a0 = CS[i] * r, b0 = SN[i] * r, a1 = CS[i + 1] * r, b1 = SN[i + 1] * r;
      if (axis === 0) this.local(cx, cy + a0, cz + b0, cx, cy + a1, cz + b1);
      else if (axis === 1) this.local(cx + a0, cy, cz + b0, cx + a1, cy, cz + b1);
      else this.local(cx + a0, cy + b0, cz, cx + a1, cy + b1, cz);
    }
  }
}

const W = new Writer();
const tri = new Float64Array(9);

/**
 * Writes debug lines for the world into `out` (6 floats per segment) and
 * colours into `colors` when given. flags: DEBUG_SHAPES | DEBUG_AABBS |
 * DEBUG_CONTACTS | DEBUG_JOINTS. Triangle meshes and heightfields draw at
 * most `maxTriangles` triangles each. Returns the segment count.
 */
export function debugDraw(w: World, out: Float32Array, colors: Uint32Array | null = null, flags = DEBUG_SHAPES | DEBUG_CONTACTS | DEBUG_JOINTS, maxTriangles = 2000): number {
  W.out = out; W.colors = colors; W.n = 0;
  const C = w.colliders, B = w.bodies;
  for (let c = 0; c < C.high; c++) {
    if (!C.live[c]) continue;
    const b = C.body[c];
    if (flags & DEBUG_AABBS) {
      W.color = DEBUG_COLORS.aabb;
      const a = C.aabb, o = 6 * c;
      if (w.shapes[C.shape[c]].type !== SHAPE_PLANE) boxLines(a[o], a[o + 1], a[o + 2], a[o + 3], a[o + 4], a[o + 5]);
    }
    if (!(flags & DEBUG_SHAPES)) continue;
    W.color = C.flags[c] & CF_SENSOR ? DEBUG_COLORS.sensor
      : B.type[b] === BODY_DYNAMIC ? ((B.flags[b] & BF_AWAKE) ? DEBUG_COLORS.awake : DEBUG_COLORS.sleeping)
        : B.type[b] === BODY_KINEMATIC ? DEBUG_COLORS.kinematic : DEBUG_COLORS.static;
    for (let k = 0; k < 9; k++) W.m[k] = C.worldMat[9 * c + k];
    W.p[0] = C.worldPos[3 * c]; W.p[1] = C.worldPos[3 * c + 1]; W.p[2] = C.worldPos[3 * c + 2];
    drawShape(w, c, maxTriangles);
  }
  if (flags & DEBUG_CONTACTS) {
    const K = w.contacts, M = K.mdata;
    for (let k = 0; k < K.high; k++) {
      if (!K.live[k]) continue;
      for (let m = K.manifold[k]; m >= 0; m = K.mnext[m]) {
        const mo = m * MS, count = M[mo + M_COUNT];
        const nx = M[mo + M_NX], ny = M[mo + M_NX + 1], nz = M[mo + M_NX + 2];
        for (let j = 0; j < count; j++) {
          const p = mo + M_POINTS + j * PS;
          const x = M[p], y = M[p + 1], z = M[p + 2];
          const s = 0.01;
          W.color = DEBUG_COLORS.contact;
          W.line(x - s, y, z, x + s, y, z); W.line(x, y - s, z, x, y + s, z); W.line(x, y, z - s, x, y, z + s);
          W.color = DEBUG_COLORS.normal;
          W.line(x, y, z, x + nx * 0.05, y + ny * 0.05, z + nz * 0.05);
        }
      }
    }
  }
  const J = w.joints;
  if ((flags & DEBUG_JOINTS) !== 0 && J !== null) {
    W.color = DEBUG_COLORS.joint;
    for (let j = 0; j < J.high; j++) {
      if (!J.live[j] || J.isBroken(j)) continue;
      J.anchors(w, j, anchors);
      const a = J.bodyA[j], b = J.bodyB[j];
      W.line(B.pos[3 * a], B.pos[3 * a + 1], B.pos[3 * a + 2], anchors[0], anchors[1], anchors[2]);
      W.line(anchors[0], anchors[1], anchors[2], anchors[3], anchors[4], anchors[5]);
      W.line(anchors[3], anchors[4], anchors[5], B.pos[3 * b], B.pos[3 * b + 1], B.pos[3 * b + 2]);
    }
  }
  return W.n;
}
const anchors = new Float64Array(6);

function boxLines(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): void {
  W.line(x0, y0, z0, x1, y0, z0); W.line(x0, y1, z0, x1, y1, z0); W.line(x0, y0, z1, x1, y0, z1); W.line(x0, y1, z1, x1, y1, z1);
  W.line(x0, y0, z0, x0, y1, z0); W.line(x1, y0, z0, x1, y1, z0); W.line(x0, y0, z1, x0, y1, z1); W.line(x1, y0, z1, x1, y1, z1);
  W.line(x0, y0, z0, x0, y0, z1); W.line(x1, y0, z0, x1, y0, z1); W.line(x0, y1, z0, x0, y1, z1); W.line(x1, y1, z0, x1, y1, z1);
}

function drawShape(w: World, c: number, maxTriangles: number): void {
  const s = w.shapes[w.colliders.shape[c]];
  const r = s.radius;
  switch (s.type) {
    case SHAPE_SPHERE: W.circle(0, r, 0, 0, 0); W.circle(1, r, 0, 0, 0); W.circle(2, r, 0, 0, 0); break;
    case SHAPE_CAPSULE: {
      const h = s.hy;
      W.circle(1, r, 0, h, 0); W.circle(1, r, 0, -h, 0);
      W.local(r, -h, 0, r, h, 0); W.local(-r, -h, 0, -r, h, 0); W.local(0, -h, r, 0, h, r); W.local(0, -h, -r, 0, h, -r);
      // Hemisphere outlines.
      for (let i = 0; i < SEG / 2; i++) {
        const a0 = CS[i] * r, b0 = SN[i] * r, a1 = CS[i + 1] * r, b1 = SN[i + 1] * r;
        W.local(a0, h + b0, 0, a1, h + b1, 0); W.local(0, h + b0, a0, 0, h + b1, a1);
        W.local(a0, -h - b0, 0, a1, -h - b1, 0); W.local(0, -h - b0, a0, 0, -h - b1, a1);
      }
      break;
    }
    case SHAPE_BOX: {
      const x = s.hx + r, y = s.hy + r, z = s.hz + r;
      W.local(-x, -y, -z, x, -y, -z); W.local(-x, y, -z, x, y, -z); W.local(-x, -y, z, x, -y, z); W.local(-x, y, z, x, y, z);
      W.local(-x, -y, -z, -x, y, -z); W.local(x, -y, -z, x, y, -z); W.local(-x, -y, z, -x, y, z); W.local(x, -y, z, x, y, z);
      W.local(-x, -y, -z, -x, -y, z); W.local(x, -y, -z, x, -y, z); W.local(-x, y, -z, -x, y, z); W.local(x, y, -z, x, y, z);
      break;
    }
    case SHAPE_CYLINDER: {
      const rr = s.hx + r, h = s.hy + r;
      W.circle(1, rr, 0, h, 0); W.circle(1, rr, 0, -h, 0);
      for (let i = 0; i < 4; i++) { const a = CS[i * 4] * rr, b = SN[i * 4] * rr; W.local(a, -h, b, a, h, b); }
      break;
    }
    case SHAPE_HULL: {
      const hh = s.hull!, v = hh.vertices;
      for (let e = 0; e < hh.edgeCount; e++) {
        const a = 3 * hh.edgeVerts[2 * e], b = 3 * hh.edgeVerts[2 * e + 1];
        W.local(v[a], v[a + 1], v[a + 2], v[b], v[b + 1], v[b + 2]);
      }
      break;
    }
    case SHAPE_PLANE: {
      // A 4 m square cross on the plane around its closest point to the origin.
      const n = s.plane, d = n[3];
      const tx = Math.abs(n[0]) < 0.9 ? 1 : 0, ty = tx === 1 ? 0 : 1;
      // u = t − (t·n)n, v = n × u.
      const tn = tx * n[0] + ty * n[1];
      let ux = tx - tn * n[0], uy = ty - tn * n[1], uz = -tn * n[2];
      const ul = Math.sqrt(ux * ux + uy * uy + uz * uz); ux /= ul; uy /= ul; uz /= ul;
      const vx = n[1] * uz - n[2] * uy, vy = n[2] * ux - n[0] * uz, vz = n[0] * uy - n[1] * ux;
      const cx = n[0] * d, cy = n[1] * d, cz = n[2] * d, e = 2;
      for (let i = -2; i <= 2; i++) {
        W.local(cx + ux * e + vx * i, cy + uy * e + vy * i, cz + uz * e + vz * i, cx - ux * e + vx * i, cy - uy * e + vy * i, cz - uz * e + vz * i);
        W.local(cx + vx * e + ux * i, cy + vy * e + uy * i, cz + vz * e + uz * i, cx - vx * e + ux * i, cy - vy * e + uy * i, cz - vz * e + uz * i);
      }
      break;
    }
    case SHAPE_MESH: {
      const m = s.mesh!, V = m.vertices, I = m.indices;
      const n = Math.min(m.triangleCount, maxTriangles);
      for (let t = 0; t < n; t++) {
        const a = 3 * I[3 * t], b = 3 * I[3 * t + 1], cc = 3 * I[3 * t + 2];
        W.local(V[a], V[a + 1], V[a + 2], V[b], V[b + 1], V[b + 2]);
        W.local(V[b], V[b + 1], V[b + 2], V[cc], V[cc + 1], V[cc + 2]);
        W.local(V[cc], V[cc + 1], V[cc + 2], V[a], V[a + 1], V[a + 2]);
      }
      break;
    }
    case SHAPE_HEIGHTFIELD: {
      const hf = s.heightfield!;
      const n = Math.min(2 * (hf.cols - 1) * (hf.rows - 1), maxTriangles);
      for (let t = 0; t < n; t++) {
        heightfieldTriangle(hf, t, tri, 0);
        W.local(tri[0], tri[1], tri[2], tri[3], tri[4], tri[5]);
        W.local(tri[3], tri[4], tri[5], tri[6], tri[7], tri[8]);
        if (t & 1) W.local(tri[6], tri[7], tri[8], tri[0], tri[1], tri[2]);
      }
      break;
    }
  }
}
