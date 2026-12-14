// Morph targets on WebGL 2 (shaders/gl/morph.glsl.ts, src/render/gl/scene.ts createGlMorph): the deltas in an
// RGBA32UI table as the pack stores them, the dynamic set's blocks (morph.ts) in another that grows with them, the
// morph programs (forward and shadow depth) keyed apart, their tables bound for both passes, and the base vertex
// given per geometry so gl_VertexID + baseVertex is WebGPU's vertex_index. Every static is a dynamic instance here,
// so a static's weights fill its block as a spawned instance's do.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openPack } from '../../src/asset/pack-reader.ts';
import { EngineError } from '../../src/core/assert.ts';
import { createEngine, lookAt, type MeshDesc, type SceneContent } from '../../src/engine.ts';
import { InstanceStruct, I_POS_SCALE } from '../../src/render/instance-layout.ts';
import { FEATURE_MORPH } from '../../src/render/materials.ts';
import { depthKey, forwardKey, optionsOf } from '../../src/render/gl/programs.ts';
import type { GlRenderScene } from '../../src/render/gl/scene.ts';
import { forwardVertexGlsl, UNIT_MORPH_BLOCKS, UNIT_MORPH_DELTAS } from '../../shaders/gl/forward.glsl.ts';
import { shadowDepthVertexGlsl } from '../../shaders/gl/shadow.glsl.ts';
import { buildPack } from '../../tools/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { GltfBuilder } from '../pack/fixtures.ts';
import { createFakeGl, FakeCanvas, type FakeGl } from '../gpu/fake-gl.ts';

/** A 4×4-vertex patch with two targets of position and normal deltas, through the packer. */
async function morphedPatch(): Promise<MeshDesc> {
  const g = new GltfBuilder();
  const pos: number[] = [], nrm: number[] = [], d0: number[] = [], d1: number[] = [], n0: number[] = [], n1: number[] = [], idx: number[] = [];
  for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) {
    pos.push(i * 0.5, 0, j * 0.5); nrm.push(0, 1, 0);
    d0.push(0.1 * i, 0.3, 0); d1.push(0, 0.2 * Math.sin(i), 0.07);
    n0.push(0.3, 0, 0); n1.push(0, -0.2, 0.25);
  }
  for (let j = 0; j < 3; j++) for (let i = 0; i < 3; i++) { const a = j * 4 + i; idx.push(a, a + 4, a + 1, a + 1, a + 4, a + 5); }
  const prim = {
    attributes: { POSITION: g.accessor(pos, 'VEC3', { minMax: true }), NORMAL: g.accessor(nrm, 'VEC3') },
    indices: g.accessor(idx, 'SCALAR', { componentType: 5123 }),
    targets: [{ POSITION: g.accessor(d0, 'VEC3'), NORMAL: g.accessor(n0, 'VEC3') }, { POSITION: g.accessor(d1, 'VEC3'), NORMAL: g.accessor(n1, 'VEC3') }],
  };
  g.scene([g.node({ mesh: g.mesh({ name: 'patch', primitives: [prim], weights: [0, 0] }) })]);
  const pack = await openPack(buildPack([{ file: 'patch.glb', bytes: g.glb() }], { codecs: nodeCodecs }).bytes);
  return (await pack.content()).meshes[0];
}

const content = (patch: MeshDesc): SceneContent => ({
  meshes: [patch],
  materials: [{ name: 'm' }],
  statics: [{ mesh: 0, position: [0, 0, 0], morphWeights: [1, 0] }],
  lights: [{ kind: 'spot', position: [0, 5, 2], direction: [0, -1, 0], intensity: 10, range: 20, innerAngle: 0.6, outerAngle: 0.78, castShadows: true }],
});

async function start(): Promise<{ fake: FakeGl; engine: Awaited<ReturnType<typeof createEngine>> }> {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60 });
  return { fake, engine };
}

