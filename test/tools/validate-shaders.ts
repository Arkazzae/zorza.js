// Compiles selected complete engine shader modules without a GPU, using Naga and the GLSL ES reference validator.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { forwardModuleWgsl, MODULE_EXTENDED, MODULE_FOG, MODULE_GLASS, MODULE_MORPH, MODULE_SPECULAR, MODULE_STRETCH } from '../../shaders/forward.wgsl.ts';
import { gridCell, irradianceGridWgsl } from '../../shaders/irradiance-grid.wgsl.ts';
import { PROBE_BOXES_WGSL } from '../../shaders/probe-boxes.wgsl.ts';
import { PROBE_BOXES_GLSL } from '../../shaders/gl/probe-boxes.glsl.ts';
import { loadWaterHook } from '../../src/render/water.ts';
import { checkScreenHookDesc, SCREEN_ENGINE_NAMES } from '../../src/render/screen-hooks.ts';
import { composeScreenDepthPass } from '../../src/render/screen-depth-pass.ts';
import { composeGlScreenDepthPass } from '../../src/render/gl/screen-depth-pass.ts';
import { blockEncoderWgsl } from '../../src/render/texture-compress-webgpu.ts';
import { blockEncoderGlsl } from '../../src/render/gl/texture-compress.ts';
import { BLOCK_VERTEX_GLSL } from '../../shaders/gl/block-fit.glsl.ts';
import outputWgsl, { OUTPUT_TRANSPARENT_WGSL } from '../../shaders/output.wgsl.ts';
import taaWgsl from '../../shaders/taa.wgsl.ts';
import velocityWgsl from '../../shaders/taa-velocity.wgsl.ts';
import velocityDrawWgsl from '../../shaders/taa-velocity-draw.wgsl.ts';
import { temporalViewCopy } from '../../shaders/taa-view-copy.wgsl.ts';
import { volumeMarchWgsl, volumeCompositeWgsl } from '../../shaders/volume.wgsl.ts';
import { volumeGlassWgsl } from '../../shaders/volume-glass.wgsl.ts';
import { forwardFragmentGlsl, loadForwardText, forwardVertexGlsl } from '../../shaders/gl/forward.glsl.ts';
import { gridCell as glGridCell, irradianceGridGlsl } from '../../shaders/gl/irradiance-grid.glsl.ts';
import { outputFragmentGlsl, OUTPUT_VERTEX_GLSL } from '../../shaders/gl/output.glsl.ts';
import { TAA_FRAGMENT_GLSL } from '../../shaders/gl/taa.glsl.ts';
import { TAA_VELOCITY_FRAGMENT_GLSL } from '../../shaders/gl/taa-velocity.glsl.ts';
import { MOVER_MORPH, MOVER_SKINNED, MOVER_STRETCH, TAA_MOVERS_FRAGMENT_GLSL, taaMoversVertexGlsl } from '../../shaders/gl/taa-movers.glsl.ts';
import { volumeCompositeGlsl, volumeMarchGlsl, VOLUME_COVERAGE_GLSL, VOLUME_VERTEX_GLSL } from '../../shaders/gl/volume.glsl.ts';
import { volumeForwardGlsl } from '../../shaders/gl/volume-glass.glsl.ts';
import { batchShader } from '../../src/2d/features-webgpu-shaders.ts';
import { batchFragment, batchVertex } from '../../src/2d/features-gl-shaders.ts';
import { quadShader } from '../../src/2d/quad-webgpu-variants.ts';
import { quadVertex, quadFragment } from '../../src/2d/quad-gl-variants.ts';
import { SHAPE_GL_FRAGMENT, SHAPE_GL_VERTEX } from '../../src/2d/shape-gl-shaders.ts';
import { SHAPE_WGSL } from '../../src/2d/shape-webgpu-shaders.ts';
import { RAY_BATCH_WGSL } from '../../shaders/ray-query.wgsl.ts';
import { FEATURE_GLASS } from '../../src/render/materials.ts';
import { optionsOf } from '../../src/render/gl/programs.ts';
import { glVertexLayout } from '../../src/render/gl/vertex.ts';
import { matcap, rim, toon } from '../../src/materials/index.ts';
import { checkHookDesc, hookForwardWgsl } from '../../src/render/hooks.ts';
import { hookForwardGlsl } from '../../src/render/gl/hooks.ts';
import { HOOK_ENGINE_NAMES } from '../../src/render/hook-engine-names.ts';
import { TEX_BASE, UNLIT } from '../../src/render/materials.ts';
import { screenInputCases, screenInputsWgsl } from '../render/screen-inputs-cases.ts';
import { CONDITIONS, frameSpecializedWgsl } from '../../src/render/forward-frame.ts';
import { createCutoffs, FRAME_CUTOFF_FADE } from '../../src/render/cutoff.ts';
import { cutFadeGlsl } from '../../shaders/gl/cutoff-fade.glsl.ts';
import { forwardStatesWgsl } from '../../shaders/material-states.wgsl.ts';
import { forwardStatesGlsl } from '../../shaders/gl/material-states.glsl.ts';
import { FEATURE_HASH } from '../../src/render/state-layout.ts';
// The glass text loads as a scene with a glass material loads it (forward-pipelines.ts).
await (await import('../../shaders/forward.wgsl.ts')).loadGlassText();
// The glass, coat and custom environment text loads as a scene that needs it loads it (gl/scene.ts).
await loadForwardText({ glass: true, clearcoat: true, specular: true, secondaryUv: true, customEnvironment: true });

