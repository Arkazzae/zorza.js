// KHR_materials_clearcoat over glass (src/render/coat-glass.ts, src/render/gl/coat-glass.ts and their texts, coat.ts):
// the coat text of a glass module layers the coat over the refracted light, the volume's attenuation and the glass's
// own specular; on WebGPU the layout, the group and the text declare only the optional maps the word samples, so the
// stage samples 10 textures and those maps (12 and those with volumetric media); on WebGL 2 the coat's maps take the
// hook textures' units; under display-space fog the transmitted light takes the coat's Fresnel; and a material that
// would sample more textures than the stage may is drawn without its coat's normal map, then its roughness map, then
// its coat, with one warning, on both backends, never refused, and never at the cost of a scene's volumetric glass.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as wgsl from '../../src/render/coat-glass.ts';
import { bindCoatGlass, coatGlassFits as glFits, coatGlassGlsl, coatGlassGroup } from '../../src/render/gl/coat-glass.ts';
import { COAT, coatGlassFits, coatGlassTextures, fitCoatGlass } from '../../src/render/coat.ts';
import {
  loadCoatText,
  forwardModuleWgsl, MODULE_CLEARCOAT, MODULE_DISPERSION, MODULE_DISPLAY_COLOR, MODULE_FOG, MODULE_GLASS, MODULE_GLASS_FALLBACK, MODULE_SECONDARY_UV,
  MODULE_SPECULAR, MODULE_STRETCH,
} from '../../shaders/forward.wgsl.ts';
import { forwardFragmentGlsl, loadForwardText, forwardFragmentSamplers, UNIT_HOOK_TEXTURES } from '../../shaders/gl/forward.glsl.ts';
import { createPipelineCache } from '../../src/gpu/pipeline-cache.ts';
import { resolveMaterial, type ResolvedMaterial } from '../../src/render/content-defaults.ts';
import { createForwardPipelines, ensureForwardVariants, materialLayoutFor, pipelineVariant } from '../../src/render/forward-pipelines.ts';
import { BASE_VARIANTS, featureIndex } from '../../src/render/forward-variants.ts';
import { GL_VOLUME_GLASS } from '../../src/render/gl/program-store.ts';
import { optionsOf } from '../../src/render/gl/programs.ts';
import type { GlMaterialGroup } from '../../src/render/gl/scene.ts';
import { glVolumeMode } from '../../src/render/gl/volume-pass.ts';
import {
  ALPHA_OPAQUE, coatCode, glassMapsText, FEATURE_CLEARCOAT, FEATURE_CLEARCOAT_MAP, FEATURE_CLEARCOAT_NORMAL_MAP, FEATURE_CLEARCOAT_ROUGHNESS_MAP, FEATURE_DISPLAY_COLOR,
  FEATURE_FOG, FEATURE_GLASS, FEATURE_SPECULAR_SHIFT, FEATURE_THICKNESS_MAP, FEATURE_TRANSMISSION_MAP, groupFeatures, materialFeatures,
  SPECULAR_BOTH_MAPS, SPECULAR_COLOR_MAP, SPECULAR_FACTORS, SPECULAR_WEIGHT_MAP, TEX_BASE,
} from '../../src/render/materials.ts';
import { LAYOUT_STATIC } from '../../src/render/meshes.ts';
import type { MaterialDesc } from '../../src/scene-contract/content-types.ts';
import { preprocess, samplersOf } from './glsl-text.ts';
// The glass text loads as a scene with a glass material loads it (forward-pipelines.ts).
await (await import('../../shaders/forward.wgsl.ts')).loadGlassText();
// The glass, coat and custom environment text loads as a scene that needs it loads it (gl/scene.ts).
await loadForwardText({ glass: true, clearcoat: true, specular: true, secondaryUv: true, customEnvironment: true });
// The coat text loads as a scene with a coated material loads it (renderer.ts).
await loadCoatText();

glassMapsText.wgsl = wgsl.COAT_GLASS;
coatCode.m = COAT;

