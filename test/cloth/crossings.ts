import type { Net } from '../../src/cloth/solve.ts';

/** How many threads of a net go through one of its own faces, each looked at with Möller and Trumbore's test (1997). */
export function crossings({ positions: p, columns: w, rows: h }: Net): number {
  const cell = 0.12, faces = new Map<string, number[][]>(), at = (point: number): number[] => [0, 1, 2].map((k) => Math.floor(p[point * 3 + k] / cell));
  for (let r = 0; r < h - 1; r++) for (let c = 0; c < w - 1; c++) {
    const a = r * w + c;
    for (const face of [[a, a + 1, a + w], [a + 1, a + w + 1, a + w]]) {
      const cells = face.map(at), [x0, y0, z0] = [0, 1, 2].map((k) => Math.min(...cells.map((c) => c[k]))), [x1, y1, z1] = [0, 1, 2].map((k) => Math.max(...cells.map((c) => c[k])));
      for (let x = x0!; x <= x1!; x++) for (let y = y0!; y <= y1!; y++) for (let z = z0!; z <= z1!; z++) { const key = `${x},${y},${z}`; faces.set(key, [...faces.get(key) ?? [], face]); }
    }
  }
  const from = (a: number, b: number): number[] => [0, 1, 2].map((k) => p[b * 3 + k] - p[a * 3 + k]), dot = (u: number[], v: number[]): number => u[0] * v[0] + u[1] * v[1] + u[2] * v[2];
  const cross = (u: number[], v: number[]): number[] => [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
  let count = 0;
  for (let i = 0; i < w * h; i++) for (const j of [i % w < w - 1 ? i + 1 : -1, i + w < w * h ? i + w : -1]) {
    if (j < 0) continue;
    // No thread is longer than a cell, so the cells of its two ends hold all that it may meet.
    for (const [a, b, c] of new Set([i, j].flatMap((end) => faces.get(at(end).join()) ?? []) as [number, number, number][])) {
      if ([a, b, c].some((corner) => corner === i || corner === j)) continue;
      const way = from(i, j), u = from(a, b), v = from(a, c), q = cross(way, v), det = dot(u, q), s = from(a, i), r = cross(s, u), x = dot(s, q) / det, y = dot(way, r) / det, t = dot(v, r) / det;
      if (Math.abs(det) > 1e-14 && x >= 0 && y >= 0 && x + y <= 1 && t > 0 && t < 1) count++;
    }
  }
  return count;
}
