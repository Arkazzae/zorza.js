import { C, COLLIDER_STRIDE, VERTICES_STRIDE, type Store2D } from './store.ts';

export const CONTACT_SLOP = 0.0005;
/** Distance over which the solver can cap the closing speed before impact. */
export const CONTACT_MARGIN = 0.012;

/**
 * Reused narrow-phase result. Normals point from collider A into collider B.
 * Write contacts directly into the arrays. Passing their fractional coordinates
 * to a helper boxes them when V8 cannot inline the call.
 */
export class Manifold2D {
  nx = 0;
  ny = 0;
  count = 0;
  readonly point = new Float64Array(6); // two (x, y, penetration) triples
  readonly feature = new Uint16Array(2);
}

function circles(c: Float64Array, a: number, b: number, out: Manifold2D): void {
  const ax = c[a + C.wx], ay = c[a + C.wy], dx = c[b + C.wx] - ax, dy = c[b + C.wy] - ay;
  const ra = c[a + C.radius], radii = ra + c[b + C.radius];
  const distance = Math.sqrt(dx * dx + dy * dy);
  if (distance > radii + CONTACT_MARGIN) return;
  const nx = distance > 0 ? dx / distance : 1, ny = distance > 0 ? dy / distance : 0;
  const depth = radii - distance, arm = ra - depth / 2;
  out.nx = nx; out.ny = ny;
  out.point[0] = ax + nx * arm; out.point[1] = ay + ny * arm; out.point[2] = depth;
  out.feature[0] = 0; out.count = 1;
}

function circlePolygon(store: Store2D, circle: number, polygon: number, flip: boolean, out: Manifold2D): void {
  const c = store.colliders, v = store.vertices, n = store.normals;
  const p = polygon * COLLIDER_STRIDE, first = polygon * VERTICES_STRIDE;
  const count = c[p + C.count], x = c[circle + C.wx], y = c[circle + C.wy], radius = c[circle + C.radius];
  let face = 0, separation = -Infinity;
  for (let i = 0; i < count; i++) {
    const at = first + i * 2;
    const d = (x - v[at]) * n[at] + (y - v[at + 1]) * n[at + 1];
    if (d > radius + CONTACT_MARGIN) return;
    if (d > separation) { separation = d; face = i; }
  }
  const at = first + face * 2, next = first + ((face + 1) % count) * 2;
  let nx = -n[at], ny = -n[at + 1], feature = face * 3;
  if (separation >= 0) {
    const ex = v[next] - v[at], ey = v[next + 1] - v[at + 1];
    const dot = (x - v[at]) * ex + (y - v[at + 1]) * ey;
    const lengthSq = ex * ex + ey * ey;
    if (dot <= 0 || dot >= lengthSq) {
      const end = dot <= 0 ? at : next, dx = v[end] - x, dy = v[end + 1] - y;
      const distance = Math.sqrt(dx * dx + dy * dy);
      if (distance > radius + CONTACT_MARGIN) return;
      if (distance > 0) { nx = dx / distance; ny = dy / distance; }
      separation = distance;
      feature += end === at ? 1 : 2;
    }
  }
  const depth = radius - separation, arm = radius - depth / 2;
  out.nx = flip ? -nx : nx; out.ny = flip ? -ny : ny;
  out.point[0] = x + nx * arm; out.point[1] = y + ny * arm; out.point[2] = depth;
  out.feature[0] = feature; out.count = 1;
}

