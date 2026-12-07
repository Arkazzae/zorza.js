// A baked impostor's view grid (src/core/math/impostor-grid.ts), shared by the bake and the draw: the encodings
// round-trip; a view straight along a tile's direction takes that tile whole; weights are a partition of unity that
// moves smoothly with the view; a ray's place in a tile is where the bake drew that point; and sampling a baked cube's
// atlas there gives the face the ray hits.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import {
  decodeImpostorDirection, encodeImpostorDirection, impostorBlend, impostorHitPosition, impostorParallaxUv, impostorTileBasis, impostorTileDirection,
  impostorTileUv, selectImpostorTiles, type ImpostorGridKind,
} from '../../src/core/math/impostor-grid.ts';
import { bakeImpostor, tileBasis, type ImpostorPart } from '../../tools/pack/impostor.ts';

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return (s >>> 8) / 16777216; };
}
function randomDirection(r: () => number, upper = false): [number, number, number] {
  for (;;) {
    const x = r() * 2 - 1, y = upper ? r() : r() * 2 - 1, z = r() * 2 - 1, l = Math.hypot(x, y, z);
    if (l > 0.1 && l <= 1) return [x / l, y / l, z / l];
  }
}

test('directions round-trip through either grid; below the horizon a hemisphere grid takes the horizon', () => {
  const r = rng(7), e = new Float64Array(2), d = new Float64Array(3);
  for (const kind of ['sphere', 'hemisphere'] as ImpostorGridKind[]) {
    for (let k = 0; k < 500; k++) {
      const v = randomDirection(r, kind === 'hemisphere');
      encodeImpostorDirection(e, v[0], v[1], v[2], kind);
      assert.ok(e[0] >= 0 && e[0] <= 1 && e[1] >= 0 && e[1] <= 1);
      decodeImpostorDirection(d, e[0], e[1], kind);
      for (let c = 0; c < 3; c++) assert.ok(Math.abs(d[c] - v[c]) < 1e-9, `${kind}: ${v} → ${[...d]}`);
    }
  }
  encodeImpostorDirection(e, 0.6, -0.64, 0.48, 'hemisphere');
  decodeImpostorDirection(d, e[0], e[1], 'hemisphere');
  assert.ok(Math.abs(d[1]) < 1e-9 && d[0] > 0 && d[2] > 0, `${[...d]}`);
});

test('a view straight along a tile\'s direction takes that tile whole; weights always sum to one and move smoothly', () => {
  const tiles = new Int32Array(6), w = new Float64Array(3), d = new Float64Array(3), r = rng(11);
  for (const kind of ['sphere', 'hemisphere'] as ImpostorGridKind[]) {
    for (let j = 0; j < 8; j++) for (let i = 0; i < 8; i++) {
      impostorTileDirection(d, i, j, 8, kind);
      selectImpostorTiles(tiles, w, d[0], d[1], d[2], 8, kind);
      // Its weight, over whichever slots name it (a centre can fall a rounding error across a grid line).
      let own = 0;
      for (let s = 0; s < 3; s++) if (tiles[s * 2] === i && tiles[s * 2 + 1] === j) own += w[s];
      assert.ok(Math.abs(own - 1) < 1e-6, `${kind} tile (${i}, ${j}): ${own}`);
    }
    const before = new Map<string, number>();
    for (let k = 0; k < 500; k++) {
      const v = randomDirection(r, kind === 'hemisphere');
      selectImpostorTiles(tiles, w, v[0], v[1], v[2], 8, kind);
      assert.ok(w[0] >= -1e-12 && w[1] >= -1e-12 && w[2] >= -1e-12 && Math.abs(w[0] + w[1] + w[2] - 1) < 1e-9);
      for (let t = 0; t < 6; t++) assert.ok(tiles[t] >= 0 && tiles[t] < 8);
      // A tiny turn moves each tile's total weight a little (a tile's weight is a continuous function of the view).
      const weightOf = (x: number, y: number, z: number): Map<string, number> => {
        selectImpostorTiles(tiles, w, x, y, z, 8, kind);
        const m = new Map<string, number>();
        for (let s = 0; s < 3; s++) { const key = `${tiles[s * 2]},${tiles[s * 2 + 1]}`; m.set(key, (m.get(key) ?? 0) + w[s]); }
        return m;
      };
      const a = weightOf(v[0], v[1], v[2]);
      const n = Math.hypot(v[0] + 1e-5, v[1], v[2]);
      const b = weightOf((v[0] + 1e-5) / n, v[1] / n, v[2] / n);
      for (const key of new Set([...a.keys(), ...b.keys()])) assert.ok(Math.abs((a.get(key) ?? 0) - (b.get(key) ?? 0)) < 1e-3, `${kind} ${v}: ${key}`);
      before.clear();
    }
  }
});

