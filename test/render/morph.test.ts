// Morph targets in the renderer (ARCHITECTURE §5–§7): the modules that carry the morph code are their base texts
// with a piece appended and no other module knows it; the morph variants, layouts and depth pipelines exist only
// once a scene with morph targets asks; the vertex shader's loop, run in JavaScript on the very bytes the GPU is
// given (deltas, blocks, records), moves the packed vertices where the file's targets put them; the dynamic set
// writes a block per instance and uploads it only when a weight changed; and content without morph targets is
// drawn exactly as before.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import forwardWgsl, { FORWARD_MORPH_PIECE, forwardExtendedWgsl, forwardMorphWgsl, forwardPlacedWgsl } from '../../shaders/forward.wgsl.ts';
import { SHADOW_MORPH_PIECE_TEXT, shadowDepthMorphWgsl, shadowDepthWgsl, shadowTileWgsl } from '../../shaders/shadow.wgsl.ts';
import { MORPH_WORDS as PACK_MORPH_WORDS, octDecodeSnorm16 } from '../../src/asset/pack-format.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import { createPipelineCache } from '../../src/gpu/pipeline-cache.ts';
import { createMemory } from '../../src/gpu/resources.ts';
import { createEngine, lookAt, type MeshDesc, type SceneContent } from '../../src/engine.ts';
import { DRAW_GROUP, MORPH_DRAW_GROUP } from '../../src/render/bindings.ts';
import {
  despawnDynamic, prepareDynamic, releaseDynamic, setDynamicLightmap, setDynamicMorphWeights, spawnDynamic,
} from '../../src/render/dynamic-draws.ts';
import { createDynamicSet, enableDynamicMorph } from '../../src/render/dynamic-draws-webgpu.ts';
import {
  BASE_VARIANTS, baseVariant, createForwardPipelines, CUSTOM_VARIANT_FIRST, ensureForwardVariants, FEATURE_INDEX_FIRST, featureIndex, featureIndexOf,
  pipelineVariant, PIPELINE_VARIANTS, TEX_DEFAULT, variantWord, type ForwardPipelines,
} from '../../src/render/forward-pipelines.ts';
import { INSTANCE_FLOATS, I_FLAGS, I_POS_SCALE } from '../../src/render/instance-layout.ts';
import { ALPHA_BLEND, ALPHA_MASK, ALPHA_OPAQUE, FEATURE_MORPH, SPECULAR_STATES, TEXTURE_SETS, TEX_ALL, UVX_NORMAL } from '../../src/render/materials.ts';
import { LAYOUT_SKINNED, LAYOUT_STATIC, MORPH_WORDS as MESH_MORPH_WORDS } from '../../src/render/meshes.ts';
import { createMeshArena } from '../../src/render/meshes-webgpu.ts';
import type { DynamicSet } from '../../src/render/dynamic-draws.ts';
import { forgetMesh } from '../../src/render/edit-dynamic.ts';
import { createMorphMeshes, createStaticMorphBlocks, initMorph, MORPH_WORDS, writeMorphBlock, type DynamicMorph } from '../../src/render/morph.ts';
import { loadMorph } from '../../src/render/morph-load.ts';
import { forwardVariantsFor } from '../../src/render/renderer.ts';
import { tablePages, tablePipelines } from '../../src/render/pipeline-table.ts';
import { createShadowPipelines, ensureShadowMorph, fillShadowDepth } from '../../src/render/shadow-pipelines.ts';
import { mergeStatics } from '../../src/render/static-merge.ts';
import { buildPack } from '../../src/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { GltfBuilder } from '../pack/fixtures.ts';
import { fakeMaterials, frustum, installFakeWebGpu } from './fakes.ts';
import { FRAME_TYPICAL, frameSetName } from '../../src/render/forward-frame.ts';
/** The forward module the engine makes at start-up: the base text in the typical frame set (forward-frame.ts). */
const START = `forward${frameSetName(FRAME_TYPICAL)}`;

/** A device whose buffers keep their bytes (what mappedAtCreation and writeBuffer put there), so tests read what the GPU would. */
function memoryDevice() {
  const uploads: { label: string; bytes: number }[] = [];
  const buffer = (label: string, size: number) => {
    const data = new Uint8Array(size);
    return { label, size, data, destroyed: false, getMappedRange: () => data.buffer, unmap() {}, destroy() { this.destroyed = true; } };
  };
  const device = {
    createBuffer: (d: { label: string; size: number }) => buffer(d.label, d.size),
    createBindGroup: (d: { label: string; entries: unknown[] }) => ({ label: d.label, entries: d.entries }),
    queue: {
      writeBuffer(b: { label: string; data: Uint8Array }, offset: number, src: ArrayBuffer | ArrayBufferView, srcOffset = 0, size?: number) {
        const bytes = src instanceof ArrayBuffer ? new Uint8Array(src, srcOffset, size) : new Uint8Array(src.buffer, src.byteOffset + srcOffset, size);
        b.data.set(bytes, offset);
        uploads.push({ label: b.label, bytes: bytes.byteLength });
      },
    },
  };
  return { device: device as unknown as GPUDevice, uploads };
}

