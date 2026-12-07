// Glass on WebGL 2 (ARCHITECTURE §20; forward.glsl.ts GLASS, the GLSL of forward.wgsl.ts forwardGlassWgsl's exact
// text): its programs and their sampler budget, and a frame with glass in view under the fake context, which splits
// the main pass on its own, binds opaqueColor and the glass maps for part B and draws the glass between the capture
// and the blended items; rough glass fills opaqueColor's mip chain first. On a GPU (Apple M5, Chrome) the glass demo,
// smooth and rough, matches WebGPU's.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import { lookAt } from '../../src/scene/camera.ts';
import {
  FEATURE_DISPERSION, FEATURE_DISPLAY_COLOR, FEATURE_FOG, FEATURE_GLASS, FEATURE_SECONDARY_UV, FEATURE_SPECULAR_SHIFT, FEATURE_THICKNESS_MAP, FEATURE_TRANSMISSION_MAP, SPECULAR_BOTH_MAPS,
  TEX_ALL, UVX_ALL,
} from '../../src/render/materials.ts';
import { forwardKey, optionsOf } from '../../src/render/gl/programs.ts';
import {
  FORWARD_SAMPLERS, forwardFragmentGlsl, forwardVertexGlsl, FRAGMENT_SAMPLERS, UNIT_OPAQUE_COLOR, UNIT_THICKNESS, UNIT_TRANSMISSION,
} from '../../shaders/gl/forward.glsl.ts';
import { createFakeGl, FakeCanvas, type Call, type FakeGl } from '../gpu/fake-gl.ts';

