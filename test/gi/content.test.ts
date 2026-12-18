// diffuseGiMeshes: SceneContent decoded as the renderer decodes it, placed, coloured where each triangle uses its
// texture, and grouped into at most 64 producer entries.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createDiffuseGi, diffuseGiMeshes, type DiffuseGiContentSource, type DiffuseGiMesh, type DiffuseGiOptions,
} from '../../src/gi/index.ts';
import { pyramidOf } from '../../src/gi/content.ts';
import { workerOptions } from '../../src/gi/protocol.ts';
import { decodeVertices, encodeVertices } from '../../src/render/vertex-layout.ts';
import type { MaterialDesc, MeshDesc, SceneContent, StaticInstanceDesc, TextureDesc } from '../../src/scene-contract/content-types.ts';

// A real SceneContent is the input, structurally.
const assignable: (content: SceneContent) => DiffuseGiContentSource = content => content;
void assignable;

// Every field the structural types read must exist in the real type under the same name. With all of them optional,
// assignability alone would still compile after a rename, and the function would read undefined. Each line below
// fails to type-check when a structural type names a field the real one does not have.
type Material = NonNullable<DiffuseGiContentSource['materials']>[number];
type Mesh = DiffuseGiContentSource['meshes'][number];
type Static = NonNullable<DiffuseGiContentSource['statics']>[number];
type Texture = NonNullable<DiffuseGiContentSource['textures']>[number];
type KeysOfEach<T> = T extends unknown ? keyof T : never;
type Unknown<Ours, Real> = Exclude<keyof Ours, Real>;
const known = <T extends never>(): void => undefined;
known<Unknown<DiffuseGiContentSource, keyof SceneContent>>();
known<Unknown<Material, keyof MaterialDesc>>();
known<Unknown<NonNullable<Material['sampler']>, keyof NonNullable<MaterialDesc['sampler']>>>();
known<Unknown<Mesh, keyof MeshDesc>>();
known<Unknown<Mesh['submeshes'][number], keyof MeshDesc['submeshes'][number]>>();
known<Unknown<NonNullable<Mesh['morph']>, keyof NonNullable<MeshDesc['morph']>>>();
known<Unknown<Static, keyof StaticInstanceDesc>>();
known<Unknown<Texture, KeysOfEach<TextureDesc>>>();

interface MeshSpec {
  name?: string;
  positions: number[];
  uv?: number[];
  indices: number[];
  colors?: number[];
  secondary?: number[];
  skinned?: boolean;
  wide?: boolean;
  submeshes?: { firstIndex: number; indexCount: number; baseVertex?: number; material: number }[];
}

/** Packs float streams the way the scene expects them (vertex-layout.ts encodeVertices). */
function mesh(spec: MeshSpec): MeshDesc {
  const count = spec.positions.length / 3;
  const enc = encodeVertices(spec.skinned ? 'skinned' : 'static', {
    count, positions: Float32Array.from(spec.positions),
    normals: new Float32Array(count * 3).fill(0).map((_, i) => i % 3 === 1 ? 1 : 0),
    tangents: new Float32Array(count * 4).map((_, i) => i % 4 === 0 || i % 4 === 3 ? 1 : 0),
    uv0: Float32Array.from(spec.uv ?? new Array(count * 2).fill(0)),
    uv1: spec.colors ? undefined : new Float32Array(count * 2),
    ...(spec.skinned ? { joints: new Uint8Array(count * 4), weights: new Float32Array(count * 4).map((_, i) => i % 4 === 0 ? 1 : 0) } : {}),
  });
  const stride = spec.skinned ? 32 : 24;
  if (spec.colors) for (let v = 0; v < count; v++) for (let k = 0; k < 4; k++) enc.bytes[v * stride + 20 + k] = Math.round(spec.colors[v * 4 + k] * 255);
  const wide = spec.wide === true;
  const indices = wide ? new Uint8Array(Uint32Array.from(spec.indices).buffer) : new Uint8Array(Uint16Array.from(spec.indices).buffer);
  return {
    name: spec.name ?? 'mesh', layout: spec.skinned ? 'skinned' : 'static', vertexCount: count, vertices: enc.bytes, indices,
    indexFormat: wide ? 'uint32' : 'uint16', aabbMin: enc.aabbMin, aabbMax: enc.aabbMax, uvMin: enc.uvMin, uvMax: enc.uvMax,
    ...(spec.colors ? { vertexColors: true } : {}),
    ...(spec.secondary ? { secondaryUv: new Uint8Array(Float32Array.from(spec.secondary).buffer) } : {}),
    submeshes: spec.submeshes ?? [{ firstIndex: 0, indexCount: spec.indices.length, material: 0 }],
  };
}

