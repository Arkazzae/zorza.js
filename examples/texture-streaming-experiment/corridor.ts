// The scene of the experiment, shared by the page, which needs to know where each panel stands, and the generator of
// its packs (test/examples/texture-streaming-generate.ts).

/** Panel `i`: a hue of its own, broad shapes that survive minification and one-texel detail that does not. */
export function panelPixels(i: number, size: number): Uint8Array {
  const rgba = new Uint8Array(size * size * 4);
  const hue = (i * 0.618034) % 1;
  const base = [0, 1, 2].map((k) => 128 + 100 * Math.cos(2 * Math.PI * (hue + k / 3)));
  const cell = size >> 3;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const ring = Math.sin(Math.hypot(x - size / 2, y - size / 2) * (40 + (i % 7) * 4) / size);
      const fine = ((x + 2 * y + i) % 3 === 0 ? 50 : 0) - ((x ^ y) & 1) * 30;
      const frame = (x % cell < 4 || y % cell < 4) ? -90 : 0;
      for (let k = 0; k < 3; k++) rgba[(y * size + x) * 4 + k] = Math.max(0, Math.min(255, base[k] + ring * 40 + fine + frame));
      rgba[(y * size + x) * 4 + 3] = 255;
    }
  }
  return rgba;
}

/** Where panel `i` stands: pairs along -z, on alternating walls, each turned towards the entrance. */
export function panelQuad(i: number): { positions: number[]; normals: number[] } {
  const side = i % 2 === 0 ? -1 : 1, z = -3 - Math.floor(i / 2) * 2.2, half = 1;
  const cx = side * 2.2, c = Math.SQRT1_2;
  // Right-hand axis of the panel as seen from the front, its normal (-side, 0, 1) / √2.
  const rx = c * half, rz = side * c * half;
  const corner = (u: number, v: number): number[] => [cx + u * rx, 1.6 + v * half, z + u * rz];
  const n = [-side * c, 0, c];
  return { positions: [...corner(-1, -1), ...corner(1, -1), ...corner(1, 1), ...corner(-1, 1)], normals: [...n, ...n, ...n, ...n] };
}

/** Half the side of a panel, in world units. */
export const PANEL_HALF = 1;

/**
 * Each panel's height on screen in pixels and the finest level worth having at that size: one level finer than a
 * texel a pixel, as the panels are seen at a slant and filtered anisotropically. A panel behind the camera counts
 * a hundredth.
 */
export function panelView(
  i: number, eye: readonly number[], forward: readonly number[], viewportHeight: number, fovY: number, textureSide: number,
): { priority: number; wanted: number } {
  const q = panelQuad(i).positions;
  const d = [0, 1, 2].map((k) => (q[k] + q[3 + k] + q[6 + k] + q[9 + k]) / 4 - eye[k]);
  const distance = Math.max(0.1, Math.hypot(d[0], d[1], d[2]));
  const ahead = (d[0] * forward[0] + d[1] * forward[1] + d[2] * forward[2]) / distance;
  const pixels = (2 * PANEL_HALF / distance) * (viewportHeight / (2 * Math.tan(fovY / 2))) * (ahead > 0.5 ? 1 : 0.01);
  return { priority: pixels, wanted: Math.max(0, Math.floor(Math.log2(textureSide / pixels)) - 1) };
}
