// A seeded synthetic splat scene with known ground truth: flat splats lying on a sphere, a torus and a ground
// disc, and the writer of the 3D Gaussian Splatting PLY layout (ply.ts) that turns splats into a file.

import { createRng } from '../../src/core/math/scalar.ts';
import { SH0 } from './ply.ts';

/** Splats in the file's own parameters: colour in [0, 1], opacity in (0, 1), axis scales, quaternion w first. */
export interface SplatSource {
  readonly count: number;
  readonly positions: Float32Array;
  readonly colors: Float32Array;
  readonly opacities: Float32Array;
  readonly scales: Float32Array;
  readonly rotations: Float32Array;
}

export function createSource(count: number): SplatSource {
  const rotations = new Float32Array(count * 4);
  for (let i = 0; i < count; i++) rotations[i * 4] = 1;
  return {
    count, positions: new Float32Array(count * 3), colors: new Float32Array(count * 3),
    opacities: new Float32Array(count), scales: new Float32Array(count * 3), rotations,
  };
}

/** A sphere (radius 1), a torus around it (radii 1.7 and 0.25) and a disc below (radius 2.5), by area. */
export function syntheticScene(count: number, seed = 1): SplatSource {
  const out = createSource(count), random = createRng(seed);
  const areas = [4 * Math.PI, 4 * Math.PI * Math.PI * 1.7 * 0.25, Math.PI * 2.5 * 2.5];
  const total = areas[0] + areas[1] + areas[2];
  // Splat radius from the mean area per splat, so the surfaces stay covered at any count.
  const radius = Math.sqrt(total / count) * 0.7;
  for (let i = 0; i < count; i++) {
    let pick = random() * total;
    let x: number, y: number, z: number, nx: number, ny: number, nz: number, r: number, g: number, b: number;
    const u = random() * 2 * Math.PI, v = random();
    if (pick < areas[0]) {
      nz = 2 * v - 1;
      const s = Math.sqrt(1 - nz * nz);
      nx = s * Math.cos(u); ny = s * Math.sin(u);
      x = nx; y = ny; z = nz;
      r = 0.5 + 0.45 * nx; g = 0.5 + 0.45 * ny; b = 0.5 + 0.45 * nz;
    } else if ((pick -= areas[0]) < areas[1]) {
      const t = v * 2 * Math.PI;
      nx = Math.cos(t) * Math.cos(u); ny = Math.sin(t); nz = Math.cos(t) * Math.sin(u);
      x = 1.7 * Math.cos(u) + 0.25 * nx; y = 0.25 * ny; z = 1.7 * Math.sin(u) + 0.25 * nz;
      r = 0.95; g = 0.55 + 0.35 * Math.sin(8 * u); b = 0.15;
    } else {
      const d = 2.5 * Math.sqrt(v);
      x = d * Math.cos(u); y = -1.2; z = d * Math.sin(u);
      nx = 0; ny = 1; nz = 0;
      const tile = (Math.floor(x * 2) + Math.floor(z * 2)) & 1;
      r = tile ? 0.75 : 0.2; g = r; b = tile ? 0.8 : 0.25;
    }
    out.positions.set([x, y, z], i * 3);
    out.colors.set([r, g, b], i * 3);
    out.opacities[i] = 0.55 + 0.4 * random();
    out.scales.set([radius * (0.7 + 0.6 * random()), radius * (0.7 + 0.6 * random()), radius * 0.1], i * 3);
    // The shortest rotation taking +z to the normal: (1 + n.z, -n.y, n.x, 0), normalised.
    const w = 1 + nz;
    if (w < 1e-6) out.rotations.set([0, 1, 0, 0], i * 4);
    else {
      const l = Math.hypot(w, ny, nx);
      out.rotations.set([w / l, -ny / l, nx / l, 0], i * 4);
    }
  }
  return out;
}

/** Writes the splats as the 3D Gaussian Splatting work lays them out, with `rest` zero f_rest properties. */
export function writeSplatPly(source: SplatSource, rest = 0): Uint8Array<ArrayBuffer> {
  const names = [
    'x', 'y', 'z', 'nx', 'ny', 'nz', 'f_dc_0', 'f_dc_1', 'f_dc_2',
    ...Array.from({ length: rest }, (_, i) => `f_rest_${i}`),
    'opacity', 'scale_0', 'scale_1', 'scale_2', 'rot_0', 'rot_1', 'rot_2', 'rot_3',
  ];
  const header = new TextEncoder().encode(
    `ply\nformat binary_little_endian 1.0\nelement vertex ${source.count}\n${names.map((n) => `property float ${n}\n`).join('')}end_header\n`,
  );
  const stride = names.length * 4, bytes = new Uint8Array(header.length + source.count * stride);
  bytes.set(header);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < source.count; i++) {
    let at = header.length + i * stride;
    const put = (value: number): void => { view.setFloat32(at, value, true); at += 4; };
    for (let c = 0; c < 3; c++) put(source.positions[i * 3 + c]);
    at += 12;
    for (let c = 0; c < 3; c++) put((source.colors[i * 3 + c] - 0.5) / SH0);
    at += rest * 4;
    put(Math.log(source.opacities[i] / (1 - source.opacities[i])));
    for (let c = 0; c < 3; c++) put(Math.log(source.scales[i * 3 + c]));
    for (let c = 0; c < 4; c++) put(source.rotations[i * 4 + c]);
  }
  return bytes;
}