/** The lines of a GLSL text its #if/#ifdef/#ifndef/#elif/#else/#endif keep, given the text's own #defines. */
function preprocess(text: string): string[] {
  const defined = new Set<string>(), values = new Map<string, string>();
  const kept: string[] = [];
  // Each open block: whether its branch is live, and whether a branch of it was taken.
  const stack: { live: boolean; taken: boolean; parent: boolean }[] = [];
  const live = () => stack.every(b => b.live);
  const evaluate = (cond: string): boolean => {
    const js = cond.replace(/defined\((\w+)\)/g, (_, n: string) => String(defined.has(n))).replace(/\b([A-Z_][A-Z0-9_]*)\b/g, (n: string) => values.get(n) ?? '0');
    return Boolean(new Function(`return (${js});`)());
  };
  for (const line of text.split('\n')) {
    const t = line.trim();
    let m: RegExpMatchArray | null;
    if ((m = t.match(/^#ifdef (\w+)/))) { const v = defined.has(m[1]); stack.push({ live: v, taken: v, parent: live() }); continue; }
    if ((m = t.match(/^#ifndef (\w+)/))) { const v = !defined.has(m[1]); stack.push({ live: v, taken: v, parent: live() }); continue; }
    if ((m = t.match(/^#if (.+)/))) { const v = evaluate(m[1]); stack.push({ live: v, taken: v, parent: live() }); continue; }
    if ((m = t.match(/^#elif (.+)/))) { const b = stack.at(-1)!; const v = !b.taken && evaluate(m[1]); b.live = v; b.taken ||= v; continue; }
    if (t.startsWith('#else')) { const b = stack.at(-1)!; b.live = !b.taken; b.taken = true; continue; }
    if (t.startsWith('#endif')) { stack.pop(); continue; }
    if (!live()) continue;
    if ((m = t.match(/^#define (\w+)(?: (.+))?/))) { defined.add(m[1]); if (m[2] !== undefined) values.set(m[1], m[2]); continue; }
    kept.push(line);
  }
  assert.equal(stack.length, 0, 'balanced blocks');
  return kept;
}

const samplersOf = (lines: string[]): string[] => lines.flatMap(l => l.match(/^uniform (?:highp |mediump |lowp )?u?sampler\w+ (\w+);/)?.[1] ?? []);

test('webgl2 glass programs: keys, the specular text, and at most FRAGMENT_SAMPLERS samplers in the fullest fragment stage', () => {
  const word = TEX_ALL | UVX_ALL | (SPECULAR_BOTH_MAPS << FEATURE_SPECULAR_SHIFT) | FEATURE_GLASS | FEATURE_TRANSMISSION_MAP | FEATURE_THICKNESS_MAP;
  const full = optionsOf(word | FEATURE_SECONDARY_UV, 0, 1, true);
  assert.deepEqual([full.glass, full.mapTransmission, full.mapThickness, full.specular], [true, true, true, true]);
  // Glass takes the specular text without the extension (forwardGlassWgsl adds MODULE_SPECULAR).
  assert.equal(optionsOf(FEATURE_GLASS, 0, 0).specular, true);
  const keys = new Set([0, FEATURE_GLASS, FEATURE_GLASS | FEATURE_TRANSMISSION_MAP, FEATURE_GLASS | FEATURE_THICKNESS_MAP].map(w => forwardKey(optionsOf(w, 0, 0))));
  assert.equal(keys.size, 4);
  const fragment = preprocess(forwardFragmentGlsl(full));
  const samplers = samplersOf(fragment);
  assert.equal(samplers.length, FRAGMENT_SAMPLERS, samplers.join(', '));
  assert.ok(FRAGMENT_SAMPLERS <= 16, 'WebGL 2 promises 16 fragment samplers');
  const units = new Map(FORWARD_SAMPLERS);
  for (const name of samplers) assert.ok(units.has(name), `${name} has a unit`);
  for (const name of ['transmissionTex', 'thicknessTex', 'opaqueColor']) assert.ok(samplers.includes(name), name);
  assert.ok(samplersOf(preprocess(forwardVertexGlsl(full, ''))).length <= 16);
  // Without glass no glass sampler is declared, and the varying of the volume's scale goes with it.
  const plain = preprocess(forwardFragmentGlsl(optionsOf(TEX_ALL, 0, 0)));
  assert.deepEqual(samplersOf(plain).filter(n => ['transmissionTex', 'thicknessTex', 'opaqueColor'].includes(n)), []);
  assert.ok(!plain.some(l => l.includes('v_modelScale')));
  assert.ok(fragment.some(l => l.includes('vec3 direct = refractedColor(s, V, NoV);')));
});

const panel = buildMesh({ name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3] });
const pixels = new Uint8Array(4 * 4 * 4).fill(255);
const content: SceneContent = {
  meshes: [panel],
  textures: [{ name: 'transmission R, thickness G', usage: 'transmission', colorSpace: 'linear', image: { width: 4, height: 4, data: pixels } }],
  materials: [
    { name: 'wall' },
    { name: 'pane', roughnessFactor: 0, glass: { transmissionFactor: 1, thicknessFactor: 0.5, transmissionTexture: 0, thicknessTexture: 0 } },
    { name: 'veil', alphaMode: 'blend', baseColorFactor: [1, 1, 1, 0.5] },
  ],
  statics: [
    { mesh: 0, position: [0, 0, -2], materials: [0] }, { mesh: 0, position: [0, 0, 0], materials: [1] }, { mesh: 0, position: [0, 0, 1], materials: [2] },
  ],
  lights: [{ kind: 'directional', direction: [0, -1, -1], intensity: 1, castShadows: true }],
};

/** The main pass of the last frame, one word a step: `solid`, `glass` (its program has GLASS), `blended`, `capture`. */
function mainPass(fake: FakeGl, glassPrograms: Set<unknown>): string[] {
  const gl = fake.gl, calls = fake.calls;
  let i = calls.findIndex(c => c[0] === 'clearBufferfv' && c[1] === gl.COLOR);
  const ops: string[] = [];
  let blend = false, program: unknown = null;
  for (; i < calls.length; i++) {
    const c: Call = calls[i];
    if (c[0] === 'disable' && c[1] === gl.DEPTH_TEST) break;
    if (c[0] === 'useProgram') program = c[1];
    if (c[0] === 'enable' && c[1] === gl.BLEND) blend = true;
    if (c[0] === 'disable' && c[1] === gl.BLEND) blend = false;
    if (c[0] === 'drawElementsInstanced') ops.push(glassPrograms.has(program) ? 'glass' : blend ? 'blended' : 'solid');
    if (c[0] === 'blitFramebuffer') ops.push('capture');
  }
  return ops;
}

/** The texture bound at `unit` when the first draw with a glass program is made. */
function boundAtGlass(fake: FakeGl, glassPrograms: Set<unknown>, unit: number): unknown {
  const gl = fake.gl;
  let active = -1, program: unknown = null;
  const bound = new Map<number, unknown>();
  for (const c of fake.calls) {
    if (c[0] === 'activeTexture') active = (c[1] as number) - gl.TEXTURE0;
    if (c[0] === 'bindTexture') bound.set(active, c[2]);
    if (c[0] === 'useProgram') program = c[1];
    if (c[0] === 'drawElementsInstanced' && glassPrograms.has(program)) return bound.get(unit);
  }
  return undefined;
}

test('webgl2 glass: a frame with glass in view splits on its own; part B binds opaqueColor and the maps, draws the glass, then the blended', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60 });
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  const scene = await engine.createScene(content);
  // The programs linked with GLASS defined, by the shaders attached to them.
  const glassShaders = new Set(fake.named('shaderSource').filter(c => (c[2] as string).includes('#define GLASS')).map(c => c[1]));
  const glassPrograms = new Set(fake.named('attachShader').filter(c => glassShaders.has(c[2])).map(c => c[1]));
  assert.ok(glassPrograms.size >= 1, 'a glass program');
  fake.calls.length = 0;
  engine.frame(scene, camera, 16);
  assert.deepEqual(mainPass(fake, glassPrograms), ['solid', 'capture', 'glass', 'blended']);
  assert.equal(engine.stats.opaqueColor, 1, 'split for the glass');
  const opaque = fake.named('framebufferTexture2D').at(-1)![4];
  assert.equal(boundAtGlass(fake, glassPrograms, UNIT_OPAQUE_COLOR), opaque);
  const maps = boundAtGlass(fake, glassPrograms, UNIT_TRANSMISSION);
  assert.ok(maps !== undefined && maps !== opaque);
  assert.equal(boundAtGlass(fake, glassPrograms, UNIT_THICKNESS), maps, 'one image holds both maps');
  // The glass casts no shadow: its first frame draws fewer shadow caster instances than the same scene's with a plain
  // pane (which joins the wall's instanced draws).
  const shadowDraws = () => fake.calls.slice(0, fake.calls.findIndex(c => c[0] === 'clearBufferfv' && c[1] === fake.gl.COLOR))
    .filter(c => c[0] === 'drawElementsInstanced').reduce((n, c) => n + (c[5] as number), 0);
  const glassCasters = shadowDraws();
  const plain = await engine.createScene({ ...content, materials: content.materials!.map((m, i) => (i === 1 ? { name: 'pane' } : m)) });
  fake.calls.length = 0;
  engine.frame(plain, camera, 16);
  assert.ok(glassCasters >= 1 && shadowDraws() > glassCasters, `${glassCasters} casters with glass, ${shadowDraws()} without`);
  assert.equal(engine.stats.opaqueColor, 0, 'no glass, no split');
  plain.destroy();

  // Without the blended items the glass is not drawn and the frame does not split.
  scene.internal.split.skipBlended = true;
  fake.calls.length = 0;
  engine.frame(scene, camera, 32);
  assert.deepEqual(mainPass(fake, glassPrograms), ['solid']);
  assert.equal(engine.stats.opaqueColor, 0);
  // Out of view (behind the camera), the glass splits nothing.
  scene.internal.split.skipBlended = false;
  lookAt(camera, 0, 0, 5, 0, 0, 10);
  fake.calls.length = 0;
  engine.frame(scene, camera, 48);
  assert.equal(engine.stats.opaqueColor, 0);
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
});

test('webgl2 rough glass: the scene links the mip program once; a frame with it in view fills opaqueColor\'s levels before the glass', async () => {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'low', fixedDt: 1 / 60 });
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  const mipSources = () => fake.named('shaderSource').filter(c => (c[2] as string).includes('all(equal(size, post.sceneSize.xy))'));
  // Smooth glass reads level 0 alone: no mip program.
  const smooth = await engine.createScene(content);
  assert.equal(mipSources().length, 0);
  const roughContent: SceneContent = { ...content, materials: content.materials!.map((m, i) => (i === 1 ? { ...m, roughnessFactor: 0.3 } : m)) };
  const scene = await engine.createScene(roughContent);
  assert.equal(mipSources().length, 1, 'linked with the scene');
  const again = await engine.createScene(roughContent);
  assert.equal(mipSources().length, 1, 'once for the renderer');
  again.destroy();
  smooth.destroy();

  fake.calls.length = 0;
  engine.frame(scene, camera, 16);
  const gl = fake.gl, calls = fake.calls;
  // Level 0 and one attachment a smaller level (the scene colour is attached too, without MSAA).
  const levels = 1 + fake.named('framebufferTexture2D').filter(c => (c[5] as number) > 0).length;
  assert.ok(levels > 1, `${levels} levels`);
  const blit = calls.findIndex(c => c[0] === 'blitFramebuffer');
  const glass = calls.findIndex((c, k) => k > blit && c[0] === 'drawElementsInstanced');
  const between = calls.slice(blit, glass);
  // Each level from the one above: the base and largest level name the source, then both are restored.
  const range = between.filter(c => c[0] === 'texParameteri').map(c => [c[2] === gl.TEXTURE_BASE_LEVEL ? 'base' : 'max', c[3]]);
  const expected: [string, number][] = [];
  for (let level = 1; level < levels; level++) expected.push(['base', level - 1], ['max', level - 1]);
  expected.push(['base', 0], ['max', levels - 1]);
  assert.deepEqual(range, expected);
  assert.equal(between.filter(c => c[0] === 'drawArrays').length, levels - 1);
  assert.deepEqual(between.filter(c => c[0] === 'viewport').map(c => [c[3], c[4]]).at(-1), [engine.stats.renderWidth, engine.stats.renderHeight]);
  assert.ok(between.some(c => c[0] === 'enable' && c[1] === gl.DEPTH_TEST), 'depth testing back on for part B');
  // opaqueColor's bytes count every level (RGBA16F: 8 a texel).
  const storage = fake.named('texStorage2D').find(c => c[2] === levels)!;
  let bytes = 0;
  for (let l = 0; l < levels; l++) bytes += Math.max(1, (storage[4] as number) >> l) * Math.max(1, (storage[5] as number) >> l) * 8;
  assert.equal(engine.stats.opaqueColorBytes, bytes);
  // Without the blended items there is no glass to read them: no chain.
  scene.internal.split.skipBlended = true;
  scene.internal.split.force = true;
  fake.calls.length = 0;
  engine.frame(scene, camera, 32);
  assert.deepEqual(fake.named('texParameteri'), []);
  engine.destroy();
  assert.deepEqual(fake.misuse, []);
  assert.deepEqual([...fake.live].filter(o => o.kind === 'framebuffer' || o.kind === 'program'), []);
});

test('webgl2 glass text: dispersion taps each channel through its own ior; under display-space fog the light through joins in display RGB', () => {
  const word = FEATURE_GLASS | FEATURE_DISPERSION;
  const dispersed = optionsOf(word, 0, 0);
  assert.equal(dispersed.dispersion, true);
  assert.notEqual(forwardKey(dispersed), forwardKey(optionsOf(FEATURE_GLASS, 0, 0)));
  const text = preprocess(forwardFragmentGlsl(dispersed)).join('\n');
  assert.ok(text.includes('vec3 transmitted = dispersedTransmission(s, V);'));
  assert.equal(text.match(/transmissionTap\(s, V, /g)?.length, 4, 'the thin case and three channels');
  assert.ok(!preprocess(forwardFragmentGlsl(optionsOf(FEATURE_GLASS, 0, 0))).join('\n').includes('dispersedTransmission'));
  // Display-space fog: no transmitted light in the HDR sum; it is added after the fog, linearised, then re-encoded.
  const display = preprocess(forwardFragmentGlsl(optionsOf(FEATURE_GLASS | FEATURE_DISPLAY_COLOR | FEATURE_FOG, 0, 0))).join('\n');
  assert.ok(display.includes('vec3 direct = vec3(0.0);') && !display.includes('vec3 direct = refractedColor'));
  assert.ok(display.indexOf('fogFactor() * (1.0 - s.glass.x * (1.0 - s.metallic))') < display.indexOf('color = composeDisplayGlass(s, color);'));
  assert.ok(display.includes('background = linearizeGlassColor(background);'));
});

for (const [label, extensions, previous] of [['the 8-bit profile', [], false], ["knobs.opaqueColor 'previous'", ['EXT_color_buffer_float'], true]] as const) {
  test(`webgl2 glass fallback (${label}): blended, no refraction, no split and no opaqueColor`, async () => {
    const fake = createFakeGl({ extensions: [...extensions] });
    const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60 });
    const knobs = engine.knobs as { opaqueColor: 'exact' | 'previous' };
    const saved = knobs.opaqueColor;
    if (previous) knobs.opaqueColor = 'previous';
    try {
      const camera = engine.createCamera();
      lookAt(camera, 0, 0, 5, 0, 0, 0);
      const scene = await engine.createScene({ ...content, materials: content.materials!.map((m, i) => (i === 1 ? { ...m, roughnessFactor: 0.3 } : m)) });
      const fragments = fake.named('shaderSource').map(c => c[2] as string).filter(t => t.includes('#define GLASS'));
      assert.ok(fragments.length >= 1);
      for (const text of fragments) {
        assert.ok(text.includes('#define GLASS_FALLBACK') && !text.includes('#define GLASS_EXACT'));
        const kept = preprocess(text);
        assert.ok(!samplersOf(kept).includes('opaqueColor') && !kept.some(l => l.includes('v_modelScale')));
        if (kept.some(l => l.startsWith('layout(location = 0) out'))) assert.ok(kept.some(l => l.includes('float through = s.glass.x')));
      }
      assert.equal(mipSourcesOf(fake), 0, 'no mip program: nothing reads opaqueColor');
      fake.calls.length = 0;
      engine.frame(scene, camera, 16);
      // The pane is a blended item now: drawn with the veil, after the wall, in one pass.
      const glassShaders = new Set(fake.named('shaderSource').filter(c => (c[2] as string).includes('#define GLASS')).map(c => c[1]));
      assert.deepEqual(glassShaders.size, 0, 'nothing linked in a frame');
      assert.equal(fake.named('blitFramebuffer').filter((_, i, all) => all.length > 1).length, 0);
      assert.deepEqual([engine.stats.opaqueColor, engine.stats.opaqueColorBytes], [0, 0]);
      assert.equal(engine.stats.dynamicDraws, 3);
      engine.destroy();
      assert.deepEqual(fake.misuse, []);
    } finally {
      knobs.opaqueColor = saved;
    }
  });
}

function mipSourcesOf(fake: FakeGl): number {
  return fake.named('shaderSource').filter(c => (c[2] as string).includes('all(equal(size, post.sceneSize.xy))')).length;
}