export interface ShaderModule { id: string; wgsl: string }
export interface ShaderProgram { id: string; vertex: string; fragment: string }

export function shaderValidationCases(): { wgsl: ShaderModule[]; glsl: ShaderProgram[] } {
  const wgsl = [
    { id: 'quad-textures', wgsl: batchShader(false) },
    { id: 'quad-textures-emissive', wgsl: batchShader(true) },
    { id: 'quad-stock', wgsl: quadShader(false) },
    { id: 'quad-emissive', wgsl: quadShader(true) },
    { id: 'shapes', wgsl: SHAPE_WGSL },
    // The batch pass of zorzajs/gi/rays, which holds the ray queries that user shaders include too.
    { id: 'ray-batch', wgsl: RAY_BATCH_WGSL },
    { id: 'forward-stock', wgsl: forwardModuleWgsl(0) },
    { id: 'forward-morph-stretch-fog', wgsl: forwardModuleWgsl(MODULE_EXTENDED | MODULE_MORPH | MODULE_STRETCH | MODULE_FOG) },
    { id: 'forward-grid', wgsl: irradianceGridWgsl(forwardModuleWgsl(0)) },
    { id: 'forward-probe-boxes', wgsl: irradianceGridWgsl(forwardModuleWgsl(0), false, gridCell() + PROBE_BOXES_WGSL) },
    { id: 'forward-volume-glass', wgsl: volumeGlassWgsl(forwardModuleWgsl(MODULE_GLASS | MODULE_SPECULAR), false) },
    { id: 'taa', wgsl: taaWgsl },
    { id: 'taa-velocity', wgsl: velocityWgsl },
    { id: 'taa-movers', wgsl: velocityDrawWgsl },
    // The native target copy specializes both fragment entry points of the camera velocity module.
    { id: 'taa-view-copy', wgsl: temporalViewCopy(velocityWgsl) },
    { id: 'output', wgsl: outputWgsl },
    { id: 'output-transparent', wgsl: OUTPUT_TRANSPARENT_WGSL },
  ];
  const stock = optionsOf(0, 0, 0);
  const glass = optionsOf(FEATURE_GLASS, 0, 2, false, 1);
  const attributes = glVertexLayout('static').glsl;
  const glsl = [
    { id: 'quad-textures', vertex: batchVertex(false), fragment: batchFragment(false, false) },
    { id: 'quad-textures-sdr', vertex: batchVertex(false), fragment: batchFragment(false, true) },
    { id: 'quad-textures-emissive', vertex: batchVertex(true), fragment: batchFragment(true, false) },
    { id: 'quad-textures-emissive-sdr', vertex: batchVertex(true), fragment: batchFragment(true, true) },
    { id: 'quad-wide', vertex: batchVertex(false, 32), fragment: batchFragment(false, false, 32) },
    { id: 'quad-wide-emissive', vertex: batchVertex(true, 32), fragment: batchFragment(true, false, 32) },
    { id: 'quad-wide-emissive-sdr', vertex: batchVertex(true, 32), fragment: batchFragment(true, true, 32) },
    { id: 'quad-stock', vertex: quadVertex(false), fragment: quadFragment(false) },
    { id: 'quad-emissive-sdr', vertex: quadVertex(true), fragment: quadFragment(true, undefined, true) },
    { id: 'shapes', vertex: SHAPE_GL_VERTEX, fragment: SHAPE_GL_FRAGMENT },
    { id: 'forward-stock', vertex: forwardVertexGlsl(stock, attributes), fragment: forwardFragmentGlsl(stock) },
    { id: 'forward-grid', vertex: forwardVertexGlsl(stock, attributes), fragment: irradianceGridGlsl(forwardFragmentGlsl(stock)) },
    { id: 'forward-probe-boxes', vertex: forwardVertexGlsl(stock, attributes), fragment: irradianceGridGlsl(forwardFragmentGlsl(stock), false, glGridCell() + PROBE_BOXES_GLSL) },
    { id: 'forward-volume-glass', vertex: forwardVertexGlsl(glass, attributes), fragment: volumeForwardGlsl(forwardFragmentGlsl(glass), true, false) },
    { id: 'taa', vertex: OUTPUT_VERTEX_GLSL, fragment: TAA_FRAGMENT_GLSL },
    { id: 'taa-velocity', vertex: OUTPUT_VERTEX_GLSL, fragment: TAA_VELOCITY_FRAGMENT_GLSL },
    { id: 'taa-movers', vertex: taaMoversVertexGlsl(0, attributes), fragment: TAA_MOVERS_FRAGMENT_GLSL },
    { id: 'taa-movers-skinned-morph-stretch', vertex: taaMoversVertexGlsl(MOVER_SKINNED | MOVER_MORPH | MOVER_STRETCH,
      glVertexLayout('skinned').glsl), fragment: TAA_MOVERS_FRAGMENT_GLSL },
    { id: 'output', vertex: OUTPUT_VERTEX_GLSL, fragment: outputFragmentGlsl(false) },
    { id: 'output-transparent-sdr', vertex: OUTPUT_VERTEX_GLSL, fragment: outputFragmentGlsl(true, true) },
    { id: 'volume-coverage', vertex: VOLUME_VERTEX_GLSL, fragment: VOLUME_COVERAGE_GLSL },
  ];
  for (const [mode, enabled] of [['single', false], ['multisample', true]] as const) {
    wgsl.push({ id: `volume-march-${mode}`, wgsl: volumeMarchWgsl(enabled, true, true, true) },
      { id: `volume-local-${mode}`, wgsl: volumeMarchWgsl(enabled, true, true, true, true) },
      { id: `volume-composite-${mode}`, wgsl: volumeCompositeWgsl(enabled, true) });
  }
  for (const [mode, sdr] of [['hdr', false], ['sdr', true]] as const) {
    glsl.push({ id: `volume-march-${mode}`, vertex: VOLUME_VERTEX_GLSL, fragment: volumeMarchGlsl(sdr, true, true) },
      { id: `volume-local-${mode}`, vertex: VOLUME_VERTEX_GLSL, fragment: volumeMarchGlsl(sdr, true, true, true) },
      { id: `volume-composite-${mode}`, vertex: VOLUME_VERTEX_GLSL, fragment: volumeCompositeGlsl(sdr, true) });
  }
  // The encoders of pictures compressed while they load (TextureOptions.compress).
  for (const family of ['bc', 'astc'] as const) wgsl.push({ id: `block-encoder-${family}`, wgsl: blockEncoderWgsl(family) });
  for (const kernel of ['bc7', 'bc5', 'astc', 'astcNormal'] as const) {
    glsl.push({ id: `block-encoder-${kernel}`, vertex: BLOCK_VERTEX_GLSL, fragment: blockEncoderGlsl(kernel) });
  }
  // zorzajs/materials: the ready-made looks composed into the forward shaders they draw with (the matcap unlit).
  for (const [hook, features, word] of [[toon(), 0, 0], [rim(), 0, 0], [matcap(), MODULE_EXTENDED, UNLIT | TEX_BASE]] as const) {
    const def = { id: 1, ...checkHookDesc(hook, new Set(HOOK_ENGINE_NAMES)) };
    const o = optionsOf(word, 0, 0);
    const { vertex, fragment } = hookForwardGlsl(forwardVertexGlsl(o, attributes), forwardFragmentGlsl(o), def);
    wgsl.push({ id: `forward-preset-${hook.name}`, wgsl: hookForwardWgsl(forwardModuleWgsl(features), def) });
    glsl.push({ id: `forward-preset-${hook.name}`, vertex, fragment });
  }
  // The forward texts that write what zorzajs/screen-effects reads: each edit, with each set of outputs.
  for (const [name, text] of screenInputCases()) {
    for (const inputs of [1, 2, 3]) wgsl.push({ id: `screen-inputs-${inputs}-${name.replaceAll(/\W+/g, '-')}`, wgsl: screenInputsWgsl(text(), inputs) });
  }
  // An alpha-hashed material under a fading cutoff: two callers of one ordered dither, declared once.
  createCutoffs({ size: { hideBelow: 1, showAbove: 2 }, fade: true }, undefined, CONDITIONS);
  wgsl.push({ id: 'forward-alpha-hash-cutoff', wgsl: frameSpecializedWgsl(forwardStatesWgsl(forwardModuleWgsl(0), FEATURE_HASH), FRAME_CUTOFF_FADE, 'forward') });
  const hashed = optionsOf(0, 0, 1, false, 0, FEATURE_HASH);
  glsl.push({ id: 'forward-alpha-hash-cutoff', ...cutFadeGlsl(forwardVertexGlsl(hashed, attributes), forwardStatesGlsl(forwardFragmentGlsl(hashed), FEATURE_HASH)) });
  return { wgsl, glsl };
}

