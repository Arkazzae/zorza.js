import type { Camera } from '../../src/scene-contract/camera.ts';
import { CONTENT, H, W } from './scene.ts';

type Point = readonly [number, number];

function project(p: readonly number[], m: Float32Array): Point {
  const x = p[0], y = p[1], z = p[2];
  const w = m[3] * x + m[7] * y + m[11] * z + m[15];
  return [
    (1 + (m[0] * x + m[4] * y + m[8] * z + m[12]) / w) * W / 2,
    (1 - (m[1] * x + m[5] * y + m[9] * z + m[13]) / w) * H / 2,
  ];
}

/** Clips the projected segment to the pixel's unit square using a parameter interval. */
function intersectsPixel(from: Point, to: Point, x: number, y: number): boolean {
  let enter = 0, leave = 1;
  for (let axis = 0; axis < 2; axis++) {
    const min = axis === 0 ? x : y, start = from[axis], delta = to[axis] - start;
    if (delta === 0) {
      if (start < min || start > min + 1) return false;
      continue;
    }
    const a = (min - start) / delta, b = (min + 1 - start) / delta;
    enter = Math.max(enter, Math.min(a, b));
    leave = Math.min(leave, Math.max(a, b));
    if (enter > leave) return false;
  }
  return true;
}

/** Adds creases between two camera-facing faces of the fixture's axis-aligned boxes. */
function addBoxCreases(mask: Uint8Array, camera: Camera): void {
  for (const placement of CONTENT.statics!) {
    const mesh = CONTENT.meshes[placement.mesh];
    if (mesh.name !== 'box' && mesh.name !== 'lamp' && mesh.name !== 'cutout') continue;
    const min = Array.from(mesh.aabbMin, (v, axis) => v + placement.position![axis]);
    const max = Array.from(mesh.aabbMax, (v, axis) => v + placement.position![axis]);
    for (let axis = 0; axis < 3; axis++) {
      const alongFaces = [0, 1, 2].filter(a => a !== axis);
      const from = min.slice(), to = max.slice();
      for (const face of alongFaces) {
        const eye = camera.position[face];
        const at = eye < min[face] ? min[face] : eye > max[face] ? max[face] : NaN;
        from[face] = to[face] = at;
      }
      if (from.some(Number.isNaN)) continue;
      const a = project(from, camera.viewProj), b = project(to, camera.viewProj);
      for (let y = Math.max(0, Math.ceil(Math.min(a[1], b[1])) - 1); y < H && y <= Math.max(a[1], b[1]); y++) {
        for (let x = Math.max(0, Math.ceil(Math.min(a[0], b[0])) - 1); x < W && x <= Math.max(a[0], b[0]); x++) {
          if (intersectsPixel(a, b, x, y)) mask[y * W + x] = 1;
        }
      }
    }
  }
}

/** MSAA boundaries from high-contrast neighbourhoods and projected box creases, including low-contrast ones. */
export function edgeMask(ref: Uint8ClampedArray, camera: Camera, edge = 24): Uint8Array {
  const m = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let lo = [255, 255, 255], hi = [0, 0, 0];
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const xx = Math.min(W - 1, Math.max(0, x + dx)), yy = Math.min(H - 1, Math.max(0, y + dy)), i = (yy * W + xx) * 4;
      for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], ref[i + k]); hi[k] = Math.max(hi[k], ref[i + k]); }
    }
    if (hi[0] - lo[0] > edge || hi[1] - lo[1] > edge || hi[2] - lo[2] > edge) m[y * W + x] = 1;
  }
  addBoxCreases(m, camera);
  return m;
}

export function compare(a: Uint8ClampedArray, b: Uint8ClampedArray, edges: Uint8Array, tolerance = 1) {
  let interior = 0, interiorMax = 0, edgePx = 0, edgeMax = 0, at = '';
  for (let p = 0; p < W * H; p++) {
    const i = p * 4;
    const d = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]));
    if (edges[p]) { if (d > tolerance) edgePx++; edgeMax = Math.max(edgeMax, d); continue; }
    if (d > tolerance) { interior++; if (at.length < 160) at += `${p % W},${(p / W) | 0}:${a[i]},${a[i + 1]},${a[i + 2]}/${b[i]},${b[i + 1]},${b[i + 2]} `; }
    interiorMax = Math.max(interiorMax, d);
  }
  return { interior, interiorMax, edgePx, edgeMax, at };
}