const COAT_MAPS = [FEATURE_CLEARCOAT_MAP, FEATURE_CLEARCOAT_ROUGHNESS_MAP, FEATURE_CLEARCOAT_NORMAL_MAP];
const ALL_COAT_MAPS = COAT_MAPS.reduce((a, b) => a | b);
/** The optional maps in group-1 order, with the word bits that sample each. */
const OPTIONAL = ['specularTex', 'specularColorTex', 'transmissionTex', 'thicknessTex', 'clearcoatTex', 'clearcoatRoughnessTex', 'clearcoatNormalTex'];
const BINDINGS = [6, 7, 8, 9, 19, 20, 21];
const SPECULAR_STATES = [SPECULAR_FACTORS, SPECULAR_WEIGHT_MAP, SPECULAR_COLOR_MAP, SPECULAR_BOTH_MAPS];
/** Every coat-over-glass word of one texture set: each specular state, glass map and coat map set. */
const WORDS = SPECULAR_STATES.flatMap((s) => [0, FEATURE_TRANSMISSION_MAP, FEATURE_THICKNESS_MAP, FEATURE_TRANSMISSION_MAP | FEATURE_THICKNESS_MAP].flatMap((g) =>
  Array.from({ length: 8 }, (_, k) => COAT_MAPS.reduce((w, bit, j) => (k >> j) & 1 ? w | bit : w, 0))
    .map((c) => TEX_BASE | FEATURE_GLASS | FEATURE_CLEARCOAT | (s << FEATURE_SPECULAR_SHIFT) | g | c)));
const GLASS_MODULE = MODULE_SPECULAR | MODULE_GLASS | MODULE_CLEARCOAT;
const popcount = (n: number): number => { let k = 0; for (; n !== 0; n &= n - 1) k++; return k; };

/** A device that records what the forward pipelines are created with, the module texts too. */
function recordingCache() {
  const modules = new Map<string, string>();
  const pipelines = new Map<string, GPURenderPipelineDescriptor>();
  const device = {
    limits: { maxSampledTexturesPerShaderStage: 16 },
    createShaderModule: (d: { label: string; code: string }) => { modules.set(d.label, d.code); return { label: d.label, getCompilationInfo: () => Promise.resolve({ messages: [] }) }; },
    createBindGroupLayout: (d: { label: string; entries: { binding: number }[] }) => ({ label: d.label, entries: d.entries }),
    createPipelineLayout: (d: { label: string; bindGroupLayouts: unknown[] }) => ({ label: d.label, groups: d.bindGroupLayouts }),
    createRenderPipelineAsync: (d: GPURenderPipelineDescriptor) => { pipelines.set(d.label as string, d); return Promise.resolve({ label: d.label }); },
  };
  return { cache: createPipelineCache(device as unknown as GPUDevice), modules, pipelines };
}

test('wgsl: the coat layers over everything the glass returns; text and layout declare the same optional maps, those sampled', () => {
  const { cache } = recordingCache();
  const forward = createForwardPipelines(cache, 'rgba16float', 4);
  for (const extra of [0, MODULE_FOG, MODULE_DISPERSION, MODULE_STRETCH, MODULE_SECONDARY_UV, MODULE_GLASS_FALLBACK, MODULE_DISPLAY_COLOR | MODULE_FOG]) {
    const stock = forwardModuleWgsl(GLASS_MODULE | extra);
    for (const word of WORDS) {
      const where = `module ${extra}, word ${word}`;
      const text = wgsl.coatGlassWgsl(stock, word), maps = wgsl.coatGlassMaps(word);
      // The refracted light is part of what the coat dims (it starts `direct`), except where it joins after tone mapping.
      if (!(extra & (MODULE_DISPLAY_COLOR | MODULE_GLASS_FALLBACK))) assert.match(text, /var direct = vec3f\(0\.0\) \+ refractedColor\(in, s, V, NoV, false\);/, where);
      assert.equal(text.split('return coatLayer(s, coatNoV, direct').length - 1, 3, `${where}: each lit return passes through the coat`);
      const declared = OPTIONAL.flatMap((name, k) => {
        const at = text.match(new RegExp(String.raw`@group\(1\) @binding\((\d+)\) var ${name}:`));
        if (((maps >>> k) & 1) === 0) { assert.ok(!text.includes(name), `${where}: no ${name}`); return []; }
        assert.equal(at?.[1], String(BINDINGS[k]), `${where}: ${name}`);
        return [BINDINGS[k]];
      });
      // One source: the group-1 layout of the word's group features declares exactly the maps the text does.
      const layout = materialLayoutFor(forward, groupFeatures(word)) as unknown as { entries: { binding: number }[] };
      assert.deepEqual(layout.entries.map((e) => e.binding).filter((b) => b >= 6).sort((a, b) => a - b), declared, where);
      assert.equal(coatGlassTextures(word, 1), 10 + popcount(maps), where);
      const display = (extra & MODULE_DISPLAY_COLOR) !== 0 && !(extra & MODULE_GLASS_FALLBACK);
      assert.equal(text.includes('let transmitted = refractedColor(in, s, V, max(dot(s.n, V), 1e-4), true)\n    * (1.0 - s.coat.x * (DIELECTRIC_F0'), display, where);
    }
  }
});