test('a ray lands in a tile where the bake drew the point it passes through', () => {
  const r = rng(3), uv = new Float64Array(2), d = new Float64Array(3), right = new Float64Array(3), up = new Float64Array(3);
  for (let k = 0; k < 200; k++) {
    const kind: ImpostorGridKind = k % 2 ? 'sphere' : 'hemisphere';
    const i = Math.floor(r() * 8), j = Math.floor(r() * 8), radius = 0.5 + r() * 3;
    impostorTileDirection(d, i, j, 8, kind);
    impostorTileBasis(right, up, d[0], d[1], d[2]);
    // The bake and the draw agree on the basis.
    const b = tileBasis([d[0], d[1], d[2]]);
    for (let c = 0; c < 3; c++) assert.ok(Math.abs(b.right[c] - right[c]) < 1e-12 && Math.abs(b.up[c] - up[c]) < 1e-12);
    // A point of the model, and a ray through it from the tile's camera: its uv is the bake's projection of the point.
    const p = [r() * 2 - 1, r() * 2 - 1, r() * 2 - 1].map((c) => c * radius * 0.5);
    assert.ok(impostorTileUv(uv, i, j, 8, kind, radius, p[0] + d[0] * 5, p[1] + d[1] * 5, p[2] + d[2] * 5, -d[0], -d[1], -d[2]));
    const want = [(p[0] * right[0] + p[1] * right[1] + p[2] * right[2]) / radius * 0.5 + 0.5, 0.5 - (p[0] * up[0] + p[1] * up[1] + p[2] * up[2]) / radius * 0.5];
    assert.ok(Math.abs(uv[0] - want[0]) < 1e-9 && Math.abs(uv[1] - want[1]) < 1e-9);
  }
  assert.equal(impostorTileUv(uv, 0, 0, 8, 'sphere', 1, 0, 0, 0, ...(() => { impostorTileBasis(right, up, ...(impostorTileDirection(d, 0, 0, 8, 'sphere'), [d[0], d[1], d[2]]) as [number, number, number]); return [right[0], right[1], right[2]] as [number, number, number]; })()), false, 'a ray along the tile\'s plane');
});

test('sampling a baked cube\'s atlas where a view ray lands gives the face the ray hits', () => {
  const faces: { n: [number, number, number]; c: [number, number, number] }[] = [
    { n: [1, 0, 0], c: [1, 0, 0] }, { n: [-1, 0, 0], c: [0, 1, 0] }, { n: [0, 1, 0], c: [0, 0, 1] },
    { n: [0, -1, 0], c: [1, 1, 0] }, { n: [0, 0, 1], c: [0, 1, 1] }, { n: [0, 0, -1], c: [1, 0, 1] },
  ];
  const parts: ImpostorPart[] = faces.map(({ n, c }) => {
    const axis = n.findIndex((v) => v !== 0), s = n[axis], a = (axis + 1) % 3, b = (axis + 2) % 3;
    const corner = (u: number, v: number): number[] => { const p = [0, 0, 0]; p[axis] = s; p[a] = u; p[b] = v; return p; };
    const quad = s > 0 ? [corner(-1, -1), corner(1, -1), corner(1, 1), corner(-1, 1)] : [corner(-1, -1), corner(-1, 1), corner(1, 1), corner(1, -1)];
    return {
      positions: quad.flat(), normals: [...n, ...n, ...n, ...n], uvs: null, colors: null, indices: [0, 1, 2, 0, 2, 3],
      material: { baseColorFactor: [...c, 1], baseColorTexture: null, alphaMode: 'opaque', alphaCutoff: 0.5, doubleSided: false },
    };
  });
  const grid = 8, tile = 32, baked = bakeImpostor(parts, { grid, tile });
  const srgb = (v: number): number => Math.round((v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055) * 255);
  const tiles = new Int32Array(6), w = new Float64Array(3), uv = new Float64Array(2), r = rng(5);
  let checked = 0;
  for (let k = 0; k < 200; k++) {
    const v = randomDirection(r);
    selectImpostorTiles(tiles, w, v[0], v[1], v[2], grid, 'sphere');
    const s = w[0] >= w[1] && w[0] >= w[2] ? 0 : w[1] >= w[2] ? 1 : 2;
    // The ray through the sphere's centre lands on the tile's centre, which shows what the tile's camera sees there:
    // the face most along the tile's direction.
    const td = new Float64Array(3);
    impostorTileDirection(td, tiles[s * 2], tiles[s * 2 + 1], grid, 'sphere');
    const dot = (f: (typeof faces)[number]): number => f.n[0] * td[0] + f.n[1] * td[1] + f.n[2] * td[2];
    const face = faces.reduce((best, f) => (dot(f) > dot(best) ? f : best));
    if (dot(face) < 0.75) continue; // near an edge of the cube two faces share the tile's centre
    assert.ok(impostorTileUv(uv, tiles[s * 2], tiles[s * 2 + 1], grid, 'sphere', baked.radius, v[0] * 10, v[1] * 10, v[2] * 10, -v[0], -v[1], -v[2]));
    const tx = Math.floor(uv[0] * tile), ty = Math.floor(uv[1] * tile);
    const o = ((tiles[s * 2 + 1] * tile + ty) * baked.size + tiles[s * 2] * tile + tx) * 4;
    assert.deepEqual([...baked.color.subarray(o, o + 3)], face.c.map(srgb), `view ${v}`);
    checked++;
  }
  assert.ok(checked > 40, `${checked} views checked`);
});

