// Decals on the WebGL 2 renderer: the half of `zorzajs/decals` (index.ts) that createDecals loads.
//
// A scene with decals draws with a forward mode of its own (GL_DECALS over the mode it was built with), whose fragment
// texts carry the decal edit (shaders/gl/decals.glsl.ts). Its two textures, the pool's data and the pictures, take two
// texture units the scene's forward programs do not sample; they are bound before the opaque draws of every frame.

import { fail } from '../core/assert.ts';
import { createGlTexture } from '../gpu/resources-gl.ts';
import {
  dropVariants, ensureVariant, finishVariants, glVariantTable, startVariants, type GlPrograms, type GlVariant,
} from '../render/gl/programs.ts';
import type { FrameTime } from '../render/backend.ts';
import type { GlParticleHost } from '../render/gl/renderer.ts';
import type { GlRenderScene } from '../render/gl/scene.ts';
import { DECAL_DATA_UNIFORM, DECAL_DATA_WIDTH, DECAL_MAPS_UNIFORM, decalsGlsl } from '../../shaders/gl/decals.glsl.ts';
import type { DecalTextures } from './images.ts';
import type { DecalPool } from './pool.ts';

/** The forward mode bit of a scene with decals, beside the shaped lights' (src/lights/lamp-bits.ts). */
export const GL_DECALS = 1 << 27;

/**
 * Units a forward program may leave free, in the order they are taken: the split frame's opaque colour (which no
 * surface that takes decals samples), the hook textures from the last, then the units of maps a scene may not have.
 */
const UNITS: readonly number[] = [21, 30, 29, 28, 27, 26, 25, 24, 23, 22, 20, 19, 17, 16];

interface Units { readonly data: number; readonly maps: number }

// The programs are the engine's and shared by its scenes, so the two units are chosen once for an engine.
const chosen = new WeakMap<GlPrograms, Units>();

const edited = new WeakSet<GlPrograms>();

/**
 * Puts the decal edit behind the shaped lights' in the programs' one slot for an edit of a forward fragment text
 * (GlPrograms.lamp), and keeps it there when a scene with shaped lights sets that slot later.
 */
function editTexts(programs: GlPrograms): void {
  if (edited.has(programs)) return;
  edited.add(programs);
  let lamp = programs.lamp;
  const both = (text: string, features2: number): string => {
    const lit = lamp?.(text, features2) ?? text;
    return (features2 & GL_DECALS) !== 0 ? decalsGlsl(lit) : lit;
  };
  Object.defineProperty(programs, 'lamp', { get: () => both, set: (next: GlPrograms['lamp']) => { lamp = next; } });
}

/** The texture units the scene's forward programs sample. */
function sampledUnits(gl: WebGL2RenderingContext, scene: GlRenderScene): Set<number> {
  const samplers = new Set<number>([
    gl.SAMPLER_2D, gl.SAMPLER_3D, gl.SAMPLER_CUBE, gl.SAMPLER_2D_ARRAY, gl.SAMPLER_2D_SHADOW, gl.SAMPLER_2D_ARRAY_SHADOW,
    gl.SAMPLER_CUBE_SHADOW, gl.INT_SAMPLER_2D, gl.INT_SAMPLER_2D_ARRAY, gl.UNSIGNED_INT_SAMPLER_2D, gl.UNSIGNED_INT_SAMPLER_2D_ARRAY,
  ]);
  const used = new Set<number>(), seen = new Set<WebGLProgram>();
  scene.variants.forEach(({ program: { program } }) => {
    if (seen.has(program)) return;
    seen.add(program);
    const count = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS) as number;
    for (let i = 0; i < count; i++) {
      // Null on a lost context.
      const info = gl.getActiveUniform(program, i);
      if (!info || !samplers.has(info.type) || info.name === DECAL_DATA_UNIFORM || info.name === DECAL_MAPS_UNIFORM) continue;
      for (let k = 0; k < info.size; k++) {
        const at = gl.getUniformLocation(program, info.size > 1 ? info.name.replace('[0]', `[${k}]`) : info.name);
        if (at !== null) used.add(gl.getUniform(program, at) as number);
      }
    }
  });
  return used;
}