test('webgpu pipelines: a module per set of optional maps, group 1 with only those, no hook bindings', async () => {
  const { cache, modules, pipelines } = recordingCache();
  const forward = createForwardPipelines(cache, 'rgba16float', 4);
  const variantOf = (word: number): number => featureIndex(forward.features, word, 'test') * BASE_VARIANTS + pipelineVariant(LAYOUT_STATIC, ALPHA_OPAQUE, 0, 0) % BASE_VARIANTS;
  const base = TEX_BASE | FEATURE_GLASS | FEATURE_CLEARCOAT | (SPECULAR_FACTORS << FEATURE_SPECULAR_SHIFT);
  await ensureForwardVariants(forward, [variantOf(base | FEATURE_CLEARCOAT_NORMAL_MAP), variantOf(base | FEATURE_TRANSMISSION_MAP | ALL_COAT_MAPS)]);
  assert.ok(modules.has('forward.specular.glass.clearcoat.cg64') && modules.has('forward.specular.glass.clearcoat.cg116'), [...modules.keys()].join());
  const layouts = [...pipelines.values()].map((d) => (d.layout as unknown as { groups: { label: string; entries: { binding: number }[] }[] }).groups[1]);
  const bindings = new Map(layouts.map((g) => [g.label, g.entries.map((e) => e.binding).sort((a, b) => a - b)]));
  assert.deepEqual(bindings.get('forward.material.specular.glass.clearcoat.a63'), [0, 1, 2, 3, 4, 5, 21]);
  assert.deepEqual(bindings.get('forward.material.specular.glass.clearcoat.a11'), [0, 1, 2, 3, 4, 5, 8, 19, 20, 21]);
});

/** Glass with every optional map: specular weight and colour, transmission, thickness, and a coat with its three. */
const FULL: MaterialDesc = {
  name: 'full', color: [1, 1, 1], roughness: 0.2, metallic: 0,
  specular: { strength: 1, strengthTexture: 0, colorTexture: 1 },
  glass: { transmission: 1, transmissionTexture: 2, thicknessTexture: 3, thickness: 0.5 },
  clearcoat: { strength: 1, strengthTexture: 4, roughnessTexture: 5, normalTexture: 6 },
} as MaterialDesc;
const SCENE = [resolveMaterial({ name: 'plain', color: [1, 1, 1] } as MaterialDesc, 0), resolveMaterial(FULL, 1)];
const TEXTURES = 8;

/** console.warn's lines while `f` runs. */
/** The materials a WebGPU scene builds with (coat.ts webGpuCoats). */
const fitWebGpuCoatGlass = <M extends ResolvedMaterial>(materials: readonly M[], textures: number, fog: null, fallback: boolean, media: boolean, limit: number): M[] =>
  fitCoatGlass(materials, textures, coatGlassFits(fog, fallback, media, limit), limit);
/** The materials a WebGL 2 scene builds with (coat.ts glCoats), on a context of `limit` units. */
const fitGlCoatGlass = <M extends ResolvedMaterial>(materials: readonly M[], textures: number, limit: number, fog: null, fallback: boolean, custom: boolean, media: boolean): M[] =>
  fitCoatGlass(materials, textures, glFits(fog, fallback, custom, media, limit), limit);

function warnings<T>(f: () => T): [T, string[]] {
  const lines: string[] = [], warn = console.warn;
  console.warn = (...a: unknown[]) => { lines.push(a.join(' ')); };
  try { return [f(), lines]; } finally { console.warn = warn; }
}

/** What fitting left of the full material's coat: 'all', 'no normal', 'no normal or roughness' or 'none'. */
function left(m: MaterialDesc): string {
  const c = m.clearcoat;
  return c === undefined ? 'none' : c.normalTexture == null ? (c.roughnessTexture == null ? 'no normal or roughness' : 'no normal') : 'all';
}

