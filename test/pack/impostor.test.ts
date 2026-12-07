// Baked impostors (tools/pack/impostor.ts): a cube with a colour per face, seen from the grid's directions, lands in
// the tiles that look at each face, with its depth and its model-frame normal; a hemisphere grid looks only from
// above; uncovered texels take their neighbours' colour but no coverage; the mip chain stops at tiles of 4 texels and
// keeps each tile's alpha-tested coverage; a masked texture cuts holes.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import {
  bakeImpostor, decodeHemiOctahedral, decodeOctahedral, encodeHemiOctahedral, encodeOctahedral, impostorMipChain, impostorMipLevels, tileDirection,
  type ImpostorMaterial, type ImpostorPart,
} from '../../tools/pack/impostor.ts';
import { mipChain } from '../../tools/pack/mips.ts';

const FACES: { normal: [number, number, number]; color: [number, number, number] }[] = [
  { normal: [1, 0, 0], color: [1, 0, 0] }, { normal: [-1, 0, 0], color: [0, 1, 0] }, { normal: [0, 1, 0], color: [0, 0, 1] },
  { normal: [0, -1, 0], color: [1, 1, 0] }, { normal: [0, 0, 1], color: [0, 1, 1] }, { normal: [0, 0, -1], color: [1, 0, 1] },
];

const material = (color: readonly number[], over: Partial<ImpostorMaterial> = {}): ImpostorMaterial =>
  ({ baseColorFactor: [...color, 1], baseColorTexture: null, alphaMode: 'opaque', alphaCutoff: 0.5, doubleSided: false, ...over });

/** One face of the cube [−1, 1]³ facing `n`, two counter-clockwise triangles. */
function face(n: readonly number[], color: readonly number[], over: Partial<ImpostorPart> = {}): ImpostorPart {
  const axis = n.findIndex((c) => c !== 0), s = n[axis];
  const a = (axis + 1) % 3, b = (axis + 2) % 3;
  const corner = (u: number, v: number): number[] => { const p = [0, 0, 0]; p[axis] = s; p[a] = u; p[b] = v; return p; };
  const quad = s > 0 ? [corner(-1, -1), corner(1, -1), corner(1, 1), corner(-1, 1)] : [corner(-1, -1), corner(-1, 1), corner(1, 1), corner(1, -1)];
  return {
    positions: quad.flat(), normals: [...n, ...n, ...n, ...n], uvs: [0, 0, 1, 0, 1, 1, 0, 1], colors: null, indices: [0, 1, 2, 0, 2, 3],
    material: material(color), ...over,
  };
}

const cube = (): ImpostorPart[] => FACES.map((f) => face(f.normal, f.color));
const srgb = (c: number): number => Math.round((c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055) * 255);

/** The tile of the grid whose direction is nearest `d`. */
function tileNearest(grid: number, d: readonly number[], kind: 'sphere' | 'hemisphere' = 'sphere'): [number, number] {
  let best = -2, at: [number, number] = [0, 0];
  for (let j = 0; j < grid; j++) for (let i = 0; i < grid; i++) {
    const t = tileDirection(i, j, grid, kind), dot = t[0] * d[0] + t[1] * d[1] + t[2] * d[2];
    if (dot > best) { best = dot; at = [i, j]; }
  }
  return at;
}

test('octahedral and hemi-octahedral encodings round-trip', () => {
  for (const n of [[1, 0, 0], [0, 1, 0], [0, -1, 0], [0.48, 0.6, -0.64], [-0.36, -0.8, 0.48]]) {
    const d = decodeOctahedral(...encodeOctahedral(n[0], n[1], n[2]));
    for (let k = 0; k < 3; k++) assert.ok(Math.abs(d[k] - n[k]) < 1e-9);
    if (n[1] >= 0) {
      const h = decodeHemiOctahedral(...encodeHemiOctahedral(n[0], n[1], n[2]));
      for (let k = 0; k < 3; k++) assert.ok(Math.abs(h[k] - n[k]) < 1e-9, `${n} → ${h}`);
    }
  }
  for (let j = 0; j < 8; j++) for (let i = 0; i < 8; i++) assert.ok(tileDirection(i, j, 8, 'hemisphere')[1] >= 0, 'a hemisphere grid looks from above only');
});