/** Gives `scene` its decal programs, textures and frame hook. A load step. */
export async function attachGlDecals(host: GlParticleHost, scene: GlRenderScene, time: FrameTime, pool: DecalPool, textures: DecalTextures): Promise<void> {
  const { programs, features, record } = host, gl = record.gl;
  const used = sampledUnits(gl, scene);
  let units = chosen.get(programs);
  if (units === undefined) {
    const taken = programs.units ??= new Set<number>();
    const free = UNITS.filter((unit) => !used.has(unit) && !taken.has(unit));
    if (free.length < 2) fail('createDecals: the scene\'s materials leave no two texture units free on WebGL 2');
    chosen.set(programs, units = { data: free[0], maps: free[1] });
    taken.add(units.data).add(units.maps);
  } else if (used.has(units.data) || used.has(units.maps)) {
    fail('createDecals: this scene\'s materials sample the texture units another scene\'s decals took on WebGL 2');
  }
  const { data: dataUnit, maps: mapsUnit } = units;
  editTexts(programs);

  const variants: number[] = [];
  scene.variants.forEach((_, v) => variants.push(v));
  const mode = scene.forwardMode | GL_DECALS, custom = scene.environment.ggx;
  try {
    const batch = startVariants(programs, features, variants, 'createDecals', custom, false, mode);
    try {
      await finishVariants(programs, batch, scene.mem);
    } finally {
      dropVariants(programs, batch);
    }
    for (const v of variants) ensureVariant(programs, features, v, 'createDecals', custom, mode);
  } catch (error) {
    if (scene.mem.released) fail('createDecals: the scene was destroyed while the decals loaded');
    fail(`createDecals: the programs could not be made (decals add two fragment samplers to every surface that takes them, and this device takes ${gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS)} a shader stage): ${error instanceof Error ? error.message : String(error)}`);
  }

  const rows = pool.data.length / (DECAL_DATA_WIDTH * 4);
  gl.activeTexture(gl.TEXTURE0 + dataUnit);
  const data = createGlTexture(record, scene.mem, { label: 'decals', width: DECAL_DATA_WIDTH, height: rows, internalFormat: gl.RGBA32F, bytesPerTexel: 16 }, 'buffer').handle;
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  const { size, layers, levels } = textures;
  gl.activeTexture(gl.TEXTURE0 + mapsUnit);
  const maps = createGlTexture(record, scene.mem, {
    label: 'decal maps', width: size, height: size, layers, levels: levels.length, target: gl.TEXTURE_2D_ARRAY,
    internalFormat: gl.SRGB8_ALPHA8, bytesPerTexel: 4,
  }).handle;
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  levels.forEach((bytes, level) => {
    const side = size >> level;
    gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, level, 0, 0, 0, side, side, layers, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
  });

  const table = glVariantTable(programs, custom, mode);
  Object.assign(scene, { forwardMode: mode, variants: table });
  Object.assign(scene.dynamicResources, { pipelines: table });
  // A program's samplers are pointed at the two units before its first draw: those of now, and an edit's later.
  const pointed = new WeakSet<WebGLProgram>();
  let linked = 0;
  const point = ({ program: { program } }: GlVariant): void => {
    if (pointed.has(program)) return;
    pointed.add(program);
    gl.useProgram(program);
    gl.uniform1i(gl.getUniformLocation(program, DECAL_DATA_UNIFORM), dataUnit);
    gl.uniform1i(gl.getUniformLocation(program, DECAL_MAPS_UNIFORM), mapsUnit);
  };
  scene.decalData = { unit: dataUnit, texture: data };
  scene.decals = (camera, view) => {
    pool.prepare(camera, time.time, view?.mask);
    if (programs.forward.size !== linked) {
      linked = programs.forward.size;
      // The scene's table of now: an extension attached after this one linked programs of its own into another.
      scene.variants.forEach(point);
    }
    gl.activeTexture(gl.TEXTURE0 + mapsUnit);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, maps);
    gl.bindSampler(mapsUnit, null);
    gl.activeTexture(gl.TEXTURE0 + dataUnit);
    gl.bindTexture(gl.TEXTURE_2D, data);
    gl.bindSampler(dataUnit, null);
    const from = pool.changed[0], to = pool.changed[1];
    if (to <= from) return;
    // Whole rows: the pool's buffer is a whole number of them.
    const row = Math.floor(from / (DECAL_DATA_WIDTH * 4)), end = Math.ceil(to / (DECAL_DATA_WIDTH * 4));
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, row, DECAL_DATA_WIDTH, end - row, gl.RGBA, gl.FLOAT, pool.data, row * DECAL_DATA_WIDTH * 4);
  };
}