const words = (b: GPUBuffer): Uint32Array => new Uint32Array((b as unknown as { data: Uint8Array }).data.buffer);

/** WGSL's unpack2x16snorm. */
function unpack2x16snorm(w: number): [number, number] {
  const lo = (w << 16) >> 16, hi = w >> 16;
  return [Math.max(lo / 32767, -1), Math.max(hi / 32767, -1)];
}

/** shaders/morph.wgsl.ts morphVertex, line for line, with u32 arithmetic. */
function morphVertex(blocks: Uint32Array, deltas: Uint32Array, b: number, vi: number, p: number[], n: number[]): { p: number[]; n: number[] } {
  const f = new Float32Array(blocks.buffer);
  const h = [blocks[b * 4], blocks[b * 4 + 1], blocks[b * 4 + 2], blocks[b * 4 + 3]];
  const at = (h[1] + Math.imul(vi, h[3])) >>> 0;
  const mp = [...p], mn = [...n];
  for (let k = 0; k < h[0]; k++) {
    const e = (b + 1 + k) * 4;
    const i = (at + Math.imul(blocks[e], h[2])) >>> 0;
    const a = unpack2x16snorm(deltas[i]), c = unpack2x16snorm(deltas[i + 1]);
    const d = [a[0], a[1], c[0]];
    for (let x = 0; x < 3; x++) mp[x] += d[x] * f[e + 1];
    if (h[3] >= 3) {
      const g = unpack2x16snorm(deltas[i + 2]);
      const dn = [c[1], g[0], g[1]];
      for (let x = 0; x < 3; x++) mn[x] += dn[x] * f[e + 2];
    }
  }
  return { p: mp, n: mn };
}

const norm = (v: number[]): number[] => { const l = Math.hypot(v[0], v[1], v[2]); return v.map((x) => x / l); };

/** What a scene build does for a mesh with morph targets: the variant of `v`'s word with the morph bit, numbered by the engine's table. */
const morphTwin = (forward: ForwardPipelines, v: number): number =>
  featureIndex(forward.features, variantWord(forward.features, v) | FEATURE_MORPH, 'm') * BASE_VARIANTS + baseVariant(v);
const isMorph = (forward: ForwardPipelines, v: number): boolean => (variantWord(forward.features, v) & FEATURE_MORPH) !== 0;

function quadMesh(name: string, x = 0): MeshDesc {
  const vertices = new Uint8Array(4 * 24);
  const dv = new DataView(vertices.buffer);
  [[0, 0], [1, 0], [1, 1], [0, 1]].forEach(([u, v], k) => {
    dv.setUint16(k * 24, u * 65535, true);
    dv.setUint16(k * 24 + 2, v * 65535, true);
    dv.setUint16(k * 24 + 6, 65535, true);
    dv.setInt16(k * 24 + 12, 32767, true);
  });
  return {
    name, layout: 'static', vertexCount: 4, vertices, indices: new Uint8Array(new Uint16Array([0, 1, 2, 0, 2, 3]).buffer), indexFormat: 'uint16',
    aabbMin: [x, 0, 0], aabbMax: [x + 1, 1, 0], uvMin: [0, 0], uvMax: [1, 1], submeshes: [{ firstIndex: 0, indexCount: 6, material: 0 }],
  };
}

/**
 * A 4×4-vertex patch on a node turned 90° about x, scaled by 2 and moved, with two targets of position and normal
 * deltas (the base normal is +y in mesh space). Returns the pack's mesh, and the file's vertices and deltas in
 * model space, for comparison.
 */
