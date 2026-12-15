// Baked impostors (plan 0.6.0, screen-space level of detail): a model drawn from many directions into two atlases, so
// the distant level can be one quad that shows the tile nearest the direction it is seen from.
//
// The directions are an N × N octahedral grid: tile (i, j) is the model seen from the direction decoded at
// ((i + 0.5) / N, (j + 0.5) / N), i to the right and j down in the atlas. A 'sphere' grid covers every direction
// (octahedral, decodeOctahedral); a 'hemisphere' grid only those above the model's horizon (+y up, hemi-octahedral,
// decodeHemiOctahedral), twice the tiles there, for props that are never seen from below (trees, buildings). Each tile is an orthographic view fitted to the model's bounding
// sphere (centre c, radius r), so every tile has the same scale and the sphere's centre at the tile's centre: the
// camera sits on the direction d, looks along −d, its right is the world's up crossed with d (z when d is vertical),
// its up d crossed with right. Depth runs along d.
//
//   colour atlas  base colour × the factor × the vertex colour (linear), stored sRGB, with straight coverage in alpha;
//   normal atlas  the normal in the model's frame (instances rotate it) octahedral in rg, the depth toward the viewer
//                 in b (0 at the sphere's back, 1 at its front), coverage in alpha.
// Coverage is antialiased by supersampling (SUPERSAMPLE² samples a texel). Alpha-masked materials drop what their base
// colour's alpha cuts; blended ones count as opaque here. Lighting is left to the shader that draws the impostor.
//
// Uncovered texels take the colour and normal of the covered ones nearest them (dilation, per tile), so filtering and
// mips never pull a black or zero-normal fringe in at the silhouette. The mip chain (impostorMipChain) stops while a
// tile is still 4 texels across, so no level mixes tiles, and keeps each tile's alpha-tested coverage at every level.

import type { MipLevel } from './mips.ts';
import { coverageMipChain, coverageMipLevels, dilate } from '../asset/coverage-mips.ts';
import { impostorTileBasis, impostorTileDirection, type ImpostorGridKind } from '../core/math/impostor-grid.ts';
import { GlbError } from './glb.ts';

export type { ImpostorGridKind };

/** Samples per texel along each axis. */
export const SUPERSAMPLE = 3;

/** A base colour texture as RGBA bytes (sRGB colour, linear alpha). */
export interface ImpostorTexture {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array;
}

export interface ImpostorMaterial {
  /** Linear RGBA. */
  readonly baseColorFactor: readonly number[];
  readonly baseColorTexture: ImpostorTexture | null;
  readonly alphaMode: 'opaque' | 'mask' | 'blend';
  readonly alphaCutoff: number;
  readonly doubleSided: boolean;
}

/** Triangles of the model in its own space, with what shading them reads. */
export interface ImpostorPart {
  /** xyz per vertex. */
  readonly positions: ArrayLike<number>;
  /** xyz per vertex, unit. */
  readonly normals: ArrayLike<number>;
  /** uv per vertex (the base colour's), or null. */
  readonly uvs: ArrayLike<number> | null;
  /** Linear RGBA per vertex, or null. */
  readonly colors: ArrayLike<number> | null;
  /** Three per triangle, counter-clockwise front faces. */
  readonly indices: ArrayLike<number>;
  readonly material: ImpostorMaterial;
}

export interface ImpostorOptions {
  /** Tiles along each side of the atlas (directions: grid²). */
  readonly grid: number;
  /** Every direction, or those above the horizon (+y up) only (default 'sphere'). */
  readonly kind?: ImpostorGridKind;
  /** Texels along each side of a tile. */
  readonly tile: number;
}

export interface BakedImpostor {
  readonly kind: ImpostorGridKind;
  readonly grid: number;
  readonly tile: number;
  /** grid · tile texels along each side. */
  readonly size: number;
  readonly center: [number, number, number];
  readonly radius: number;
  /** RGBA bytes, size² texels. */
  readonly color: Uint8Array;
  readonly normal: Uint8Array;
}

/** A unit vector as octahedral xy in 0…1. */
export function encodeOctahedral(x: number, y: number, z: number): [number, number] {
  const s = Math.abs(x) + Math.abs(y) + Math.abs(z);
  let u = x / s, v = y / s;
  if (z < 0) {
    const ou = u, ov = v;
    u = (1 - Math.abs(ov)) * (ou >= 0 ? 1 : -1);
    v = (1 - Math.abs(ou)) * (ov >= 0 ? 1 : -1);
  }
  return [u * 0.5 + 0.5, v * 0.5 + 0.5];
}