test('each tile shows the cube from its direction: the face it looks at, its depth and its model-frame normal', () => {
  const grid = 8, tile = 32, b = bakeImpostor(cube(), { grid, tile });
  assert.equal(b.size, 256);
  assert.deepEqual(b.center, [0, 0, 0]);
  assert.ok(Math.abs(b.radius - Math.sqrt(3)) < 1e-12);
  for (const f of FACES) {
    const [i, j] = tileNearest(grid, f.normal);
    const d = tileDirection(i, j, grid);
    // Straight on (the tile's direction within ~25° of the face normal), the tile's centre shows that face.
    if (d[0] * f.normal[0] + d[1] * f.normal[1] + d[2] * f.normal[2] < 0.9) continue;
    const o: number = ((j * tile + tile / 2) * b.size + i * tile + tile / 2) * 4;
    assert.deepEqual([...b.color.subarray(o, o + 4)], [...f.color.map(srgb), 255], `face ${f.normal} in tile (${i}, ${j})`);
    const [ex, ey] = encodeOctahedral(f.normal[0], f.normal[1], f.normal[2]);
    assert.ok(Math.abs(b.normal[o] - ex * 255) <= 1 && Math.abs(b.normal[o + 1] - ey * 255) <= 1, 'the normal, octahedral, in the model frame');
    // Depth toward the viewer: the ray through the tile's centre (the sphere's centre, along d) meets the face's plane
    // at 1 / (d · n), over the sphere's diameter.
    const want = 1 / (d[0] * f.normal[0] + d[1] * f.normal[1] + d[2] * f.normal[2]) / (2 * Math.sqrt(3)) + 0.5;
    assert.ok(Math.abs(b.normal[o + 2] / 255 - want) < 1.5 / 255, `depth ${b.normal[o + 2] / 255} vs ${want}`);
  }
  // A tile's corners are outside the cube's silhouette from every direction: no coverage there.
  for (let j = 0; j < grid; j++) for (let i = 0; i < grid; i++) assert.equal(b.color[((j * tile) * b.size + i * tile) * 4 + 3], 0);
});

test('uncovered texels take the colour of the covered ones nearest them, without coverage', () => {
  // Every face has a colour channel at full value: an uncovered texel left black would show as (0, 0, 0).
  const b = bakeImpostor(cube(), { grid: 4, tile: 32 });
  let uncovered = 0;
  for (let t = 0; t < b.size * b.size; t++) {
    if (b.color[t * 4 + 3] > 0) continue;
    uncovered++;
    assert.ok(b.color[t * 4] + b.color[t * 4 + 1] + b.color[t * 4 + 2] > 0, `texel ${t} was left black`);
    assert.ok(b.normal[t * 4] + b.normal[t * 4 + 1] > 0 && b.normal[t * 4 + 3] === 0, `texel ${t}: a normal, no coverage`);
  }
  assert.ok(uncovered > b.size * b.size / 10, `${uncovered} uncovered texels`);
});

test('a hemisphere grid spends every tile above the horizon', () => {
  const sphere = bakeImpostor(cube(), { grid: 4, tile: 16 }), hemi = bakeImpostor(cube(), { grid: 4, tile: 16, kind: 'hemisphere' });
  assert.equal(hemi.kind, 'hemisphere');
  const bottom = srgb(1);
  // The yellow bottom face (−y) is never seen from a hemisphere tile's centre; a sphere grid sees it.
  const sees = (b: typeof sphere): boolean => {
    for (let t = 0; t < b.size * b.size; t++) if (b.color[t * 4 + 3] === 255 && b.color[t * 4] === bottom && b.color[t * 4 + 1] === bottom && b.color[t * 4 + 2] === 0) return true;
    return false;
  };
  assert.equal(sees(sphere), true);
  assert.equal(sees(hemi), false);
});

