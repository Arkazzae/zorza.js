// The WebGL 2 volume transport edits (shaders/gl/volume-glass.glsl.ts) on the stock forward and particle fragments:
// each lands once and where it must, the surface's transport after its fog and before the additive alpha and the
// 8-bit range compression, and a fragment whose anchors no longer occur as counted fails instead of losing an edit.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { forwardFragmentGlsl, loadForwardText, type ForwardGlslOptions } from '../../shaders/gl/forward.glsl.ts';
import { particleFragmentGlsl, type ParticleGlslOptions } from '../../shaders/gl/particles.glsl.ts';
import { volumeForwardGlsl, volumeParticleGlsl } from '../../shaders/gl/volume-glass.glsl.ts';
import { volumeCompositeGlsl, volumeMarchGlsl } from '../../shaders/gl/volume.glsl.ts';
import { forwardVertexGlsl } from '../../shaders/gl/forward.glsl.ts';
import { hookForwardGlsl } from '../../src/render/gl/hooks.ts';
import { HOOK_ENGINE_NAMES } from '../../src/render/hook-engine-names.ts';
import { checkHookDesc } from '../../src/render/hooks.ts';
// The glass, coat and custom environment text loads as a scene that needs it loads it (gl/scene.ts).
await loadForwardText({ glass: true, clearcoat: true, specular: true, secondaryUv: true, customEnvironment: true });

const BLENDED = {
  skinned: false, stretch: false, alpha: 2, unlit: false, mapBase: false, mapNormal: false, mapOrm: false, mapEmissive: false,
  uvxNormal: false, uvxOrm: false, uvxEmissive: false, vertexColor: false, morph: false, additive: false, secondaryUv: false,
  baseUv: false, customEnvironment: false, displayColor: false, fog: false,
} as ForwardGlslOptions;

const SPRITE: ParticleGlslOptions = {
  sorted: true, velocity: false, sheet: false, ground: 0, drag: false, turbulence: false, lit: false, textured: false,
  fog: false, displayColor: false, soft: false, rangeCompressed: false, volumeFade: true,
};

const count = (text: string, part: string): number => text.split(part).length - 1;

test('the forward transport edits land once each, the surface transport before the alpha and range compression', () => {
  for (const fog of [false, true]) for (const rangeCompressed of [false, true]) for (const additive of [false, true]) {
    const fragment = forwardFragmentGlsl({ ...BLENDED, fog, additive }, rangeCompressed);
    for (const glass of [false, true]) {
      const text = volumeForwardGlsl(fragment, glass, additive);
      const at = `fog ${fog}, range ${rangeCompressed}, additive ${additive}, glass ${glass}`;
      const foreground = additive ? 'color *= volumeFront(gl_FragCoord.xy' : 'color = volumeSegment(color, gl_FragCoord.xy';
      assert.equal(count(text, foreground), 1, at);
      const surface = text.indexOf(foreground);
      assert.ok(surface > text.lastIndexOf('float fogF = fogFactor();'), at);
      assert.ok(surface < text.indexOf('  color *= s.alpha;') && surface < text.indexOf('  color /= 1.0 + max('), at);
      assert.equal(count(text, 'vec4 volumeFront('), 1, at);
      assert.equal(count(text, 'background = volumeSegment(background'), glass ? 1 : 0, at);
      assert.equal(count(text, '#if !defined(UNLIT) || defined(FOG)'), glass ? 1 : 0, at);
    }
  }
});