export function decodeOctahedral(ex: number, ey: number): [number, number, number] {
  const u = ex * 2 - 1, v = ey * 2 - 1;
  let x = u, y = v;
  const z = 1 - Math.abs(u) - Math.abs(v);
  const t = Math.max(-z, 0);
  x += x >= 0 ? -t : t;
  y += y >= 0 ? -t : t;
  const l = Math.hypot(x, y, z);
  return [x / l, y / l, z / l];
}

/** A unit vector with y ≥ 0 as hemi-octahedral xy in 0…1 (+y up: the centre is straight above). */
export function encodeHemiOctahedral(x: number, y: number, z: number): [number, number] {
  const s = Math.abs(x) + Math.abs(y) + Math.abs(z);
  const px = x / s, pz = z / s;
  return [(px + pz) * 0.5 + 0.5, (px - pz) * 0.5 + 0.5];
}

export function decodeHemiOctahedral(ex: number, ey: number): [number, number, number] {
  const u = ex * 2 - 1, v = ey * 2 - 1;
  const x = (u + v) * 0.5, z = (u - v) * 0.5, y = 1 - Math.abs(x) - Math.abs(z);
  const l = Math.hypot(x, y, z);
  return [x / l, y / l, z / l];
}

/** The direction tile (i, j) of an N × N grid of `kind` is seen from (src/core/math/impostor-grid.ts, as the draw). */
export function tileDirection(i: number, j: number, grid: number, kind: ImpostorGridKind = 'sphere'): [number, number, number] {
  const d = new Float64Array(3);
  impostorTileDirection(d, i, j, grid, kind);
  return [d[0], d[1], d[2]];
}

/** The camera basis of a tile seen from d: right, up (both unit, perpendicular to d), as the draw takes it. */
export function tileBasis(d: readonly number[]): { right: [number, number, number]; up: [number, number, number] } {
  const r = new Float64Array(3), u = new Float64Array(3);
  impostorTileBasis(r, u, d[0], d[1], d[2]);
  return { right: [r[0], r[1], r[2]], up: [u[0], u[1], u[2]] };
}

const srgbToLinear = (c: number): number => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const linearToSrgb = (c: number): number => (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055);
const byte = (v: number): number => Math.min(255, Math.max(0, Math.round(v * 255)));

/** The bounding sphere of the parts' vertices: the box's centre and the farthest vertex from it. */
export function boundingSphere(parts: readonly ImpostorPart[]): { center: [number, number, number]; radius: number } {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const p of parts) for (let i = 0; i < p.positions.length; i += 3) for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], p.positions[i + k]); hi[k] = Math.max(hi[k], p.positions[i + k]); }
  const c: [number, number, number] = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2];
  let r2 = 0;
  for (const p of parts) for (let i = 0; i < p.positions.length; i += 3) r2 = Math.max(r2, (p.positions[i] - c[0]) ** 2 + (p.positions[i + 1] - c[1]) ** 2 + (p.positions[i + 2] - c[2]) ** 2);
  return { center: c, radius: Math.sqrt(r2) };
}

/** Bakes the parts into the two atlases. Throws for a grid or tile outside 1…64 and 4…512, or a model without extent. */
export function bakeImpostor(parts: readonly ImpostorPart[], options: ImpostorOptions): BakedImpostor {
  const { grid, tile } = options, kind = options.kind ?? 'sphere';
  if (kind !== 'sphere' && kind !== 'hemisphere') throw new GlbError(`impostor: grid kind ${String(kind)} is not 'sphere' or 'hemisphere'`);
  if (!(Number.isInteger(grid) && grid >= 1 && grid <= 64)) throw new GlbError(`impostor: grid ${grid} is not a whole number from 1 to 64`);
  if (!(Number.isInteger(tile) && tile >= 4 && tile <= 512 && (tile & (tile - 1)) === 0)) throw new GlbError(`impostor: tile ${tile} is not a power of two from 4 to 512`);
  const { center, radius } = boundingSphere(parts);
  if (!(radius > 0)) throw new GlbError('impostor: the model has no extent');
  const size = grid * tile, ss = tile * SUPERSAMPLE;
  const color = new Uint8Array(size * size * 4), normal = new Uint8Array(size * size * 4);
  // Per tile, at the supersampled resolution: depth (−Infinity: empty), linear colour, normal, depth.
  const depth = new Float64Array(ss * ss), col = new Float64Array(ss * ss * 3), nrm = new Float64Array(ss * ss * 3);
  for (let j = 0; j < grid; j++) {
    for (let i = 0; i < grid; i++) {
      depth.fill(-Infinity);
      const d = tileDirection(i, j, grid, kind), { right, up } = tileBasis(d);
      for (const part of parts) rasterize(part, center, radius, d, right, up, ss, depth, col, nrm);
      resolveTile(i, j, tile, size, depth, col, nrm, radius, color, normal);
      // The normal atlas's alpha is the colour's coverage: both dilate over the same texels.
      dilate(color, size, tile, i, j);
      dilate(normal, size, tile, i, j);
    }
  }
  return { kind, grid, tile, size, center, radius, color, normal };
}