test('webgl2 morph text: the vertex stages move the bind-space vertex before skinning, and read the block from the record\'s raw word', () => {
  const o = optionsOf(FEATURE_MORPH, 1, 0);
  assert.equal(o.morph, true);
  assert.notEqual(forwardKey(o), forwardKey(optionsOf(0, 1, 0)), 'a program of its own');
  assert.notEqual(depthKey({ skinned: true, stretch: false, mask: false, morph: true }), depthKey({ skinned: true, stretch: false, mask: false, morph: false }));
  const vertex = forwardVertexGlsl(o, '');
  // Morph first, then the joint blend (glTF order), as vs_skinned_morph.
  assert.ok(vertex.indexOf('morphVertex(f, morphVertexIndex(), local, n, t);') < vertex.indexOf('skinRows(f, a_joints, a_weights, r0, r1, r2);'));
  assert.match(vertex, /#define MORPH/);
  assert.match(vertex, /uniform int baseVertex;/);
  // posScale.w: the record's texel and component, not the float field (a small integer is a denormal float).
  const word = I_POS_SCALE + 3;
  assert.ok(vertex.includes(`tableCoord(record * ${InstanceStruct.size / 16}u + ${word >> 2}u), 0).${'xyzw'[word & 3]}`));
  const depth = shadowDepthVertexGlsl({ skinned: false, stretch: false, mask: false, morph: true }, '');
  assert.ok(depth.includes('local = morphPosition(f, morphVertexIndex(), local);'));
  assert.ok(!forwardVertexGlsl(optionsOf(0, 0, 0), '').includes('#define MORPH'), 'a program without morph leaves it out');
});

test('webgl2 morph: the deltas and blocks tables, the morph programs, both passes binding the tables and the base vertex per geometry', async () => {
  const { fake, engine } = await start();
  const gl = fake.gl;
  const patch = await morphedPatch();
  // A plain scene makes none of it.
  const plain = await engine.createScene({ meshes: [{ ...patch, morph: undefined }], materials: [{ name: 'm' }], statics: [{ mesh: 0 }] });
  assert.equal((plain.internal as unknown as GlRenderScene).morph, null);
  assert.equal(plain.internal.dynamic.morph, null);
  plain.destroy();

  await assert.rejects(engine.createScene({ ...content(patch), statics: [{ mesh: 0, morphWeights: [1, NaN] }] }),
    (e: unknown) => e instanceof EngineError && /static 0: morph weight 1 is NaN/.test(e.message));
  const scene = await engine.createScene(content(patch));
  const morph = (scene.internal as unknown as GlRenderScene).morph!;
  assert.ok(morph !== null);
  // The deltas as the pack stores them: every word, four to a texel.
  const deltaWrite = fake.named('texSubImage2D').find(c => (c[9] as Uint32Array | undefined)?.length === morph.deltas.capacity * 4 || false)
    ?? fake.named('texSubImage2D').find(c => c[7] === gl.RGBA_INTEGER);
  assert.ok(deltaWrite);
  // The static's block holds its weights: header (1 active target) then the entry of target 0.
  const dm = scene.internal.dynamic.morph!;
  const slot = 1, b = dm.blockOf[slot];
  assert.ok(b > 0);
  assert.equal(dm.data[b * 4], 1, 'one active target');
  assert.equal(dm.data[(b + 1) * 4], 0, 'target 0');

  const camera = engine.createCamera();
  lookAt(camera, 0, 4, 10, 0, 0, 0);
  fake.calls.length = 0;
  engine.frame(scene, camera, 0);
  const calls = fake.calls;
  const bound = (unit: number) => calls.some((c, i) => c[0] === 'activeTexture' && c[1] === gl.TEXTURE0 + unit
    && calls[i + 1]?.[0] === 'bindTexture' && (calls[i + 1][2] === morph.deltas.texture.handle || calls[i + 1][2] === morph.blocks.texture.handle));
  assert.ok(bound(UNIT_MORPH_DELTAS) && bound(UNIT_MORPH_BLOCKS), 'the tables on their units');
  // The base vertex, given to the morph programs (forward and shadow depth) before their draws.
  const bases = calls.filter(c => c[0] === 'uniform1i' && (c[1] as { uniform: string }).uniform === 'baseVertex');
  assert.ok(bases.length >= 2, 'forward and depth');
  assert.ok(bases.every(c => c[2] === scene.internal.arena.geometry.baseVertex[0]));

  // A changed weight rewrites the block and uploads its texels; the same weights upload nothing.
  const h = scene.spawn(0, { morphWeights: [0, 0.5] });
  engine.frame(scene, camera, 16);
  fake.calls.length = 0;
  scene.setMorphWeights(h, [0, 0.5]);
  engine.frame(scene, camera, 32);
  const blockWrites = () => fake.calls.filter(c => c[0] === 'texSubImage2D' && c[7] === gl.RGBA_INTEGER).length;
  const quiet = blockWrites();
  fake.calls.length = 0;
  scene.setMorphWeights(h, [0.25, 0.5]);
  engine.frame(scene, camera, 48);
  assert.ok(blockWrites() > quiet, 'the changed block is uploaded');

  // More morphed instances than the table's first rows hold (1 024 texels, 3 a block): it grows, keeping every block.
  const before = morph.blocks.generation;
  const many: number[] = [];
  for (let i = 0; i < 400; i++) many.push(scene.spawn(0, { morphWeights: [i / 400, 0] }));
  engine.frame(scene, camera, 64);
  assert.ok(morph.blocks.generation > before && morph.blocks.capacity >= (1 + dm.blocks * dm.blockSize));
  const grown = fake.calls.findLast(c => c[0] === 'texSubImage2D' && c[7] === gl.RGBA_INTEGER && c[2] === 0 && c[3] === 0 && c[4] === 0);
  assert.ok(grown, 'what was written is written again into the grown table');
  scene.destroy();
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
});

test('webgl2 temporal antialiasing: a moving morphed instance draws its velocity with the morph program, last frame\'s blocks copied first', async () => {
  const { fake, engine } = await start();
  engine.post.taa = true;
  const patch = await morphedPatch();
  const scene = await engine.createScene(content(patch));
  const movers = fake.named('shaderSource').map((c) => c[2] as string).filter((t) => t.includes('uniform MoversView') && t.includes('gl_Position'));
  assert.ok(movers.some((t) => t.includes('#define MORPH') && t.includes('uniform highp usampler2D prevBlocks')), 'the morph kind linked as the scene loads');
  assert.ok(!movers.some((t) => t.includes('#define STRETCH')), 'no stretch kind for a scene without stretched meshes');
  const h = scene.spawn(0, { morphWeights: [0.5, 0] });
  const camera = engine.createCamera();
  lookAt(camera, 1, 3, 4, 1, 0, 1);
  const frame = (x: number, t: number): { draws: number; blocksCopied: boolean; bases: number } => {
    fake.calls.length = 0;
    scene.setPosition(h, x, 0, 0);
    engine.frame(scene, camera, t);
    const calls = fake.calls, upload = calls.findIndex((c) => c[0] === 'texSubImage2D');
    // The copies before the upload: transforms, joints and, with morph targets, the blocks.
    const copies = calls.slice(0, upload < 0 ? calls.length : upload).filter((c) => c[0] === 'blitFramebuffer').length;
    return {
      draws: calls.filter((c) => c[0] === 'drawElementsInstanced').length,
      blocksCopied: copies === 3,
      bases: calls.filter((c) => c[0] === 'uniform1i' && (c[1] as { uniform: string }).uniform === 'baseVertex').length,
    };
  };
  frame(0, 16); frame(0.1, 32);
  const on = frame(0.2, 48);
  assert.ok(on.blocksCopied, 'last frame\'s blocks copied before this frame\'s upload');
  engine.post.taa = false;
  const off = frame(0.3, 64);
  assert.equal(on.draws, off.draws + 1, `the moving patch drawn again into the velocity: ${on.draws} against ${off.draws}`);
  assert.ok(on.bases > off.bases, 'the movers\' morph program given the base vertex');
  assert.equal(engine.stats.gpuErrors, 0);
  scene.destroy();
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
});