function validate(command: string, args: string[], label: string): void {
  const result = spawnSync(command, args, { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`${label}: ${result.error?.message ?? [result.stdout, result.stderr].filter(Boolean).join('\n').trim()}`);
}

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'zorza-shaders-'));
  const { wgsl, glsl } = shaderValidationCases();
  const hook = checkScreenHookDesc(await loadWaterHook(), new Set(SCREEN_ENGINE_NAMES));
  // The water hook reads depth, so the engine draws it as a pass of its own before the temporal resolve.
  wgsl.push({ id: 'screen-depth-water', wgsl: composeScreenDepthPass(hook, false) },
    { id: 'screen-depth-water-transparent', wgsl: composeScreenDepthPass(hook, true) });
  glsl.push({ id: 'screen-depth-water', vertex: OUTPUT_VERTEX_GLSL, fragment: composeGlScreenDepthPass(hook, false, false) },
    { id: 'screen-depth-water-transparent-sdr', vertex: OUTPUT_VERTEX_GLSL, fragment: composeGlScreenDepthPass(hook, true, true) });
  try {
    for (const shader of wgsl) {
      const file = join(dir, `${shader.id}.wgsl`);
      writeFileSync(file, shader.wgsl);
      validate(process.env.NAGA ?? 'naga', [file], `WGSL ${shader.id}`);
    }
    for (const shader of glsl) {
      const vertex = join(dir, `${shader.id}.vert`), fragment = join(dir, `${shader.id}.frag`);
      writeFileSync(vertex, shader.vertex);
      writeFileSync(fragment, shader.fragment);
      // Link ES stages without translating to SPIR-V, which would impose Vulkan-specific GLSL requirements.
      validate(process.env.GLSLANG_VALIDATOR ?? 'glslangValidator', ['-l', vertex, fragment], `GLSL ES ${shader.id}`);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
  console.log(`Validated ${wgsl.length} WGSL modules and compiled and linked ${glsl.length} GLSL ES programs.`);
}

if (import.meta.main) await main();