/** Draws a part's triangles into one tile's supersampled buffers (nearest to the viewer wins: the largest depth). */
function rasterize(
  p: ImpostorPart, c: readonly number[], r: number, d: readonly number[], right: readonly number[], up: readonly number[],
  ss: number, depth: Float64Array, col: Float64Array, nrm: Float64Array,
): void {
  const pos = p.positions, idx = p.indices, m = p.material, f = m.baseColorFactor;
  const n = pos.length / 3;
  const sx = new Float64Array(n), sy = new Float64Array(n), sz = new Float64Array(n);
  for (let v = 0; v < n; v++) {
    const x = pos[v * 3] - c[0], y = pos[v * 3 + 1] - c[1], z = pos[v * 3 + 2] - c[2];
    sx[v] = ((x * right[0] + y * right[1] + z * right[2]) / r * 0.5 + 0.5) * ss;
    sy[v] = (0.5 - (x * up[0] + y * up[1] + z * up[2]) / r * 0.5) * ss;
    sz[v] = x * d[0] + y * d[1] + z * d[2];
  }
  const tex = m.baseColorTexture;
  for (let t = 0; t < idx.length; t += 3) {
    const a = idx[t], b = idx[t + 1], e = idx[t + 2];
    // Signed area in screen space (y down): positive for a front face seen from d.
    const area = (sx[b] - sx[a]) * (sy[e] - sy[a]) - (sx[e] - sx[a]) * (sy[b] - sy[a]);
    if (area === 0 || (!m.doubleSided && area > 0)) continue;
    const x0 = Math.max(0, Math.floor(Math.min(sx[a], sx[b], sx[e]))), x1 = Math.min(ss - 1, Math.ceil(Math.max(sx[a], sx[b], sx[e])));
    const y0 = Math.max(0, Math.floor(Math.min(sy[a], sy[b], sy[e]))), y1 = Math.min(ss - 1, Math.ceil(Math.max(sy[a], sy[b], sy[e])));
    for (let py = y0; py <= y1; py++) {
      for (let px = x0; px <= x1; px++) {
        const qx = px + 0.5, qy = py + 0.5;
        const w0 = ((sx[b] - qx) * (sy[e] - qy) - (sx[e] - qx) * (sy[b] - qy)) / area;
        const w1 = ((sx[e] - qx) * (sy[a] - qy) - (sx[a] - qx) * (sy[e] - qy)) / area;
        const w2 = 1 - w0 - w1;
        if (w0 < 0 || w1 < 0 || w2 < 0) continue;
        const z = w0 * sz[a] + w1 * sz[b] + w2 * sz[e], o = py * ss + px;
        if (z <= depth[o]) continue;
        let cr = f[0], cg = f[1], cb = f[2], ca = f[3];
        if (tex !== null && p.uvs !== null) {
          const u = w0 * p.uvs[a * 2] + w1 * p.uvs[b * 2] + w2 * p.uvs[e * 2], v = w0 * p.uvs[a * 2 + 1] + w1 * p.uvs[b * 2 + 1] + w2 * p.uvs[e * 2 + 1];
          const tx = ((Math.floor(u * tex.width) % tex.width) + tex.width) % tex.width, ty = ((Math.floor(v * tex.height) % tex.height) + tex.height) % tex.height;
          const to = (ty * tex.width + tx) * 4;
          cr *= srgbToLinear(tex.rgba[to] / 255); cg *= srgbToLinear(tex.rgba[to + 1] / 255); cb *= srgbToLinear(tex.rgba[to + 2] / 255); ca *= tex.rgba[to + 3] / 255;
        }
        if (p.colors !== null) {
          const vc = p.colors;
          cr *= w0 * vc[a * 4] + w1 * vc[b * 4] + w2 * vc[e * 4];
          cg *= w0 * vc[a * 4 + 1] + w1 * vc[b * 4 + 1] + w2 * vc[e * 4 + 1];
          cb *= w0 * vc[a * 4 + 2] + w1 * vc[b * 4 + 2] + w2 * vc[e * 4 + 2];
          ca *= w0 * vc[a * 4 + 3] + w1 * vc[b * 4 + 3] + w2 * vc[e * 4 + 3];
        }
        if (m.alphaMode === 'mask' && ca < m.alphaCutoff) continue;
        depth[o] = z;
        col[o * 3] = cr; col[o * 3 + 1] = cg; col[o * 3 + 2] = cb;
        let nx = w0 * p.normals[a * 3] + w1 * p.normals[b * 3] + w2 * p.normals[e * 3];
        let ny = w0 * p.normals[a * 3 + 1] + w1 * p.normals[b * 3 + 1] + w2 * p.normals[e * 3 + 1];
        let nz = w0 * p.normals[a * 3 + 2] + w1 * p.normals[b * 3 + 2] + w2 * p.normals[e * 3 + 2];
        // A back face of a double-sided material shows its other side.
        if (area > 0) { nx = -nx; ny = -ny; nz = -nz; }
        const l = Math.hypot(nx, ny, nz) || 1;
        nrm[o * 3] = nx / l; nrm[o * 3 + 1] = ny / l; nrm[o * 3 + 2] = nz / l;
      }
    }
  }
}