async function morphedPatch(): Promise<{ mesh: MeshDesc; expect: (w: number[]) => { p: number[][]; n: number[][] } }> {
  const g = new GltfBuilder();
  const pos: number[] = [], nrm: number[] = [], d0: number[] = [], d1: number[] = [], n0: number[] = [], n1: number[] = [];
  const idx: number[] = [];
  for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) {
    pos.push(i * 0.5, 0, j * 0.5);
    nrm.push(0, 1, 0);
    d0.push(0.1 * i, 0.3 + 0.05 * j, -0.02 * i * j);
    d1.push(-0.04 * j, 0.2 * Math.sin(i), 0.07);
    n0.push(0.3 * (i - 1.5), 0, 0.1 * j);
    n1.push(0, -0.2, 0.25 * (j - 1.5));
  }
  for (let j = 0; j < 3; j++) for (let i = 0; i < 3; i++) {
    const a = j * 4 + i, b = a + 1, c = a + 4, d = c + 1;
    idx.push(a, c, b, b, c, d);
  }
  const prim = {
    attributes: { POSITION: g.accessor(pos, 'VEC3', { minMax: true }), NORMAL: g.accessor(nrm, 'VEC3') },
    indices: g.accessor(idx, 'SCALAR', { componentType: 5123 }),
    targets: [
      { POSITION: g.accessor(d0, 'VEC3'), NORMAL: g.accessor(n0, 'VEC3') },
      { POSITION: g.accessor(d1, 'VEC3'), NORMAL: g.accessor(n1, 'VEC3') },
    ],
  };
  const s = Math.SQRT1_2;
  g.scene([g.node({ mesh: g.mesh({ name: 'patch', primitives: [prim], weights: [0, 0] }), rotation: [s, 0, 0, s], scale: [2, 2, 2], translation: [1, 2, 3] })]);
  const r = buildPack([{ file: 'patch.glb', bytes: g.glb() }], { codecs: nodeCodecs });
  const pack = await openPack(r.bytes);
  const content = await pack.content();
  // Model space: rotate 90° about x ((x, y, z) → (x, −z, y)), scale 2, move.
  const place = (v: number[], k: number): number[] => [v[k], -v[k + 2], v[k + 1]];
  const expect = (w: number[]) => {
    const p: number[][] = [], n: number[][] = [];
    for (let v = 0; v < 16; v++) {
      const k = v * 3;
      const q = [0, 1, 2].map((c) => pos[k + c] + w[0] * d0[k + c] + w[1] * d1[k + c]);
      const m = [0, 1, 2].map((c) => nrm[k + c] + w[0] * n0[k + c] + w[1] * n1[k + c]);
      p.push(place(q, 0).map((x, c) => 2 * x + [1, 2, 3][c]));
      n.push(norm(place(m, 0)));
    }
    return { p, n };
  };
  return { mesh: content.meshes[0], expect };
}