test('every kind of fragment hook takes a volume-faded text, with the camera it reads', () => {
  const surface = 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { return s; }';
  const light = 'fn light(s: SurfaceHookIn, l: LightHookIn) -> vec3f { return l.color; }';
  const adjust = 'fn adjustUv(u: UvHookIn) -> vec2f { return u.uv; }';
  for (const unlit of [false, true]) for (const fog of [false, true]) for (const additive of [false, true]) for (const glass of [false, true]) {
    if (glass && (unlit || additive)) continue;
    const o = { ...BLENDED, unlit, fog, additive };
    const text = volumeForwardGlsl(forwardFragmentGlsl(o, true), glass, additive);
    for (const surfaceFrame of [false, true]) for (const wgsl of [surface, light, surface + light, ...(surfaceFrame ? [adjust, adjust + surface] : [])]) {
      if (unlit && wgsl.includes('fn light')) continue;
      const def = { id: 1, ...checkHookDesc({ name: 'h', wgsl, ...(surfaceFrame ? { surfaceFrame } : {}) }, new Set(HOOK_ENGINE_NAMES)) };
      const at = `unlit ${unlit}, fog ${fog}, additive ${additive}, glass ${glass}, frame ${surfaceFrame}, ${wgsl}`;
      const { fragment } = hookForwardGlsl(forwardVertexGlsl(o, ''), text, def);
      assert.equal(count(fragment, '#if !defined(UNLIT) || defined(FOG)'), glass && !surfaceFrame ? 1 : 0, at);
      assert.equal(count(fragment, 'vec4 volumeFront('), 1, at);
    }
  }
});

test('the particle transport edits land once each', () => {
  for (const fog of [false, true]) for (const soft of [false, true]) for (const rangeCompressed of [false, true]) {
    const text = volumeParticleGlsl(particleFragmentGlsl({ ...SPRITE, fog, soft, rangeCompressed }));
    assert.equal(count(text, 'vec4 volumeFront('), 1);
    assert.equal(count(text, 'vec4 transport = volumeFront('), 1);
    assert.equal(count(text, '#if defined(FOG) || defined(SOFT)'), 0);
  }
});

test('a fragment whose anchors no longer occur as counted fails instead of losing an edit', () => {
  const fragment = forwardFragmentGlsl(BLENDED, true);
  const fogEnd = '#endif\n#endif\n#if ALPHA == 2 && defined(ADDITIVE) && defined(RANGE_COMPRESSED)';
  assert.throws(() => volumeForwardGlsl(fragment.replace(fogEnd, '#endif\n#endif\n'), false, false), /volume-glass\.glsl\.ts fade/);
  assert.throws(() => volumeForwardGlsl(`${fragment}\n${fogEnd}`, true, true), /volume-glass\.glsl\.ts glass/);
  assert.throws(() => volumeForwardGlsl(fragment.replace('vec3 transmissionTap(', 'vec3 tap('), true, false), /transmissionTap/);
  assert.throws(() => volumeForwardGlsl(`${fragment}\nvoid main() {`, false, false), /void main/);
  const particle = particleFragmentGlsl(SPRITE);
  assert.throws(() => volumeParticleGlsl(particle.replace('  fragColor = c;', '  fragColor = c * 1.0;')), /particle/);
});

test('SDR volume metadata packs opaque depth identically whether the ray hits or misses', () => {
  const miss = /if \(exit <= entry\) \{[^}]*depths = ([^;]+);/;
  const sdr = volumeMarchGlsl(true);
  assert.equal(miss.exec(sdr)?.[1], 'vec4(packDepth(stopDepth), 0.0, 0.0)');
  assert.match(sdr, /depths = vec4\(packDepth\(stopDepth\), packDepth\(volume\.march\.w/);
  assert.match(sdr, /vec2\(floor\(bits \/ 256\.0\), mod\(bits, 256\.0\)\) \/ 255\.0/);
  assert.match(volumeCompositeGlsl(true), /dot\(stored\.rg, vec2\(65280\.0, 255\.0\)\) \/ 65535\.0/);
  const hdr = volumeMarchGlsl(false);
  assert.equal(miss.exec(hdr)?.[1], 'vec4(stopDepth, 0.0, 0.0, 0.0)');
  assert.ok(!hdr.includes('packDepth'));
});