/** Averages a tile's samples into its texels of the atlases: colour and normal over the covered samples, coverage. */
function resolveTile(
  i: number, j: number, tile: number, size: number, depth: Float64Array, col: Float64Array, nrm: Float64Array, r: number,
  color: Uint8Array, normal: Uint8Array,
): void {
  const ss = tile * SUPERSAMPLE;
  for (let ty = 0; ty < tile; ty++) {
    for (let tx = 0; tx < tile; tx++) {
      let covered = 0, cr = 0, cg = 0, cb = 0, nx = 0, ny = 0, nz = 0, z = 0;
      for (let sy = 0; sy < SUPERSAMPLE; sy++) {
        for (let sx = 0; sx < SUPERSAMPLE; sx++) {
          const o = (ty * SUPERSAMPLE + sy) * ss + tx * SUPERSAMPLE + sx;
          if (depth[o] === -Infinity) continue;
          covered++;
          cr += col[o * 3]; cg += col[o * 3 + 1]; cb += col[o * 3 + 2];
          nx += nrm[o * 3]; ny += nrm[o * 3 + 1]; nz += nrm[o * 3 + 2];
          z += depth[o];
        }
      }
      const a = (((j * tile + ty) * size) + i * tile + tx) * 4;
      if (covered === 0) continue;
      const k = 1 / covered, l = Math.hypot(nx, ny, nz) || 1;
      color[a] = byte(linearToSrgb(Math.min(cr * k, 1)));
      color[a + 1] = byte(linearToSrgb(Math.min(cg * k, 1)));
      color[a + 2] = byte(linearToSrgb(Math.min(cb * k, 1)));
      color[a + 3] = byte(covered / (SUPERSAMPLE * SUPERSAMPLE));
      const [ex, ey] = encodeOctahedral(nx / l, ny / l, nz / l);
      normal[a] = byte(ex);
      normal[a + 1] = byte(ey);
      normal[a + 2] = byte((z * k) / (2 * r) + 0.5);
      normal[a + 3] = color[a + 3];
    }
  }
}

/** Mip levels an impostor atlas keeps: down to tiles of 4 texels, so no level mixes tiles (coverage-mips.ts). */
export function impostorMipLevels(tile: number): number {
  return coverageMipLevels(tile);
}

/**
 * The mip chain of an impostor atlas: src/asset/coverage-mips.ts coverageMipChain, which the renderer also makes for the
 * image fallback, so a device sees the same levels whichever it loads.
 */
export function impostorMipChain(rgba: Uint8Array, size: number, grid: number, cutoff: number, srgb: boolean): MipLevel[] {
  return coverageMipChain(rgba, size, size / grid, cutoff, srgb);
}