test('webgpu fit: within 16 textures the coat leaves out its normal map, then its roughness map, then itself, with one warning', () => {
  const fit = (limit: number, media = false, fallback = false) => warnings(() => fitWebGpuCoatGlass(SCENE, TEXTURES, null, fallback, media, limit));
  // The full material samples 10 + 7 = 17 with the capture.
  for (const [limit, media, expect] of [[17, false, 'all'], [16, false, 'no normal'], [15, false, 'no normal or roughness'], [14, false, 'none'], [13, false, 'none'],
    [19, true, 'all'], [16, true, 'none'], [17, true, 'no normal or roughness']] as const) {
    const [out, lines] = fit(limit, media);
    assert.equal(out[0], SCENE[0], 'an uncoated material is the same object');
    assert.equal(left(out[1]), expect, `limit ${limit}, media ${media}`);
    assert.equal(lines.length, expect === 'all' ? 0 : 1);
    if (expect !== 'all') {
      assert.match(lines[0], new RegExp(String.raw`^\[zorza\] material 1 \(full\): a clear coat over glass is drawn without its ${expect === 'none' ? 'clear coat' : expect === 'no normal' ? "coat's normal map" : "coat's normal and roughness maps"}, as one shader stage samples at most ${limit} textures here$`));
    }
    // What is drawn fits whenever a coat is left.
    if (expect !== 'none') assert.ok(coatGlassTextures(materialFeatures(out[1]), media ? 3 : 1) <= limit);
  }
  // The blended stand-in has no capture: one more map fits.
  assert.equal(left(fit(16, false, true)[0][1]), 'all');
  // A material without a normal map gives up its roughness map first; one with neither, its coat.
  const noNormal = [resolveMaterial({ ...FULL, clearcoat: { strength: 1, strengthTexture: 4, roughnessTexture: 5 } }, 0)];
  const [out, lines] = warnings(() => fitWebGpuCoatGlass(noNormal, TEXTURES, null, false, false, 15));
  assert.equal(left(out[0]), 'no normal or roughness');
  assert.match(lines[0], /without its coat's roughness map,/);
  const strengthOnly = [resolveMaterial({ ...FULL, clearcoat: { strength: 1, strengthTexture: 4 } }, 0)];
  assert.equal(left(warnings(() => fitWebGpuCoatGlass(strengthOnly, TEXTURES, null, false, false, 14))[0][0]), 'none');
});

/** A WebGL 2 context that only answers MAX_TEXTURE_IMAGE_UNITS. */
const context = (limit: number) => ({ MAX_TEXTURE_IMAGE_UNITS: 0x8872, getParameter: () => limit }) as unknown as WebGL2RenderingContext;
const glSamplers = (m: MaterialDesc, custom = false, media = false): number =>
  forwardFragmentSamplers(optionsOf(materialFeatures(m), 0, 0, custom, media ? GL_VOLUME_GLASS : 0));

test('webgl2 fit: at 16 units the same order, counted as the program declares them, the custom environment included', () => {
  const fit = (materials: MaterialDesc[], custom = false, media = false) =>
    warnings(() => fitGlCoatGlass(materials.map(resolveMaterial), TEXTURES, 16, null, false, custom, media));
  // The full material without textures of its own: 1 + 7 + 5 lit + the capture = 14.
  assert.equal(glSamplers(resolveMaterial(FULL, 0)), 14);
  assert.equal(left(fit([FULL])[0][0]), 'all');
  // With its four own maps 18: the normal map, then the roughness map give way.
  const own = { ...FULL, colorTexture: 7, normalTexture: 6, ormTexture: 5, emissiveTexture: 7 } as MaterialDesc;
  assert.equal(glSamplers(resolveMaterial(own, 0)), 18);
  const [out, lines] = fit([own]);
  assert.equal(left(out[0]), 'no normal or roughness');
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^\[zorza\] material 0 \(full\): a clear coat over glass is drawn without its coat's normal and roughness maps, as one shader stage samples at most 16 textures here$/);
  assert.equal(left(fit([{ ...own, emissiveTexture: undefined }])[0][0]), 'no normal');
  // A custom environment's BRDF table, and the volumetric glass's two textures, take room too.
  assert.equal(left(fit([own], true)[0][0]), 'none');
  assert.equal(left(fit([{ ...own, emissiveTexture: undefined }], false, true)[0][0]), 'none');
  assert.equal(left(fit([FULL], false, true)[0][0]), 'all');
});

test('webgl2 fit: a scene with volumetric glass keeps it, the coat\'s maps giving way', () => {
  const own = { ...FULL, colorTexture: 7, normalTexture: 6 } as MaterialDesc;
  const host = { record: { gl: context(16) }, programs: { hooks: { list: [] } } } as unknown as Parameters<typeof glVolumeMode>[0];
  const opts = { volumes: [{ glass: true }] } as unknown as Parameters<typeof glVolumeMode>[2];
  const materials = [resolveMaterial(own, 0)];
  // As it comes the coat would leave no room for the media, and the scene would draw without them.
  assert.ok(glSamplers(materials[0], false, true) > 16);
  assert.equal(glVolumeMode(host, materials, opts, new Uint8Array(1), false) & GL_VOLUME_GLASS, 0);
  const [fitted, lines] = warnings(() => fitGlCoatGlass(materials, TEXTURES, 16, null, false, false, true));
  assert.equal(lines.length, 1);
  assert.notEqual(fitted[0].clearcoat, undefined, 'the coat stays, without some maps');
  assert.equal(glVolumeMode(host, fitted, opts, new Uint8Array(1), false) & GL_VOLUME_GLASS, GL_VOLUME_GLASS);
});

test('webgl2: the coat\'s samplers renamed to the hook units, the display text dimmed, the group binding them there', () => {
  for (const extra of [0, FEATURE_FOG, FEATURE_DISPLAY_COLOR | FEATURE_FOG]) {
    for (const word of WORDS) {
      const o = optionsOf(word | extra, 0, 0);
      assert.ok(o.glass && o.clearcoat);
      const text = coatGlassGlsl(forwardFragmentGlsl(o));
      const lines = preprocess(text), samplers = samplersOf(lines);
      assert.equal(samplers.length, forwardFragmentSamplers(o), `word ${word}`);
      assert.ok(!samplers.some((s) => s.startsWith('clearcoat')), samplers.join());
      assert.equal(samplers.filter((s) => s.startsWith('glassCoat')).length, popcount(word & ALL_COAT_MAPS));
      assert.equal(lines.join('\n').includes('max(dot(s.n, V), 1e-4))\n    * (1.0 - s.coat.x'), (extra & FEATURE_DISPLAY_COLOR) !== 0);
    }
  }
  const set: [unknown, number][] = [];
  const gl = { getUniformLocation: (_: unknown, name: string) => (name.startsWith('glassCoat') ? name : null), uniform1i: (at: unknown, unit: number) => set.push([at, unit]) };
  bindCoatGlass(gl as unknown as WebGL2RenderingContext, {} as WebGLProgram);
  assert.deepEqual(set, [['glassCoatTex', UNIT_HOOK_TEXTURES], ['glassCoatRoughnessTex', UNIT_HOOK_TEXTURES + 1], ['glassCoatNormalTex', UNIT_HOOK_TEXTURES + 2]]);
  const t = (k: number) => ({ handle: k }) as unknown as NonNullable<NonNullable<GlMaterialGroup['coat']>[number]>;
  const group = { coat: [t(1), null, t(3)], hookTextures: [] } as unknown as GlMaterialGroup;
  const moved = coatGlassGroup(group);
  assert.deepEqual([moved.coat, moved.hookTextures], [null, [t(1), null, t(3)]]);
  const bare = { ...group, coat: [null, null, null] };
  assert.equal(coatGlassGroup(bare).hookTextures, bare.hookTextures);
});

test('wgsl: glass without a coat declares only the maps it samples, and no coat', () => {
  const { cache } = recordingCache();
  const forward = createForwardPipelines(cache, 'rgba16float', 4);
  for (const extra of [0, MODULE_FOG, MODULE_DISPERSION, MODULE_STRETCH, MODULE_SECONDARY_UV, MODULE_GLASS_FALLBACK, MODULE_DISPLAY_COLOR | MODULE_FOG]) {
    const stock = forwardModuleWgsl((GLASS_MODULE & ~MODULE_CLEARCOAT) | extra);
    for (const word of new Set(WORDS.map((w) => w & ~(FEATURE_CLEARCOAT | ALL_COAT_MAPS)))) {
      const where = `module ${extra}, word ${word}`;
      const text = wgsl.coatGlassWgsl(stock, word), maps = wgsl.coatGlassMaps(word);
      const declared = OPTIONAL.slice(0, 4).flatMap((name, k) => {
        if (((maps >>> k) & 1) === 0) { assert.ok(!text.includes(name), `${where}: no ${name}`); return []; }
        assert.ok(text.includes(`var ${name}:`), `${where}: ${name}`);
        return [BINDINGS[k]];
      });
      const layout = materialLayoutFor(forward, groupFeatures(word)) as unknown as { entries: { binding: number }[] };
      assert.deepEqual(layout.entries.map((e) => e.binding).filter((b) => b >= 6).sort((a, b) => a - b), declared, where);
      assert.ok(!text.includes('s.coat'), where);
      assert.equal(coatGlassTextures(word, 1), 10 + popcount(maps), where);
    }
  }
});