/** A unit quad in the xz plane facing +y, UVs over [0, 1]². */
const quad = (size = 1, uv = [0, 0, 1, 0, 1, 1, 0, 1]): MeshSpec => ({
  positions: [-size, 0, -size, size, 0, -size, size, 0, size, -size, 0, size], uv, indices: [0, 2, 1, 0, 3, 2],
});

/** sRGB pixels from a function of the texel. */
function pixels(width: number, height: number, at: (x: number, y: number) => [number, number, number, number]): TextureDesc {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data.set(at(x, y), (y * width + x) * 4);
  return { usage: 'color', image: { width, height, data } };
}

const srgb = (byte: number) => { const c = byte / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
const close = (actual: ArrayLike<number>, expected: ArrayLike<number>, tolerance = 1e-9, what = '') => {
  assert.equal(actual.length, expected.length, what);
  for (let i = 0; i < expected.length; i++) assert.ok(Math.abs(actual[i] - expected[i]) <= tolerance, `${what}[${i}]: ${actual[i]} vs ${expected[i]}`);
};
const quiet = { onWarning: () => {} };

test('vertices decode as decodeVertices does, for both layouts, both index widths and a base vertex', async () => {
  const positions: number[] = [], uv: number[] = [];
  for (let i = 0; i < 40; i++) { positions.push(Math.sin(i) * 3, Math.cos(i * 1.3) * 2 + 1, i * 0.07 - 1); uv.push(i * 0.11, -i * 0.05); }
  const indices: number[] = [];
  for (let i = 0; i + 2 < 20; i++) indices.push(i, i + 1, i + 2);
  for (const skinned of [false, true]) for (const wide of [false, true]) {
    // The second submesh draws vertices 20 … 39 through a base vertex of 20.
    const desc = mesh({ positions, uv, indices: [...indices, ...indices], skinned, wide, submeshes: [
      { firstIndex: 0, indexCount: indices.length, material: 0 },
      { firstIndex: indices.length, indexCount: indices.length, baseVertex: 20, material: 0 },
    ] });
    const content: SceneContent = { meshes: [desc], materials: [{ name: 'm' }] };
    const [entry] = await diffuseGiMeshes(content, { dynamic: ['mesh'] });
    const reference = decodeVertices(desc.layout, desc.vertices, desc.vertexCount, desc.aabbMin, desc.aabbMax, desc.uvMin, desc.uvMax);
    assert.equal(entry.mesh, 0);
    assert.deepEqual(Array.from(entry.positions, Math.fround), Array.from(reference.positions), `skinned ${skinned}, wide ${wide}`);
    assert.deepEqual(Array.from(entry.indices), [...indices, ...indices.map(i => i + 20)]);
  }
});

test('a palette texture gives each triangle the colour of the cells it covers', async () => {
  // Four cells of 8 × 8 texels; each mesh maps all its UVs inside one cell, as low-poly kits do.
  const cells: [number, number, number, number][] = [[230, 40, 40, 255], [40, 200, 60, 255], [40, 60, 220, 255], [240, 240, 240, 255]];
  const palette = pixels(16, 16, (x, y) => cells[(y >> 3) * 2 + (x >> 3)]);
  const inCell = (cx: number, cy: number) => { const u = (cx * 8 + 4) / 16, v = (cy * 8 + 4) / 16; return [u - 0.1, v - 0.1, u + 0.1, v - 0.1, u + 0.1, v + 0.1, u - 0.1, v + 0.1]; };
  const content: SceneContent = {
    meshes: [mesh({ ...quad(1, inCell(0, 0)), name: 'red' }), mesh({ ...quad(1, inCell(1, 1)), name: 'white' })],
    textures: [palette], materials: [{ name: 'kit', colorTexture: 0 }],
    statics: [{ mesh: 0 }, { mesh: 1, position: [3, 0, 0] }],
  };
  const entries = await diffuseGiMeshes(content);
  assert.equal(entries.length, 2, 'one material split by colour');
  const colors = entries.map(e => e.albedo).sort((a, b) => a[1] - b[1]);
  close(colors[0], [srgb(230), srgb(40), srgb(40)], 1e-6, 'red cell');
  close(colors[1], [srgb(240), srgb(240), srgb(240)], 1e-6, 'white cell');
});

test('a tiled surface takes the mean of its whole texture, and uvScaleOffset places the texture', async () => {
  // Cells of 4 × 4 texels, so that bilinear reads inside a cell see only its colour.
  const checker = pixels(32, 32, (x, y) => (((x >> 2) ^ (y >> 2)) & 1 ? [255, 255, 255, 255] : [0, 0, 0, 255]));
  const content: SceneContent = {
    meshes: [mesh(quad(4, [0, 0, 20, 0, 20, 20, 0, 20]))], textures: [checker], materials: [{ colorTexture: 0 }], statics: [{ mesh: 0 }],
  };
  const [tiled] = await diffuseGiMeshes(content);
  close(tiled.albedo, [0.5, 0.5, 0.5], 1e-6, 'tiled');
  // A small square at the middle of cell (1, 0), white, then moved by the placement onto cell (0, 0), black.
  const spot = [5.8 / 32, 1.8 / 32, 6.2 / 32, 1.8 / 32, 6.2 / 32, 2.2 / 32, 5.8 / 32, 2.2 / 32];
  const one = (m: MaterialDesc) => diffuseGiMeshes({ meshes: [mesh(quad(1, spot))], textures: [checker], materials: [m], statics: [{ mesh: 0 }] });
  close((await one({ colorTexture: 0 }))[0].albedo, [1, 1, 1], 1e-3, 'unplaced');
  close((await one({ colorTexture: 0, uvScaleOffset: [1, 1, -4 / 32, 0] }))[0].albedo, [0, 0, 0], 1e-3, 'placed');
  // uvBaked describes what is already in the stored UVs: nothing changes.
  close((await one({ colorTexture: 0, uvBaked: [2, 0, 0, 2, 1] }))[0].albedo, [1, 1, 1], 1e-3, 'baked');
  // Clamped addressing reads the edge texel beyond [0, 1].
  const outside = [1.1, 0.01, 1.2, 0.01, 1.2, 0.02, 1.1, 0.02];
  const edge = await diffuseGiMeshes({ meshes: [mesh(quad(1, outside))], textures: [checker], materials: [{ colorTexture: 0, wrap: 'clamp' }], statics: [{ mesh: 0 }] });
  close(edge[0].albedo, [1, 1, 1], 1e-3, 'clamped to cell (7, 0)');
});

test('100 materials make at most 64 entries whose area-weighted mean colour is the ungrouped one', async () => {
  const materials: MaterialDesc[] = [], statics: StaticInstanceDesc[] = [];
  const meshes: MeshDesc[] = [];
  let r = 0, g = 0, b = 0, area = 0;
  for (let i = 0; i < 100; i++) {
    const color = [(i * 37 % 100) / 100, (i * 53 % 100) / 100, (i * 71 % 100) / 100];
    const size = 0.5 + (i % 7) * 0.25;
    materials.push({ name: `m${i}`, color });
    meshes.push({ ...mesh(quad(size)), name: `q${i}`, submeshes: [{ firstIndex: 0, indexCount: 6, material: i }] });
    statics.push({ mesh: i, position: [i * 5, 0, 0] });
    const a = 4 * size * size;
    r += a * color[0]; g += a * color[1]; b += a * color[2]; area += a;
  }
  const entries = await diffuseGiMeshes({ meshes, materials, statics });
  assert.ok(entries.length <= 64, `${entries.length} entries`);
  assert.equal(entries.length, 64);
  assert.deepEqual(entries.flatMap(e => e.materials).sort((p, q) => p - q), materials.map((_, i) => i));
  let er = 0, eg = 0, eb = 0, ea = 0;
  for (const e of entries) {
    // Each entry's area from its own triangles.
    let a = 0;
    for (let t = 0; t < e.indices.length; t += 3) {
      const p = e.positions, i0 = e.indices[t] * 3, i1 = e.indices[t + 1] * 3, i2 = e.indices[t + 2] * 3;
      const ux = p[i1] - p[i0], uz = p[i1 + 2] - p[i0 + 2], vx = p[i2] - p[i0], vz = p[i2 + 2] - p[i0 + 2];
      a += Math.abs(ux * vz - uz * vx) / 2;
    }
    er += a * e.albedo[0]; eg += a * e.albedo[1]; eb += a * e.albedo[2]; ea += a;
  }
  close([er / ea, eg / ea, eb / ea], [r / area, g / area, b / area], 1e-12, 'mean colour');
  createDiffuseGi({ bounds: { min: [0, 1, -1], max: [10, 2, 1] }, size: [2, 2, 2], raysPerProbe: 16, maxRayDistance: 10, meshes: entries, lights: [] });
});

test('emitters and the two sidednesses never merge, and dynamic entries keep their room', async () => {
  const materials: MaterialDesc[] = [], meshes: MeshDesc[] = [], statics: StaticInstanceDesc[] = [];
  for (let i = 0; i < 70; i++) {
    // All the same grey: only the rules keep them apart.
    materials.push({ name: `m${i}`, color: [0.5, 0.5, 0.5], ...(i === 3 ? { doubleSided: true } : {}),
      ...(i === 5 || i === 6 ? { emissive: [i, 1, 1] } : {}) });
    meshes.push({ ...mesh(quad()), name: `q${i}`, submeshes: [{ firstIndex: 0, indexCount: 6, material: i }] });
    statics.push({ mesh: i, position: [i * 3, 0, 0] });
  }
  const entries = await diffuseGiMeshes({ meshes, materials, statics }, { dynamic: ['q1', 'q2', 'q1'] });
  assert.equal(entries.length, 64);
  const two = entries.filter(e => e.doubleSided && e.mesh < 0);
  assert.deepEqual(two.map(e => e.materials), [[3]]);
  for (const m of [5, 6]) {
    const lamp = entries.filter(e => e.materials.includes(m));
    assert.equal(lamp.length, 1);
    assert.deepEqual(lamp[0].materials, [m]);
    assert.deepEqual(lamp[0].emission, [m, 1, 1]);
  }
  assert.deepEqual(entries.slice(-3).map(e => e.mesh), [1, 2, 1]);
});

test('a mirrored placement matches hand-made input wound the other way', async () => {
  // A closed box, each face wound outward.
  const p = [-1, -1, -1, 1, -1, -1, 1, 1, -1, -1, 1, -1, -1, -1, 1, 1, -1, 1, 1, 1, 1, -1, 1, 1];
  const faces = [0, 3, 2, 0, 2, 1, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 3, 7, 6, 3, 6, 2, 0, 4, 7, 0, 7, 3, 1, 2, 6, 1, 6, 5];
  // Off-centre, so that mirroring moves it: x from 0.5 to 2.5 before the mirror.
  const shifted = p.map((v, i) => i % 3 === 0 ? v + 1.5 : v);
  const content: SceneContent = {
    meshes: [mesh({ positions: shifted, indices: faces })], materials: [{ color: [0.6, 0.6, 0.6] }],
    statics: [{ mesh: 0, scale: [-1, 1, 1] }],
  };
  const entries = await diffuseGiMeshes(content);
  const mirrored = shifted.map((v, i) => i % 3 === 0 ? -v : v);
  const swapped: number[] = [];
  for (let t = 0; t < faces.length; t += 3) swapped.push(faces[t], faces[t + 2], faces[t + 1]);
  const options = (meshes: readonly DiffuseGiMesh[]): DiffuseGiOptions => ({
    bounds: { min: [-4, -2, -2], max: [0, 2, 2] }, size: [3, 2, 2], raysPerProbe: 64, maxRayDistance: 10, meshes,
    lights: [{ kind: 'point', position: [-4, 1.5, 0.5], intensity: 20 }],
  });
  const decoded = decodeVertices('static', content.meshes[0].vertices, 8, content.meshes[0].aabbMin, content.meshes[0].aabbMax, [0, 0], [0, 0]);
  const hand: DiffuseGiMesh = { positions: Array.from(decoded.positions, (v, i) => i % 3 === 0 ? -v : v), indices: swapped, albedo: entries[0].albedo };
  close(Array.from(hand.positions), mirrored, 1e-4);
  const ours = createDiffuseGi(options(entries)).bake(), theirs = createDiffuseGi(options([hand])).bake();
  assert.deepEqual(ours.irradiance, theirs.irradiance);
  assert.deepEqual(ours.visibility, theirs.visibility);
  // The probe facing the box sees its lit outside.
  assert.ok(ours.irradiance.some(v => v > 0));
});

test('a double-sided material matches hand-made double-sided input', async () => {
  const content: SceneContent = {
    meshes: [mesh(quad(2))], materials: [{ color: [0.7, 0.4, 0.2], doubleSided: true }], statics: [{ mesh: 0, position: [0, 1, 0] }],
  };
  const [entry] = await diffuseGiMeshes(content);
  assert.equal(entry.doubleSided, true);
  const decoded = decodeVertices('static', content.meshes[0].vertices, 4, content.meshes[0].aabbMin, content.meshes[0].aabbMax, [0, 0], [0, 0]);
  const hand: DiffuseGiMesh = {
    positions: Array.from(decoded.positions, (v, i) => i % 3 === 1 ? v + 1 : v), indices: [0, 2, 1, 0, 3, 2], albedo: [0.7, 0.4, 0.2], doubleSided: true,
  };
  const options = (meshes: readonly DiffuseGiMesh[]): DiffuseGiOptions => ({
    bounds: { min: [-1, 0, -1], max: [1, 0.5, 1] }, size: [2, 2, 2], raysPerProbe: 64, maxRayDistance: 10, meshes,
    lights: [{ kind: 'directional', direction: [0.3, 1, 0.2], intensity: 3 }],
  });
  const ours = createDiffuseGi(options([entry])).bake(), theirs = createDiffuseGi(options([hand])).bake();
  assert.deepEqual(ours.irradiance, theirs.irradiance);
  // Lit from below: only the back side bounces it to the probes under the quad.
  assert.ok(ours.irradiance.some(v => v > 0));
});

test('triangles without area are dropped where the producer would refuse them', async () => {
  // A repeated vertex, and a sliver 1e-6 high that 16-bit quantisation of a 10 m box collapses.
  const content: SceneContent = {
    meshes: [mesh({ positions: [0, 0, 0, 10, 0, 0, 0, 0, 10, 5, 0, 5, 6, 1e-6, 5, 7, 0, 5, 0, 1, 0], indices: [0, 2, 1, 0, 0, 1, 3, 4, 5] })],
    materials: [{}], statics: [{ mesh: 0, position: [0, 0, 0] }],
  };
  const entries = await diffuseGiMeshes(content);
  assert.equal(entries[0].indices.length, 3);
  createDiffuseGi({ bounds: { min: [1, 1, 1], max: [2, 2, 2] }, size: [2, 2, 2], raysPerProbe: 16, maxRayDistance: 20, meshes: entries, lights: [] });
});

test('materials that do not reflect diffusely leave, and masked ones that are mostly empty', async () => {
  const holes = pixels(4, 4, x => [255, 255, 255, x === 0 ? 255 : 0]);
  const solid = pixels(4, 4, x => [255, 255, 255, x === 0 ? 0 : 255]);
  const kinds: MaterialDesc[] = [
    { name: 'opaque' }, { alphaMode: 'blend' }, { alphaMode: 'additive' }, { glass: { transmission: 1 } }, { unlit: true },
    { alphaMode: 'mask', colorTexture: 0 }, { name: 'leaves', alphaMode: 'mask', colorTexture: 1 },
    { alphaMode: 'mask', alpha: 0.25, colorTexture: 1 },
  ];
  const meshes = kinds.map((_, i) => ({ ...mesh(quad()), name: `q${i}`, submeshes: [{ firstIndex: 0, indexCount: 6, material: i }] }));
  const entries = await diffuseGiMeshes({ meshes, textures: [holes, solid], materials: kinds, statics: kinds.map((_, i) => ({ mesh: i, position: [i * 3, 0, 0] })) });
  assert.deepEqual(entries.flatMap(e => e.materials).sort(), [0, 6]);
});

test('a moving mesh omits masked materials below half coverage from geometry and light', async () => {
  const door = mesh({ ...quad(), submeshes: [
    { firstIndex: 0, indexCount: 3, material: 0 },
    { firstIndex: 3, indexCount: 3, material: 1 },
  ] });
  const materials: MaterialDesc[] = [{ color: [0, 1, 0] }, { alphaMode: 'mask', alpha: 0, emissive: [1, 0, 0] }];
  const [entry] = await diffuseGiMeshes({ meshes: [door], materials }, { dynamic: ['mesh'] });
  assert.deepEqual([...entry.indices], [0, 2, 1]);
  assert.deepEqual(entry.materials, [0]);
  close(entry.albedo, [0, 1, 0]);
  close(entry.emission, [0, 0, 0]);
});

test('mask coverage survives albedo overrides and unreadable textures', async () => {
  const materials: MaterialDesc[] = [
    { name: 'leaves', alphaMode: 'mask', colorTexture: 0 },
    { name: 'leaves', alphaMode: 'mask', alpha: 0 },
    { alphaMode: 'mask', colorTexture: 1, alpha: 0.25 },
    { name: 'leaves', alphaMode: 'mask', colorTexture: 2 },
  ];
  const meshes = materials.map((_, material) => ({ ...mesh(quad()), submeshes: [{ firstIndex: 0, indexCount: 6, material }] }));
  const textures = [pixels(4, 4, () => [255, 255, 255, 0]), { usage: 'color', compressed: {} }, pixels(4, 4, () => [0, 0, 0, 255])];
  const statics = meshes.map((_, mesh) => ({ mesh, position: [mesh * 3, 0, 0] }));
  const entries = await diffuseGiMeshes({ meshes, textures, materials, statics }, { albedo: { leaves: [0.2, 0.3, 0.4] }, ...quiet });
  assert.deepEqual(entries.flatMap(e => e.materials), [3]);
  close(entries[0].albedo, [0.2, 0.3, 0.4]);
});

test('GI reads hex colour and emission in linear space', async () => {
  const scene = { meshes: [mesh(quad())], statics: [{ mesh: 0 }] };
  const [entry] = await diffuseGiMeshes({ ...scene, materials: [{ color: '#808000', emissive: '#08f' }] });
  close(entry.albedo, [srgb(128), srgb(128), 0], 1e-6);
  close(entry.emission, [0, srgb(136), 1], 1e-6);
  await assert.rejects(diffuseGiMeshes({ ...scene, materials: [{ name: 'wall', color: 'blue' }] }), /material 0 \(wall\): color is 'blue'/);
});

test('vertex colours, tint, metalness and emission multiply as the renderer draws them', async () => {
  const orm = { ...pixels(2, 2, () => [255, 255, 128, 255]), usage: 'orm' } as TextureDesc;
  const glow = { ...pixels(2, 2, () => [255, 128, 0, 255]), usage: 'emissive' } as TextureDesc;
  const content: SceneContent = {
    meshes: [mesh({ ...quad(), colors: new Array(16).fill(0).map((_, i) => [1, 0.5, 0.25, 1][i % 4]) })],
    textures: [orm, glow],
    materials: [{ color: [0.8, 0.8, 0.8], metallic: 0.5, ormTexture: 0, emissive: [2, 2, 2], emissiveTexture: 1 }],
    statics: [{ mesh: 0, tint: [1, 1, 0.5, 1] }],
  };
  const [entry] = await diffuseGiMeshes(content);
  const metallic = 0.5 * 128 / 255, byte = (x: number) => Math.round(x * 255) / 255;
  close(entry.albedo, [0.8 * byte(1) * (1 - metallic), 0.8 * byte(0.5) * (1 - metallic), 0.8 * byte(0.25) * 0.5 * (1 - metallic)], 1e-6);
  close(entry.emission, [2, 2 * srgb(128), 0], 1e-6);
});

test('an emissive texture on the secondary UV set is read through it', async () => {
  const half = { ...pixels(8, 1, x => x < 4 ? [255, 255, 255, 255] : [0, 0, 0, 255]), usage: 'emissive' } as TextureDesc;
  const left = [0.1, 0.4, 0.2, 0.4, 0.2, 0.6, 0.1, 0.6], right = left.map((v, i) => i % 2 === 0 ? v + 0.6 : v);
  const content = (secondary: boolean): SceneContent => ({
    meshes: [mesh({ ...quad(1, left), secondary: right })], textures: [half],
    materials: [{ emissive: [1, 1, 1], emissiveTexture: 0, ...(secondary ? { secondaryUv: ['emissive'] as const } : {}) }],
    statics: [{ mesh: 0 }],
  });
  close((await diffuseGiMeshes(content(false)))[0].emission, [1, 1, 1], 1e-6, 'primary');
  close((await diffuseGiMeshes(content(true)))[0].emission, [0, 0, 0], 1e-6, 'secondary');
});

test('a morphed static takes its weights and a placement scales per axis', async () => {
  const base = mesh(quad());
  // One target of position deltas: +1 in y for every vertex, scale 2, so a weight of 0.25 lifts it by 0.5.
  const deltas = new Int16Array(4 * 4);
  for (let v = 0; v < 4; v++) deltas[v * 4 + 1] = 16384;
  const morphed: MeshDesc = { ...base, morph: { targetCount: 1, attributes: 1, deltas: new Uint8Array(deltas.buffer), scales: [2, 0, 0] } };
  const content: SceneContent = { meshes: [morphed], materials: [{}], statics: [{ mesh: 0, morphWeights: [0.25], scale: [2, 1, 3], position: [1, 0, 0] }] };
  const [entry] = await diffuseGiMeshes(content);
  const y = 2 * 0.25 * 16384 / 32767;
  // Vertices in the order the triangles first use them: 0, 2, 1, 3.
  close(Array.from(entry.positions), [-1, y, -3, 3, y, 3, 3, y, -3, -1, y, 3], 1e-9);
});

test('options name meshes and materials that exist, and a given albedo wins over an unreadable texture', async () => {
  const content: SceneContent = {
    meshes: [{ ...mesh(quad()), name: 'crate' }], materials: [{ name: 'wood', color: [0.6, 0.6, 0.6], colorTexture: 0 }],
    textures: [{ usage: 'color', compressed: { format: 'bc7-rgba-unorm-srgb', width: 4, height: 4, levels: [new Uint8Array(16)] } } as unknown as TextureDesc],
    statics: [{ mesh: 0 }],
  };
  await assert.rejects(diffuseGiMeshes(content, { dynamic: ['barrel'] }), /options\.dynamic names no mesh "barrel"; the meshes are "crate"/);
  await assert.rejects(diffuseGiMeshes(content, { albedo: { oak: [1, 1, 1] } }), /options\.albedo names no material "oak"; the materials are "wood"/);
  const warnings: string[] = [];
  const [guessed] = await diffuseGiMeshes(content, { onWarning: w => warnings.push(w) });
  close(guessed.albedo, [0.3, 0.3, 0.3]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /material 0 \(wood\).*compressed.*options\.albedo\["wood"\]/);
  const [given] = await diffuseGiMeshes(content, { albedo: { wood: [0.2, 0.3, 0.4] }, ...quiet });
  close(given.albedo, [0.2, 0.3, 0.4]);
});

test('the worker copy of an entry keeps the scene and leaves its sources', async () => {
  const content: SceneContent = {
    meshes: [mesh(quad(3)), { ...mesh(quad(0.5)), name: 'door', submeshes: [{ firstIndex: 0, indexCount: 6, material: 1 }] }],
    materials: [{ color: [0.5, 0.5, 0.5] }, { color: [0.9, 0.2, 0.2], emissive: [1, 0, 0] }],
    statics: [{ mesh: 0 }],
  };
  const entries = await diffuseGiMeshes(content, { dynamic: ['door'] });
  const options: DiffuseGiOptions = {
    bounds: { min: [-1, 0.5, -1], max: [1, 1.5, 1] }, size: [2, 2, 2], raysPerProbe: 32, maxRayDistance: 10, meshes: entries,
    lights: [{ kind: 'point', position: [0, 2, 0], intensity: 4 }],
  };
  const copied = workerOptions(options);
  for (const m of copied.meshes) assert.deepEqual(Object.keys(m).sort(), ['albedo', 'doubleSided', 'emission', 'indices', 'positions']);
  const main = createDiffuseGi(options), worker = createDiffuseGi(copied);
  main.setMeshTransform(1, [0, 1, 0]); worker.setMeshTransform(1, [0, 1, 0]);
  const a = main.bake(), b = worker.bake();
  assert.deepEqual(a.irradiance, b.irradiance);
  assert.deepEqual(a.visibility, b.visibility);
});

test('default non-metallic materials skip ORM decoding', async () => {
  let reads = 0;
  const content = {
    meshes: [mesh(quad())], statics: [{ mesh: 0 }],
    textures: [{ usage: 'orm', get image() { reads++; return { width: 1, height: 1, data: new Uint8Array([0, 0, 255, 255]) }; } }],
  };
  const [plain] = await diffuseGiMeshes({ ...content, materials: [{ ormTexture: 0 }] });
  close(plain.albedo, [1, 1, 1]);
  assert.equal(reads, 0);
  const [metal] = await diffuseGiMeshes({ ...content, materials: [{ ormTexture: 0, metallic: 1 }] });
  assert.ok(reads > 0);
  close(metal.albedo, [0, 0, 0]);
});

test('content without materials uses one default material, as createScene does, and an empty list is refused', async () => {
  const [entry] = await diffuseGiMeshes({ meshes: [mesh(quad())], statics: [{ mesh: 0 }] });
  close(entry.albedo, [1, 1, 1]);
  assert.deepEqual(entry.materials, [0]);
  await assert.rejects(diffuseGiMeshes({ meshes: [mesh(quad())], materials: [], statics: [{ mesh: 0 }] }), /GI content: the scene has no materials/);
});

test('only the triangles of an emitting material that emit share its entry; the others join the grouping', async () => {
  // One atlas: a red cell, a green cell and a white lamp cell. The emissive texture is white on the lamp cell only, and
  // its other texels hold 1 / 255, which a compressed black texel often decodes to: under 1/256 of the factor, no light.
  const base = pixels(16, 16, (x, y) => [[230, 40, 40, 255], [40, 200, 60, 255], [240, 240, 240, 255], [240, 240, 240, 255]][(y >> 3) * 2 + (x >> 3)] as [number, number, number, number]);
  const glow = { ...pixels(16, 16, (x, y) => ((y >> 3) * 2 + (x >> 3) === 2 ? [255, 255, 255, 255] : [1, 1, 1, 255])), usage: 'emissive' } as TextureDesc;
  const inCell = (cx: number, cy: number) => { const u = (cx * 8 + 4) / 16, v = (cy * 8 + 4) / 16; return [u - 0.1, v - 0.1, u + 0.1, v - 0.1, u + 0.1, v + 0.1, u - 0.1, v + 0.1]; };
  const content: SceneContent = {
    meshes: [mesh({ ...quad(1, inCell(0, 0)), name: 'red' }), mesh({ ...quad(1, inCell(1, 0)), name: 'green' }), mesh({ ...quad(0.1, inCell(0, 1)), name: 'lamp' })],
    textures: [base, glow], materials: [{ name: 'atlas', colorTexture: 0, emissiveTexture: 1, emissive: [4, 4, 4] }],
    statics: [{ mesh: 0 }, { mesh: 1, position: [3, 0, 0] }, { mesh: 2, position: [0, 2, 0] }],
  };
  const entries = await diffuseGiMeshes(content);
  assert.equal(entries.length, 3);
  const lamps = entries.filter(e => e.emission.some(c => c > 0));
  assert.equal(lamps.length, 1, 'one emitting entry');
  close(lamps[0].emission, [4, 4, 4], 1e-6, 'lamp emission');
  assert.equal(lamps[0].indices.length, 6, 'the lamp entry holds the lamp quad only');
  const rest = entries.filter(e => e !== lamps[0]).map(e => e.albedo).sort((a, b) => a[1] - b[1]);
  close(rest[0], [srgb(230), srgb(40), srgb(40)], 1e-6, 'red');
  close(rest[1], [srgb(40), srgb(200), srgb(60)], 1e-6, 'green');
});

test('conversion stops as soon as the kept triangles pass the producer bound, dynamic entries included', async () => {
  // 128 × 128 quads: 32,768 triangles. Eight placements reach the bound of 262,144 exactly.
  const n = 128, positions: number[] = [], indices: number[] = [];
  for (let z = 0; z <= n; z++) for (let x = 0; x <= n; x++) positions.push(x / n, 0, z / n);
  for (let z = 0; z < n; z++) for (let x = 0; x < n; x++) {
    const a = z * (n + 1) + x;
    indices.push(a, a + n + 1, a + 1, a + 1, a + n + 1, a + n + 2);
  }
  const grid = mesh({ positions, indices, name: 'grid' });
  // A mesh whose vertex bytes are short: converting it would fail on them, so the bound must fail first.
  const broken: MeshDesc = { ...mesh({ ...quad(), name: 'broken' }), vertices: new Uint8Array(4) };
  const eight = Array.from({ length: 8 }, (_, i): StaticInstanceDesc => ({ mesh: 0, position: [i * 2, 0, 0] }));
  const fits = await diffuseGiMeshes({ meshes: [grid, broken], materials: [{}], statics: eight });
  assert.equal(fits.reduce((sum, e) => sum + e.indices.length / 3, 0), 262_144);
  const over = /GI content: the scene keeps more than 262,144 triangles, the producer's bound; pass content with fewer statics/;
  await assert.rejects(diffuseGiMeshes({ meshes: [grid, broken], materials: [{}], statics: [...eight, { mesh: 0 }, { mesh: 1 }] }), over);
  await assert.rejects(diffuseGiMeshes({ meshes: [grid, broken], materials: [{}], statics: eight }, { dynamic: ['grid'] }), over);
});

test('a large texture is reduced straight from its bytes to at most 1,024 texels on its longer side', () => {
  // 4096 × 8 texels of two alternating sRGB values: level 0 is 1,024 × 2 and keeps the linear mean.
  const width = 4096, height = 8, data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) data.set(i % 2 ? [255, 128, 0, 255] : [0, 64, 255, 255], i * 4);
  const p = pyramidOf({ width, height, data }, false, 0);
  assert.deepEqual([p.widths[0], p.heights[0]], [1024, 2]);
  const level = p.levels[0], mean = [(srgb(255) + srgb(0)) / 2, (srgb(128) + srgb(64)) / 2, (srgb(0) + srgb(255)) / 2, 1];
  for (let t = 0; t < 1024 * 2; t++) close(level.subarray(t * 4, t * 4 + 4), mean, 1e-6, `texel ${t}`);
  assert.deepEqual([p.widths.at(-1), p.heights.at(-1)], [1, 1]);
});