test('a masked material\'s texture cuts holes; double-sided faces show from behind', () => {
  const tex = { width: 2, height: 2, rgba: new Uint8Array([255, 255, 255, 255, 255, 255, 255, 0, 255, 255, 255, 0, 255, 255, 255, 255]) };
  const masked = face([0, 0, 1], [1, 1, 1], { material: material([1, 1, 1], { alphaMode: 'mask', baseColorTexture: tex, doubleSided: true }) });
  const b = bakeImpostor([masked], { grid: 4, tile: 32 });
  const [i, j] = tileNearest(4, [0, 0, 1]);
  const cov = (x: number, y: number): number => b.color[((j * 32 + y) * b.size + i * 32 + x) * 4 + 3];
  const hasHole = [...Array(32).keys()].some((y) => [...Array(32).keys()].some((x) => cov(x, y) === 0 && x > 10 && x < 22 && y > 10 && y < 22));
  assert.ok(hasHole, 'the texture\'s transparent quarters are cut');
  const [bi, bj] = tileNearest(4, [0, 0, -1]);
  assert.ok(b.color[((bj * 32 + 16) * b.size + bi * 32 + 16) * 4 + 3] > 0 || b.color[((bj * 32 + 8) * b.size + bi * 32 + 8) * 4 + 3] > 0, 'seen from behind');
  assert.throws(() => bakeImpostor(cube(), { grid: 0, tile: 32 }), /grid 0 is not a whole number from 1 to 64/);
  assert.throws(() => bakeImpostor(cube(), { grid: 8, tile: 2 }), /tile 2 is not a power of two from 4 to 512/);
  assert.throws(() => bakeImpostor([face([0, 0, 1], [1, 1, 1], { positions: Array(12).fill(0) })], { grid: 2, tile: 8 }), /no extent/);
});

test('the mip chain stops at tiles of 4 texels and keeps each tile\'s coverage at the cutoff', () => {
  const grid = 4, tile = 64, b = bakeImpostor(cube(), { grid, tile });
  const levels = impostorMipChain(b.color, b.size, grid, 0.5, true);
  assert.equal(levels.length, impostorMipLevels(tile));
  assert.equal(levels.at(-1)!.width / grid, 4);
  const coverage = (img: Uint8Array, w: number, t: number, i: number, j: number): number => {
    let n = 0;
    for (let y = 0; y < t; y++) for (let x = 0; x < t; x++) if (img[((j * t + y) * w + i * t + x) * 4 + 3] >= 128) n++;
    return n / (t * t);
  };
  // Against the plain chain (box filtering, alpha untouched), which loses the silhouette's weight with distance.
  const plain = mipChain(b.color, b.size, b.size, true);
  let better = 0, worse = 0;
  for (let k = 1; k < levels.length; k++) {
    const t = tile >> k;
    for (let j = 0; j < grid; j++) for (let i = 0; i < grid; i++) {
      const want = coverage(b.color, b.size, tile, i, j), got = coverage(levels[k].rgba, levels[k].width, t, i, j);
      const before = coverage(plain[k].rgba, plain[k].width, t, i, j);
      // Within two texels' worth of coverage at that level (a 4 × 4 tile moves in steps of 1/16).
      assert.ok(Math.abs(got - want) <= Math.max(0.06, 2 / (t * t)), `level ${k} tile (${i}, ${j}): ${got} vs ${want}`);
      if (Math.abs(got - want) < Math.abs(before - want) - 1e-9) better++;
      else if (Math.abs(got - want) > Math.abs(before - want) + 1 / (t * t)) worse++;
    }
  }
  assert.equal(worse, 0);
  assert.ok(better > 0, 'it keeps coverage the plain chain loses');
  assert.deepEqual(bakeImpostor(cube(), { grid, tile }).color, b.color, 'deterministic');
});
