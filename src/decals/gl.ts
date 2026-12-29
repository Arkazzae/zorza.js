// Decals on the WebGL 2 renderer: the half of `zorzajs/decals` (index.ts) that createDecals loads.
//
// A scene with decals draws with a forward mode of its own (GL_DECALS over the mode it was built with), whose fragment
// texts carry the decal edit (shaders/gl/decals.glsl.ts). Its two textures, the pool's data and the pictures, take two
// texture units of the scene (render/gl/free-units.ts); they are bound before the opaque draws of every frame.

import { fail } from '../core/assert.ts';
import { createGlTexture } from '../gpu/resources-gl.ts';
import {
  dropVariants, ensureVariant, finishVariants, glVariantTable, startVariants, type GlPrograms,
} from '../render/gl/programs.ts';
import type { FrameTime } from '../render/backend.ts';
import type { GlParticleHost } from '../render/gl/renderer.ts';
import type { GlRenderScene } from '../render/gl/scene.ts';
import { DECAL_HOLDER, checkRoom, holdUnits, pointUnits } from '../render/gl/free-units.ts';
import { joinSceneLine } from '../render/scene-line.ts';
import { DECAL_DATA_UNIFORM, DECAL_DATA_WIDTH, DECAL_MAPS_UNIFORM, decalsGlsl } from '../../shaders/gl/decals.glsl.ts';
import type { DecalTextures } from './images.ts';
import type { DecalPool } from './pool.ts';

/** The forward mode bit of a scene with decals, beside the shaped lights' (src/lights/lamp-bits.ts). */
export const GL_DECALS = 1 << 27;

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

/** Gives `scene` its decal programs, textures and frame hook. A load step. */
export async function attachGlDecals(host: GlParticleHost, scene: GlRenderScene, time: FrameTime, pool: DecalPool, textures: DecalTextures): Promise<void> {
  // Behind the edit that is being prepared and ahead of the next one (scene-line.ts): it compiles for the mode set here.
  const place = joinSceneLine(scene);
  try {
    if (place.ahead !== null) {
      await place.ahead;
      if (scene.mem.released) fail('createDecals: the scene was destroyed while the decals loaded');
    }
    await attachNow(host, scene, time, pool, textures);
  } finally {
    place.leave();
  }
}

async function attachNow(host: GlParticleHost, scene: GlRenderScene, time: FrameTime, pool: DecalPool, textures: DecalTextures): Promise<void> {
  const { programs, features, record } = host, gl = record.gl;
  checkRoom(gl, scene, programs.hooks.list, 'the decals', 'createDecals');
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

  // Its data's unit, then its pictures' (free-units.ts).
  const held = holdUnits(gl, scene, programs.hooks.list, DECAL_HOLDER, 'the decals', [DECAL_DATA_UNIFORM, DECAL_MAPS_UNIFORM], 'createDecals');
  const [dataUnit, mapsUnit] = held.units;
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
  // The first-person layer puts an empty data texture on the data's unit while it draws.
  const tellLayer = (): void => { scene.decalData = { unit: held.units[0], texture: data }; };
  tellLayer();
  held.moved = tellLayer;
  // The data last: its unit stays the active one, for the upload below.
  held.bind = () => {
    const dataUnit = held.units[0], mapsUnit = held.units[1];
    gl.activeTexture(gl.TEXTURE0 + mapsUnit);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, maps);
    gl.bindSampler(mapsUnit, null);
    gl.activeTexture(gl.TEXTURE0 + dataUnit);
    gl.bindTexture(gl.TEXTURE_2D, data);
    gl.bindSampler(dataUnit, null);
  };
  scene.decals = (camera, view) => {
    pool.prepare(camera, time.time, view === undefined || view === null ? camera.mask : view.mask);
    pointUnits(gl, scene);
    held.bind!();
    const from = pool.changed[0], to = pool.changed[1];
    if (to <= from) return;
    // Whole rows: the pool's buffer is a whole number of them.
    const row = Math.floor(from / (DECAL_DATA_WIDTH * 4)), end = Math.ceil(to / (DECAL_DATA_WIDTH * 4));
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, row, DECAL_DATA_WIDTH, end - row, gl.RGBA, gl.FLOAT, pool.data, row * DECAL_DATA_WIDTH * 4);
  };
}