function separatingFace(store: Store2D, a: number, b: number, scratch: Float64Array, offset: number): boolean {
  const c = store.colliders, vertices = store.vertices, normals = store.normals;
  const ac = c[a * COLLIDER_STRIDE + C.count], bc = c[b * COLLIDER_STRIDE + C.count];
  const af = a * VERTICES_STRIDE, bf = b * VERTICES_STRIDE;
  let best = -Infinity, face = 0;
  for (let i = 0; i < ac; i++) {
    const a0 = af + i * 2, nx = normals[a0], ny = normals[a0 + 1], ax = vertices[a0], ay = vertices[a0 + 1];
    let min = Infinity;
    if (bc === 4) {
      min = Math.min(
        nx * (vertices[bf] - ax) + ny * (vertices[bf + 1] - ay),
        nx * (vertices[bf + 2] - ax) + ny * (vertices[bf + 3] - ay),
        nx * (vertices[bf + 4] - ax) + ny * (vertices[bf + 5] - ay),
        nx * (vertices[bf + 6] - ax) + ny * (vertices[bf + 7] - ay),
      );
    } else {
      for (let j = 0; j < bc; j++) {
        const b0 = bf + j * 2;
        min = Math.min(min, nx * (vertices[b0] - ax) + ny * (vertices[b0 + 1] - ay));
      }
    }
    if (min > CONTACT_MARGIN) return false;
    if (min > best) { best = min; face = i; }
  }
  scratch[offset] = best;
  scratch[offset + 1] = face;
  return true;
}

function polygons(store: Store2D, a: number, b: number, out: Manifold2D, scratch: Float64Array): void {
  if (!separatingFace(store, a, b, scratch, 0) || !separatingFace(store, b, a, scratch, 2)) return;
  // Favor the previous canonical side for nearly parallel opposing faces.
  const flip = scratch[2] > scratch[0] + CONTACT_SLOP / 2;
  const ref = flip ? b : a, inc = flip ? a : b, face = scratch[flip ? 3 : 1];
  const rf = ref * VERTICES_STRIDE, inf = inc * VERTICES_STRIDE, c = store.colliders, v = store.vertices, n = store.normals;
  const face0 = rf + face * 2, face1 = rf + ((face + 1) % c[ref * COLLIDER_STRIDE + C.count]) * 2;
  const nx = n[face0], ny = n[face0 + 1], x = v[face0], y = v[face0 + 1], tx = -ny, ty = nx;
  const edgeLength = tx * (v[face1] - x) + ty * (v[face1 + 1] - y);
  const incCount = c[inc * COLLIDER_STRIDE + C.count];
  let edge = 0, opposing = Infinity;
  for (let i = 0; i < incCount; i++) {
    const at = inf + i * 2, dot = n[at] * nx + n[at + 1] * ny;
    if (dot < opposing) { opposing = dot; edge = i; }
  }
  let p = inf + edge * 2, q = inf + ((edge + 1) % incCount) * 2;
  let left = tx * (v[p] - x) + ty * (v[p + 1] - y), right = tx * (v[q] - x) + ty * (v[q + 1] - y);
  let reversed = false;
  if (left > right) { const swap = p; p = q; q = swap; const value = left; left = right; right = value; reversed = true; }
  if (right < -CONTACT_SLOP || left > edgeLength + CONTACT_SLOP) return;
  const length = right - left, dx = v[q] - v[p], dy = v[q + 1] - v[p + 1];
  const start = length > 0 ? Math.min(1, Math.max(0, -left / length)) : 0;
  const end = length > 0 ? Math.max(0, Math.min(1, (edgeLength - left) / length)) : 1;
  if (start > end) return;
  out.nx = flip ? -nx : nx; out.ny = flip ? -ny : ny;
  const code = (((flip ? 8 : 0) + face) * 8 + edge) * 4;
  const px = v[p] + dx * start, py = v[p + 1] + dy * start;
  const d0 = (px - x) * nx + (py - y) * ny;
  if (d0 <= CONTACT_MARGIN) {
    out.point[0] = px - d0 * nx / 2; out.point[1] = py - d0 * ny / 2; out.point[2] = -d0;
    out.feature[0] = code + (start > 0 ? 2 : Number(reversed)); out.count = 1;
  }
  if (end > start) {
    const qx = v[p] + dx * end, qy = v[p + 1] + dy * end;
    const d1 = (qx - x) * nx + (qy - y) * ny;
    if (d1 <= CONTACT_MARGIN) {
      const i = out.count++, at = i * 3;
      out.point[at] = qx - d1 * nx / 2; out.point[at + 1] = qy - d1 * ny / 2; out.point[at + 2] = -d1;
      out.feature[i] = code + (end < 1 ? 3 : Number(!reversed));
    }
  }
}