test('parallax: with a point\'s depth, an oblique ray lands in the tile where the bake drew that point; the hit is the point', () => {
  const r = rng(9), d = new Float64Array(3), right = new Float64Array(3), up = new Float64Array(3);
  const uv = new Float64Array(2), plain = new Float64Array(2), hit = new Float64Array(3);
  let off = 0;
  for (let k = 0; k < 300; k++) {
    const kind: ImpostorGridKind = k % 2 ? 'sphere' : 'hemisphere';
    const i = Math.floor(r() * 8), j = Math.floor(r() * 8), radius = 0.5 + r() * 3;
    impostorTileDirection(d, i, j, 8, kind);
    impostorTileBasis(right, up, d[0], d[1], d[2]);
    const p = [r() * 2 - 1, r() * 2 - 1, r() * 2 - 1].map((c) => c * radius * 0.5);
    // The bake stores p's depth along d over the diameter, and draws p at its projection on the tile's plane.
    const depth01 = (p[0] * d[0] + p[1] * d[1] + p[2] * d[2]) / (2 * radius) + 0.5;
    const want = [(p[0] * right[0] + p[1] * right[1] + p[2] * right[2]) / radius * 0.5 + 0.5, 0.5 - (p[0] * up[0] + p[1] * up[1] + p[2] * up[2]) / radius * 0.5];
    // A camera off the tile's direction, looking at p.
    const v = randomDirection(r, kind === 'hemisphere'), dd = v[0] * d[0] + v[1] * d[1] + v[2] * d[2];
    if (dd < 0.5) continue;
    const o = [p[0] + v[0] * 6, p[1] + v[1] * 6, p[2] + v[2] * 6];
    assert.ok(impostorHitPosition(hit, i, j, 8, kind, radius, depth01, o[0], o[1], o[2], -v[0], -v[1], -v[2]));
    for (let c = 0; c < 3; c++) assert.ok(Math.abs(hit[c] - p[c]) < 1e-9, `hit ${[...hit]} vs ${p}`);
    assert.ok(impostorParallaxUv(uv, i, j, 8, kind, radius, depth01, o[0], o[1], o[2], -v[0], -v[1], -v[2]));
    assert.ok(Math.abs(uv[0] - want[0]) < 1e-9 && Math.abs(uv[1] - want[1]) < 1e-9);
    // Without the depth, the plane's uv is off wherever p is off the plane and the ray is oblique.
    impostorTileUv(plain, i, j, 8, kind, radius, o[0], o[1], o[2], -v[0], -v[1], -v[2]);
    if (Math.hypot(plain[0] - want[0], plain[1] - want[1]) > 1e-3) off++;
  }
  assert.ok(off > 50, `${off} rays the plane alone misplaces`);
});

test('the blend weighs each tile by its weight and coverage, and gives straight colour', () => {
  const out = new Float64Array(4);
  impostorBlend(out, [1, 0, 0, 1, 0, 1, 0, 0.5, 0, 0, 1, 0], [0.5, 0.5, 0]);
  assert.deepEqual([...out].map((v) => Math.round(v * 1e9) / 1e9), [2 / 3, 1 / 3, 0, 0.75].map((v) => Math.round(v * 1e9) / 1e9));
  impostorBlend(out, [1, 1, 1, 0, 1, 1, 1, 0, 1, 1, 1, 0], [0.2, 0.3, 0.5]);
  assert.deepEqual([...out], [0, 0, 0, 0], 'nothing covered: nothing');
});
