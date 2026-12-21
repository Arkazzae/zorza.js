// Triangulation of one planar polygon of a file's face: the plane from Newell's method, then ear clipping
// (G. Meisters, "Polygons have ears", 1975) in the projection along the normal's largest axis. A convex polygon
// becomes a fan from its first corner.

/** Above this many corners a polygon is cut as a fan: ear clipping is quadratic at best. */
const EAR_LIMIT = 4096;

/**
 * Appends to `out` the corner numbers (0 to corners.length - 1) of corners.length - 2 triangles with the winding
 * of the polygon. Returns false where the ring is not a simple polygon and part of it was fanned instead.
 */
export function triangulatePolygon(positions: ArrayLike<number>, corners: ArrayLike<number>, out: number[]): boolean {
  const n = corners.length;
  if (n === 3) { out.push(0, 1, 2); return true; }
  let nx = 0, ny = 0, nz = 0;
  for (let i = 0; i < n; i++) {
    const a = corners[i] * 3, b = corners[(i + 1) % n] * 3;
    nx += (positions[a + 1] - positions[b + 1]) * (positions[a + 2] + positions[b + 2]);
    ny += (positions[a + 2] - positions[b + 2]) * (positions[a] + positions[b]);
    nz += (positions[a] - positions[b]) * (positions[a + 1] + positions[b + 1]);
  }
  const ax = Math.abs(nx), ay = Math.abs(ny), az = Math.abs(nz);
  // The two axes kept, ordered so that the polygon is counter-clockwise in them.
  let u = 0, v = 1, sign = nz;
  if (ax > ay && ax > az) { u = 1; v = 2; sign = nx; } else if (ay > az) { u = 2; v = 0; sign = ny; }
  if (sign < 0) { const t = u; u = v; v = t; }
  const x = new Float64Array(n), y = new Float64Array(n);
  for (let i = 0; i < n; i++) { x[i] = positions[corners[i] * 3 + u]; y[i] = positions[corners[i] * 3 + v]; }
  const turn = (a: number, b: number, c: number): number => (x[b] - x[a]) * (y[c] - y[a]) - (y[b] - y[a]) * (x[c] - x[a]);
  const fan = (ring: readonly number[]): void => {
    for (let i = 1; i + 1 < ring.length; i++) out.push(ring[0], ring[i], ring[i + 1]);
  };
  const ring = Array.from({ length: n }, (_, i) => i);
  let convex = true;
  for (let i = 0; i < n && convex; i++) convex = turn(i, (i + 1) % n, (i + 2) % n) >= 0;
  // A star turns left at every corner too, but winds twice: its turning angles sum to more than one circle.
  if (convex) {
    let angle = 0;
    for (let i = 0; i < n; i++) {
      const a = i, b = (i + 1) % n, c = (i + 2) % n;
      angle += Math.atan2(turn(a, b, c), (x[b] - x[a]) * (x[c] - x[b]) + (y[b] - y[a]) * (y[c] - y[b]));
    }
    fan(ring);
    return angle < 3 * Math.PI;
  }
  if (n > EAR_LIMIT) { fan(ring); return false; }
  let i = 0, stall = 0;
  while (ring.length > 3) {
    const m = ring.length;
    const a = ring[(i + m - 1) % m], b = ring[i % m], c = ring[(i + 1) % m];
    let ear = turn(a, b, c) > 0;
    for (let k = 0; ear && k < m; k++) {
      const p = ring[k];
      if (p === a || p === b || p === c) continue;
      if ((x[p] === x[a] && y[p] === y[a]) || (x[p] === x[b] && y[p] === y[b]) || (x[p] === x[c] && y[p] === y[c])) continue;
      ear = !(turn(a, b, p) >= 0 && turn(b, c, p) >= 0 && turn(c, a, p) >= 0);
    }
    if (ear) {
      out.push(a, b, c);
      ring.splice(i % m, 1);
      stall = 0;
    } else {
      i++;
      if (++stall > m) {
        // A corner on a straight edge clips as a triangle without area; anything else is not a simple polygon.
        let flat = -1;
        for (let k = 0; k < m && flat < 0; k++) if (turn(ring[(k + m - 1) % m], ring[k], ring[(k + 1) % m]) === 0) flat = k;
        if (flat < 0) { fan(ring); return false; }
        out.push(ring[(flat + m - 1) % m], ring[flat], ring[(flat + 1) % m]);
        ring.splice(flat, 1);
        stall = 0;
      }
    }
    i %= ring.length;
  }
  out.push(ring[0], ring[1], ring[2]);
  return true;
}