export function collide2D(store: Store2D, a: number, b: number, out: Manifold2D, scratch: Float64Array): void {
  out.count = 0;
  const ac = a * COLLIDER_STRIDE, bc = b * COLLIDER_STRIDE;
  if (!store.colliders[ac + C.count]) {
    if (!store.colliders[bc + C.count]) circles(store.colliders, ac, bc, out);
    else circlePolygon(store, ac, b, false, out);
  } else if (!store.colliders[bc + C.count]) circlePolygon(store, bc, a, true, out);
  else polygons(store, a, b, out, scratch);
}

export class Cast2D {
  fraction = 1;
  nx = 0;
  ny = 0;
}

export function containsPoint2D(store: Store2D, slot: number, x: number, y: number): boolean {
  const c = store.colliders, o = slot * COLLIDER_STRIDE, count = c[o + C.count];
  if (!count) {
    const dx = x - c[o + C.wx], dy = y - c[o + C.wy], r = c[o + C.radius];
    return dx * dx + dy * dy <= r * r;
  }
  const v = store.vertices, n = store.normals, start = slot * VERTICES_STRIDE;
  for (let i = start; i < start + count * 2; i += 2) {
    if ((x - v[i]) * n[i] + (y - v[i + 1]) * n[i + 1] > 0) return false;
  }
  return true;
}

function castCircle(x: number, y: number, dx: number, dy: number, cx: number, cy: number, r: number, out: Cast2D): boolean {
  const rx = x - cx, ry = y - cy, a = dx * dx + dy * dy, b = rx * dx + ry * dy;
  const c = rx * rx + ry * ry - r * r;
  if (!(a > 0) || b >= 0 || c < -CONTACT_SLOP * r) return false;
  const disc = b * b - a * c;
  if (disc < 0) return false;
  const t = Math.max(0, c / (-b + Math.sqrt(disc)));
  if (t > out.fraction) return false;
  const nx = rx + dx * t, ny = ry + dy * t, length = Math.sqrt(nx * nx + ny * ny);
  if (length === 0) return false;
  out.fraction = t; out.nx = nx / length; out.ny = ny / length;
  return true;
}

/** Casts a moving point or circle against a fixed collider. Initial overlap is handled by discrete contacts. */
export function castCollider2D(
  store: Store2D, slot: number, x: number, y: number, dx: number, dy: number, radius: number, out: Cast2D,
): boolean {
  const c = store.colliders, o = slot * COLLIDER_STRIDE, count = c[o + C.count];
  if (!count) return castCircle(x, y, dx, dy, c[o + C.wx], c[o + C.wy], radius + c[o + C.radius], out);
  const v = store.vertices, n = store.normals, first = slot * VERTICES_STRIDE;
  let hit = false;
  for (let i = 0; i < count; i++) {
    const p = first + i * 2, q = first + ((i + 1) % count) * 2;
    const nx = n[p], ny = n[p + 1], speed = dx * nx + dy * ny;
    const distance = (x - v[p]) * nx + (y - v[p + 1]) * ny - radius;
    if (speed < 0 && distance >= -CONTACT_SLOP) {
      const t = Math.max(0, -distance / speed);
      if (t <= out.fraction) {
        const tx = -ny, ty = nx, projection = (x + dx * t - v[p]) * tx + (y + dy * t - v[p + 1]) * ty;
        const length = (v[q] - v[p]) * tx + (v[q + 1] - v[p + 1]) * ty;
        let onEdge = projection >= 0 && projection <= length;
        if (!onEdge && radius === 0) {
          // Point rays have no vertex circle to catch an entry at a shared endpoint. Recheck in
          // coordinates relative to the edge, allowing only the error of the multiply/adds.
          const rx = x - v[p], ry = y - v[p + 1], mx = dx * t, my = dy * t;
          const local = (rx + mx) * tx + (ry + my) * ty;
          const error = 8 * Number.EPSILON * (Math.abs(rx) + Math.abs(ry) + Math.abs(mx) + Math.abs(my) + length);
          onEdge = local >= -error && local <= length + error;
        }
        if (onEdge) {
          out.fraction = t; out.nx = nx; out.ny = ny;
          hit = true;
        }
      }
    }
    if (radius > 0 && castCircle(x, y, dx, dy, v[p], v[p + 1], radius, out)) hit = true;
  }
  return hit;
}