test('shader texts: each morph module is its base text with one piece appended, and no other module knows it', () => {
  assert.equal(forwardMorphWgsl(false), forwardExtendedWgsl(false) + FORWARD_MORPH_PIECE);
  assert.equal(forwardMorphWgsl(true), forwardExtendedWgsl(true) + FORWARD_MORPH_PIECE);
  assert.equal(shadowDepthMorphWgsl, shadowDepthWgsl + SHADOW_MORPH_PIECE_TEXT);
  for (const text of [forwardWgsl, forwardPlacedWgsl(), forwardExtendedWgsl(false), forwardExtendedWgsl(true), shadowDepthWgsl, shadowTileWgsl]) {
    assert.ok(!/morph/i.test(text), 'a module without morph targets mentions none');
  }
  for (const entry of ['fn vs_static_morph(', 'fn vs_skinned_morph(', 'fn morphVertex(', '@group(2) @binding(4) var<storage, read> morphDeltas', '@group(2) @binding(5) var<storage, read> morphBlocks']) {
    assert.ok(FORWARD_MORPH_PIECE.includes(entry), entry);
  }
  for (const entry of ['fn vs_depth_static_morph(', 'fn vs_depth_skinned_morph(', 'fn morphPosition(']) assert.ok(SHADOW_MORPH_PIECE_TEXT.includes(entry), entry);
  // Morph first, then skin (glTF): the skinned entry moves the bind-space vertex before the joint rows apply.
  const skinned = FORWARD_MORPH_PIECE.slice(FORWARD_MORPH_PIECE.indexOf('fn vs_skinned_morph('));
  assert.ok(skinned.indexOf('morphVertex(') < skinned.indexOf('let bind = vec4f(m.position'));
  // The default draw group keeps its four bindings; the morph group adds two.
  assert.equal(DRAW_GROUP.length, 4);
  assert.deepEqual(MORPH_DRAW_GROUP.map((d) => d.binding), [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(MORPH_WORDS, PACK_MORPH_WORDS);
  assert.deepEqual(MESH_MORPH_WORDS, PACK_MORPH_WORDS);
});

function recordingCache() {
  const modules: string[] = [];
  const layouts: string[] = [];
  const pipelines = new Map<string, GPURenderPipelineDescriptor>();
  const device = {
    createShaderModule: (d: { label: string }) => { modules.push(d.label); return { label: d.label, getCompilationInfo: () => Promise.resolve({ messages: [] }) }; },
    createBindGroupLayout: (d: { label: string }) => { layouts.push(d.label); return { label: d.label }; },
    createPipelineLayout: (d: { label: string }) => { layouts.push(d.label); return { label: d.label }; },
    createRenderPipelineAsync: (d: GPURenderPipelineDescriptor) => { pipelines.set(d.label as string, d); return Promise.resolve({ label: d.label }); },
  };
  return { cache: createPipelineCache(device as unknown as GPUDevice), modules, layouts, pipelines };
}

test('pipelines: the morph module, group 2 layout and depth pipelines are made only when a morph variant is asked for', async () => {
  const { cache, modules, layouts, pipelines } = recordingCache();
  const forward = createForwardPipelines(cache, 'rgba16float', 4);
  const shadows = await createShadowPipelines(cache, forward);
  await ensureForwardVariants(forward, [pipelineVariant(LAYOUT_STATIC, ALPHA_OPAQUE, 0, TEX_ALL, 1)]);
  assert.deepEqual(modules, [START, 'shadow.depth', 'shadow.tile', 'forward.extended']);
  assert.ok(!layouts.some((l) => /morph/.test(l)));
  assert.equal(forward.morphDrawLayout, null);
  assert.equal(pipelines.size, 5 + 1); // the shadow set and the variant asked for: the engine compiles no base variant
  // Depth pipelines for exactly the variants that existed before; both arrays hold every 16-bit number from the start.
  assert.equal(tablePipelines(shadows.depth).length, PIPELINE_VARIANTS);
  assert.ok(tablePages(shadows.depth) < 64 && tablePages(forward.pipelines) < 32, 'paged tables, not 65 536-slot arrays');
  assert.equal(forward.features.next, FEATURE_INDEX_FIRST);

  const staticMorph = morphTwin(forward, pipelineVariant(LAYOUT_STATIC, ALPHA_OPAQUE, 0, TEX_DEFAULT));
  const skinnedMorph = morphTwin(forward, pipelineVariant(LAYOUT_SKINNED, ALPHA_MASK, 1, TEX_ALL | UVX_NORMAL, 1));
  assert.ok(isMorph(forward, staticMorph));
  assert.equal(shadows.depth.get(staticMorph), undefined);
  await ensureForwardVariants(forward, [staticMorph, skinnedMorph]);
  // Before the morph depth pipelines exist, nothing is filled for the morph words; after, both are.
  fillShadowDepth(shadows);
  assert.equal(shadows.depth.get(staticMorph), undefined);
  await ensureShadowMorph(shadows);
  fillShadowDepth(shadows);
  assert.deepEqual(modules.slice(4).sort(), ['forward.morph', 'forward.placed.morph', 'shadow.depth.morph']);
  assert.ok(layouts.includes('forward.draw.morph') && layouts.includes('forward.morph') && layouts.includes('shadow.depth.morph'));
  const label = (v: number): string => (forward.pipelines.get(v) as unknown as { label: string }).label;
  const a = pipelines.get(label(staticMorph))!, b = pipelines.get(label(skinnedMorph))!;
  assert.ok(a.label!.endsWith('.morph') && b.label!.endsWith('.vc.morph'));
  assert.equal((a.layout as unknown as { label: string }).label, 'forward.morph');
  assert.equal(a.vertex.entryPoint, 'vs_static_morph');
  assert.equal(b.vertex.entryPoint, 'vs_skinned_morph');
  assert.deepEqual(a.vertex.constants, { VERTEX_COLOR: 0 });
  assert.deepEqual(b.vertex.constants, { VERTEX_COLOR: 1 });
  assert.equal(b.fragment!.entryPoint, 'fs_mask');
  assert.deepEqual(a.fragment!.constants, { MAP_BASE: 1, MAP_NORMAL: 1, MAP_ORM: 1, MAP_EMISSIVE: 0, UNLIT: 0 });
  // Four more depth pipelines, morph variants only.
  const depth = [...pipelines.keys()].filter((k) => k.startsWith('shadow.depth') && k.endsWith('.morph'));
  assert.deepEqual(depth.sort(), ['shadow.depth.skinned.mask.morph', 'shadow.depth.skinned.opaque.morph', 'shadow.depth.static.mask.morph', 'shadow.depth.static.opaque.morph']);
  assert.equal(pipelines.get('shadow.depth.skinned.mask.morph')!.vertex.entryPoint, 'vs_depth_skinned_morph');
  assert.equal((shadows.depth.get(skinnedMorph) as unknown as { label: string }).label, 'shadow.depth.skinned.mask.morph');
  assert.equal((shadows.depth.get(staticMorph) as unknown as { label: string }).label, 'shadow.depth.static.opaque.morph');
  // Two words numbered: 24 morph variants have a depth pipeline, the four new ones.
  assert.equal(tablePipelines(shadows.depth).length, PIPELINE_VARIANTS + 2 * BASE_VARIANTS);
});

test('variants of a scene: content without morph targets asks for what it did before; morph variants only for meshes with targets', async () => {
  const { mesh } = await morphedPatch();
  const material = { name: 'm' };
  const plain: SceneContent = { meshes: [quadMesh('q')], textures: [], materials: [material], statics: [], lights: [] };
  const { cache } = recordingCache();
  const forward = createForwardPipelines(cache, 'rgba16float', 4);
  assert.deepEqual([...forwardVariantsFor(plain, forward)], [pipelineVariant(LAYOUT_STATIC, ALPHA_OPAQUE, 0, 0)]);
  assert.equal(forward.features.next, FEATURE_INDEX_FIRST);
  assert.throws(() => forwardVariantsFor({ ...plain, meshes: [mesh] }), /needs the forward pipelines/);
  const both = forwardVariantsFor({ ...plain, meshes: [quadMesh('q'), mesh] }, forward);
  const plainVariant = pipelineVariant(LAYOUT_STATIC, ALPHA_OPAQUE, 0, 0);
  // The morph word is the first the table numbers: index FEATURE_INDEX_FIRST.
  assert.deepEqual([...both].sort((x, y) => x - y), [plainVariant, FEATURE_INDEX_FIRST * BASE_VARIANTS + plainVariant]);
  assert.equal(variantWord(forward.features, FEATURE_INDEX_FIRST * BASE_VARIANTS), FEATURE_MORPH);
  // Never merged, so the morph variants draw it from its own vertices.
  const merged = mergeStatics({ meshes: [quadMesh('q'), mesh], statics: [{ mesh: 0, position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: 1 }, { mesh: 1, position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: 1 }], mergeableMaterial: () => true });
  assert.deepEqual(merged.instanced, [1]);
});

test('the vertex shader\'s morph loop, run on the bytes the GPU is given, puts packed vertices where the file\'s targets do', async () => {
  const { mesh, expect } = await morphedPatch();
  assert.ok(mesh.morph);
  assert.equal(mesh.morph.targetCount, 2);
  const { device } = memoryDevice();
  const mem = createMemory();
  // A mesh of the same layout first: the morphed one's vertices start after its 4.
  const meshes = [quadMesh('first'), mesh];
  const arena = createMeshArena(device, mem, meshes, 1);
  assert.equal(arena.firstVertex[1], 4);
  const mm = createMorphMeshes(device, mem, meshes, arena)!;
  assert.equal(mm.targets[0], 0);
  assert.equal(mm.targets[1], 2);
  const deltas = words(mm.buffer);
  const range = [0, 1, 2].map((c) => mesh.aabbMax[c] - mesh.aabbMin[c]);
  const grid = Math.max(...range) / 65535;
  for (const w of [[0, 0], [1, 0], [0, 1], [0.3, 0.8], [1.5, -0.5]]) {
    const blocks = createStaticMorphBlocks(device, mem, mm, [1], [w]);
    const b = blocks.header[0];
    assert.equal(b, 1);
    const block = words(blocks.buffer);
    // Only targets with a weight not 0 are listed.
    assert.equal(block[b * 4], w.filter((x) => x !== 0).length);
    const want = expect(w);
    const dv = new DataView(mesh.vertices.buffer, mesh.vertices.byteOffset);
    const oct = [0, 0, 0];
    let worstP = 0, worstN = 0;
    for (let v = 0; v < mesh.vertexCount; v++) {
      const base = [0, 1, 2].map((c) => mesh.aabbMin[c] + range[c] * (dv.getUint16(v * 24 + c * 2, true) / 65535));
      octDecodeSnorm16(dv.getInt16(v * 24 + 8, true), dv.getInt16(v * 24 + 10, true), oct);
      const got = morphVertex(block, deltas, b, arena.firstVertex[1] + v, base, oct);
      // The file vertex this packed one came from: the one whose rest position it holds.
      const rest = expect([0, 0]).p;
      let src = 0, best = Infinity;
      for (let s = 0; s < 16; s++) { const d = Math.hypot(...rest[s].map((x, c) => x - base[c])); if (d < best) { best = d; src = s; } }
      worstP = Math.max(worstP, Math.hypot(...got.p.map((x, c) => x - want.p[src][c])));
      const gn = norm(got.n);
      worstN = Math.max(worstN, Math.acos(Math.min(1, gn.reduce((a, x, c) => a + x * want.n[src][c], 0))));
    }
    // Position: half a step of the 16-bit position grid per axis, and of each delta's snorm16 grid.
    const deltaGrid = [0, 1].reduce((a, t) => a + Math.abs(w[t]) * mm.scales[(mm.firstTarget[1] + t) * 3] / 32767, 0);
    assert.ok(worstP <= Math.sqrt(3) * (grid / 2 + deltaGrid) + 1e-6, `weights ${w}: ${worstP}`);
    // Normal: the octahedral base and the snorm16 deltas, well under a tenth of a degree.
    assert.ok(worstN < 2e-3, `weights ${w}: normal off by ${worstN} rad`);
  }
});

test('blocks: the header and the active targets, weights already multiplied by the delta scales', () => {
  const mm = {
    targets: Uint32Array.of(0, 3), base: Uint32Array.of(0, 0xfffffff0), stride: Uint32Array.of(0, 30), words: Uint32Array.of(0, 3),
    firstTarget: Uint32Array.of(0, 0), scales: Float32Array.of(2, 0.5, 0, 4, 1, 0, 8, 0.25, 0), defaults: Float32Array.of(0, 0, 0), maxTargets: 3,
  } as unknown as Parameters<typeof writeMorphBlock>[0];
  const u32 = new Uint32Array(5 * 4), f32 = new Float32Array(u32.buffer);
  assert.equal(writeMorphBlock(mm, 1, u32, f32, 1, [0.5, 0, -1], 0), 3);
  assert.deepEqual([...u32.subarray(4, 8)], [2, 0xfffffff0, 30, 3]);
  assert.deepEqual([u32[8], f32[9], f32[10]], [0, 1, 0.25]);
  assert.deepEqual([u32[12], f32[13], f32[14]], [2, -8, -0.25]);
  // NaN counts as no weight, like 0.
  assert.equal(writeMorphBlock(mm, 1, u32, f32, 1, [NaN, 0, 0], 0), 1);
  assert.equal(u32[4], 0);
});

test('dynamic instances: a block per slot, kept through reuse; weights uploaded only when one changed; casters refresh their views', async () => {
  // What a scene with morph targets awaits before it builds (morph-load.ts): the set's blocks need morph.ts loaded.
  await loadMorph();
  const { mesh } = await morphedPatch();
  const { device, uploads } = memoryDevice();
  const mem = createMemory();
  // Two full windows and four vertices before the morph. Reusing the slot must clear only the lightmap.
  const vertexCount = 2 * 65536 + 4;
  const meshes = [
    { ...quadMesh('first'), vertexCount, vertices: new Uint8Array(vertexCount * 24), submeshes: [{ firstIndex: 0, indexCount: 6, material: 0 }] },
    { ...mesh, submeshes: mesh.submeshes.map((s) => ({ ...s, material: 0 })) },
  ];
  const arena = createMeshArena(device, mem, meshes, 5);
  const mm = createMorphMeshes(device, mem, meshes, arena)!;
  const layout = {} as GPUBindGroupLayout;
  const forward = createForwardPipelines(recordingCache().cache, 'rgba16float', 4);
  const set = createDynamicSet(device, mem, layout, device.createBuffer({ label: 'joints', size: 64, usage: 0 }), 4, 4, undefined, forward.features);
  assert.equal(set.morph, null);
  // What the scene build does: the word of every material on every kind of geometry its content has is numbered.
  const twin = morphTwin(forward, pipelineVariant(LAYOUT_STATIC, ALPHA_OPAQUE, 0, 0));
  enableDynamicMorph(set, mm, layout);
  set.trackMoves = true;
  const materials = fakeMaterials();
  const planes = frustum(30);
  const plain = spawnDynamic(set, arena, materials, 0);
  const a = spawnDynamic(set, arena, materials, 1);
  const b = spawnDynamic(set, arena, materials, 1, { morphWeights: [0.25, 0] });
  const morphUploads = () => uploads.filter((u) => u.label === 'dynamic morph blocks').map((u) => u.bytes);
  const recordWord = (slot: number) => set.recordsU32[set.firstItem[slot] * INSTANCE_FLOATS + I_POS_SCALE + 3];
  prepareDynamic(set, arena, planes, 0, 0, 30);
  // The plain mesh's record reads no block and draws with its usual variant; the morphed ones name theirs.
  assert.equal(recordWord(plain), 0);
  assert.ok(!isMorph(forward, set.itemVariant[set.firstItem[plain]]));
  assert.equal(set.itemVariant[set.firstItem[plain]], pipelineVariant(LAYOUT_STATIC, ALPHA_OPAQUE, 0, 0));
  const morph = set.morph!;
  assert.equal(recordWord(a), morph.blockOf[a]);
  assert.equal(recordWord(b), morph.blockOf[b]);
  assert.ok(morph.blockOf[a] > 0 && morph.blockOf[b] > morph.blockOf[a]);
  assert.equal(set.itemVariant[set.firstItem[a]], twin);
  // Mesh defaults (0, 0): a header alone; b's one active target: header and one entry.
  assert.deepEqual(morphUploads(), [16, 32]);
  const gpu = words(set.stores.morph!.store.buffer), gf = new Float32Array(gpu.buffer);
  const hb = morph.blockOf[b];
  assert.deepEqual([gpu[hb * 4], gpu[hb * 4 + 1], gpu[hb * 4 + 2], gpu[hb * 4 + 3]], [1, mm.base[1], mm.stride[1], mm.words[1]]);
  assert.equal(gpu[(hb + 1) * 4], 0);
  assert.equal(gf[(hb + 1) * 4 + 1], Math.fround(0.25 * mm.scales[mm.firstTarget[1] * 3]));
  // Nothing changes: nothing is uploaded, nothing counts as moved.
  uploads.length = 0;
  setDynamicMorphWeights(set, b, [0.25, 0], 0);
  setDynamicMorphWeights(set, a, Float32Array.of(9, 0, 0), 1);
  prepareDynamic(set, arena, planes, 0, 0, 30);
  assert.deepEqual(morphUploads(), []);
  assert.equal(set.moved[a] + set.moved[b], 0);
  // One weight changes: that block alone goes up, and the caster counts as changed for the shadow views.
  setDynamicMorphWeights(set, a, [0.5, 0.75], 0);
  prepareDynamic(set, arena, planes, 0, 0, 30);
  assert.deepEqual(morphUploads(), [48]);
  assert.equal(set.moved[a], 1);
  assert.equal(set.moved[b], 0);
  // A mesh without targets ignores weights.
  uploads.length = 0;
  setDynamicMorphWeights(set, plain, [1, 1], 0);
  prepareDynamic(set, arena, planes, 0, 0, 30);
  assert.deepEqual(morphUploads(), []);
  // Despawned and spawned again: the slot keeps its block, nothing grows.
  const blockOfA = morph.blockOf[a], blocks = morph.blocks;
  const flags = (slot: number) => set.recordsU32[set.firstItem[slot] * INSTANCE_FLOATS + I_FLAGS];
  assert.equal(flags(a), 4);
  setDynamicLightmap(set, a, 255, 1, 1, 0, 0);
  assert.equal(flags(a), 0xff0005);
  despawnDynamic(set, set.handles[a]);
  releaseDynamic(set, arena, a);
  const again = spawnDynamic(set, arena, materials, 1);
  assert.equal(again, a);
  assert.equal(morph.blockOf[again], blockOfA);
  assert.equal(morph.blocks, blocks);
  prepareDynamic(set, arena, planes, 0, 0, 30);
  assert.equal(recordWord(again), blockOfA);
  assert.equal(flags(again), 4);
  // Back to the mesh's defaults (0, 0).
  assert.equal(gpu[blockOfA * 4], 0);
  assert.throws(() => spawnDynamic(set, arena, materials, 1, { morphWeights: [1] }), /1 morph weights for mesh 1, which has 2 targets/);
});

test('a scene with morph targets: statics drawn as instances with their weights, spawned ones animated, nothing compiled late; a scene without them makes none of it', async () => {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { tier: 'high' });
  const { mesh } = await morphedPatch();
  const material = { name: 'm' };
  const camera = engine.createCamera();
  lookAt(camera, 0, 4, 10, 0, 0, 0);
  const plainContent = {
    meshes: [quadMesh('q')], textures: [], materials: [material], statics: [{ mesh: 0, position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: 1 }],
    lights: [{ kind: 'spot', position: [0, 5, 2], direction: [0, -1, 0], color: [1, 1, 1], intensity: 10, range: 20, layer: 0, innerAngle: (Math.PI / 4) * 0.8, outerAngle: Math.PI / 4, castShadows: true }],
  } satisfies SceneContent;
  const plain = await engine.createScene(plainContent);
  engine.frame(plain, camera, 16);
  assert.equal(plain.internal.dynamic.morph, null);
  assert.equal(plain.internal.world.resources.morphDrawBindGroup, null);
  const plainPipelines = engine.stats.pipelines;
  plain.destroy();

  const content = {
    ...plainContent, meshes: [quadMesh('q'), mesh],
    statics: [
      ...plainContent.statics,
      { mesh: 1, position: [3, 0, 0], rotation: [0, 0, 0, 1], scale: 1, morphWeights: [1, 0] },
    ],
  } satisfies SceneContent;
  await assert.rejects(engine.createScene({ ...content, statics: [{ ...content.statics[0], morphWeights: [1] }] }), /static 0: morph weights given for mesh 0, which has no morph targets/);
  const scene = await engine.createScene(content);
  // The morphed mesh placed once is not merged; the quad is.
  assert.equal(scene.internal.world.mergedStatics, 1);
  assert.ok(scene.internal.world.resources.morphDrawBindGroup !== null);
  // The chunk holds the shape the weights can give the mesh, not only its rest box.
  const box = scene.internal.world.chunkAabb;
  const hi = Math.max(...Array.from({ length: scene.internal.world.chunkCount }, (_, k) => box[k * 6 + 4]));
  const lo = Math.min(...Array.from({ length: scene.internal.world.chunkCount }, (_, k) => box[k * 6 + 1]));
  assert.ok(mesh.boundsMax![1] > mesh.aabbMax[1] || mesh.boundsMin![1] < mesh.aabbMin[1], 'the targets take the patch out of its rest box');
  assert.ok(hi >= mesh.boundsMax![1] - 1e-6 && lo <= mesh.boundsMin![1] + 1e-6);
  const h = scene.add(1, { morphWeights: [0.2, 0.4] });
  h.position.set(-3, 0, 0);
  engine.frame(scene, camera, 32);
  for (let f = 0; f < 3; f++) {
    h.setMorphWeights([0.5 * f, 0.1]);
    engine.frame(scene, camera, 48 + f * 16);
  }
  // More morphed instances than the first blocks hold, spawned between frames under the shadowed light: the
  // blocks grow, and the forward and shadow bind groups are made again on the new buffer before anything draws.
  const morph = scene.internal.dynamic.morph!;
  const store = scene.internal.dynamic.stores.morph!.store;
  const first = store.buffer;
  const many: (typeof h)[] = [];
  for (let i = 0; i < 24; i++) {
    many.push(scene.add(1, { morphWeights: [i / 24, 1 - i / 24] }));
    many[i].position.set((i % 6) - 3, 0, -1 - Math.floor(i / 6));
  }
  assert.ok(morph.capacity > 16 && store.buffer !== first);
  for (let f = 0; f < 3; f++) {
    for (const m of many) m.setMorphWeights([0.1 * f, 0.5]);
    engine.frame(scene, camera, 100 + f * 16);
  }
  assert.ok(scene.internal.shadows.draws > 0);
  assert.ok(engine.stats.pipelines > plainPipelines);
  assert.equal(engine.stats.lateCompiles, 0);
  assert.equal(engine.stats.gpuErrors, 0);
  assert.deepEqual(fake.misuse, []);
  scene.destroy();
  engine.destroy();
  fake.restore();
});

test('morph variant numbers: the morph bit of the feature word, numbered by the engine-wide table; no other variant number changes and none passes 16 bits', () => {
  const forward = createForwardPipelines(recordingCache().cache, 'rgba16float', 4);
  // Every variant of today's fields, the five specular states included (5 × 6 144), is its own index's.
  assert.equal(PIPELINE_VARIANTS, 30720);
  assert.equal(FEATURE_INDEX_FIRST, SPECULAR_STATES * 2 * TEXTURE_SETS);
  assert.equal(FEATURE_MORPH, 1 << 25);
  const seen = new Set<number>();
  for (let colors = 0; colors < 2; colors++) for (let tex = 0; tex < TEXTURE_SETS; tex += 37) {
    for (let layout = 0; layout < 2; layout++) for (let alpha = ALPHA_OPAQUE; alpha <= ALPHA_BLEND; alpha++) for (let ds = 0; ds < 2; ds++) {
      const v = pipelineVariant(layout, alpha, ds, tex, colors);
      // Unchanged by the morph targets: the product it always was.
      assert.equal(v, (colors * TEXTURE_SETS + tex) * BASE_VARIANTS + layout * 6 + alpha * 2 + ds);
      assert.ok(!isMorph(forward, v));
      const m = morphTwin(forward, v);
      assert.ok(m >= PIPELINE_VARIANTS && m < CUSTOM_VARIANT_FIRST);
      assert.ok(isMorph(forward, m));
      assert.equal(baseVariant(m), baseVariant(v));
      assert.equal(variantWord(forward.features, m), variantWord(forward.features, v) | FEATURE_MORPH);
      assert.equal(featureIndexOf(forward.features, variantWord(forward.features, m)) * BASE_VARIANTS + baseVariant(m), m);
      assert.equal(morphTwin(forward, v), m, 'a word keeps its number');
      seen.add(m);
    }
  }
  // Base variants of one word share an index: 12 numbers per word.
  assert.equal(seen.size, (forward.features.next - FEATURE_INDEX_FIRST) * BASE_VARIANTS);
});

test('a mesh an edit appended or replaced has no morph targets: a spawn with it takes no block', () => {
  const targets = Uint32Array.of(2);
  const dm = { meshes: { targets }, blockOf: new Uint32Array(4), blocks: 0, capacity: 4 } as unknown as DynamicMorph;
  // Past the table made with the scene: a mesh an edit appended.
  initMorph(dm, 0, 1, undefined);
  assert.equal(dm.blocks, 0);
  forgetMesh({ meshBucket: new Int32Array(1), morph: dm } as unknown as DynamicSet, 0);
  assert.equal(targets[0], 0, 'the replaced mesh keeps no targets');
  initMorph(dm, 0, 0, undefined);
  assert.equal(dm.blocks, 0);
});
