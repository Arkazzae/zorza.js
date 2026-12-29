// Particles on WebGL 2 (ARCHITECTURE §18): the shared CPU side (particle-system.ts) writing into a scene's GL
// tables and blocks, and the frame's draws at the end of the main pass, after the blended items, as forward-pass.ts
// LateDraws draws them on WebGPU: one instanced strip of 4 vertices a visible emitter, far to near.
//
// Per kind: an RGBA32UI records table (two texels a particle: the WGSL record's two vec4, the seed bits intact), its
// parameter block (ParticleKindStruct) in a uniform buffer, and for a sorted kind an R32UI order table; per scene the
// clock block. Everything is made when the scene's particles are made, in the scene's memory scope; the programs
// (shaders/gl/particles.glsl.ts), one per set of kind features, are the renderer's (GlPrograms.particles), compiled
// then, together, and kept for later scenes. A soft kind also has its soft twin, which fades against part A's depth on
// the frames the renderer made it (GlParticleHost.soft; its hard twin otherwise). The renderer reaches
// them through GlRenderScene.effects (gl/scene.ts GlSceneEffects); this module loads no WGSL.

import { checkSceneOpen } from '../render/backend.ts';
import type { HeldTextures } from '../render/texture-holders.ts';
import { fail } from '../core/assert.ts';
import { dropProgram, finishProgram, programsSettled, startProgram, type StartedProgram } from '../gpu/gl.ts';
import type { GlBuffer, GpuMemory } from '../gpu/resources.ts';
import { createGlBuffer } from '../gpu/resources-gl.ts';
import { FrameStruct } from '../render/material-layout.ts';
import { PARTICLE_RECORD_FLOATS, ParticleFrameStruct, ParticleKindStruct } from '../render/particle-layout.ts';
import type { GlParticleHost } from '../render/gl/renderer.ts';
import { FRAME_BINDING, type GlParticleProgram, type GlPrograms } from '../render/gl/programs.ts';
import type { GlRenderScene, GlSceneEffects } from '../render/gl/scene.ts';
import { createGlTable, writeGlTable, type GlTable } from '../render/gl/tables.ts';
import {
  PARTICLE_CLOCK_BINDING, PARTICLE_KIND_BINDING, PARTICLE_SAMPLERS, particleFragmentGlsl, particleKey, particleVertexGlsl,
  UNIT_PARTICLE_DEPTH, UNIT_PARTICLE_ORDER, UNIT_PARTICLE_RECORDS, UNIT_PARTICLE_SPRITE, type ParticleGlslOptions,
} from '../../shaders/gl/particles.glsl.ts';
import { UNIT_AMBIENT, UNIT_LIGHTS, UNIT_OPAQUE_COLOR, UNIT_SHADOW, UNIT_VOLUME_COLOR, type ForwardGlslOptions } from '../../shaders/gl/forward.glsl.ts';
import { GL_IRRADIANCE_BOXES, GL_IRRADIANCE_SET } from '../render/gl/program-store.ts';
import type { Kind } from './particle-kinds.ts';
import { compileKinds, createParticleSystem, type ParticleKinds, type ParticleSystemCore, type ParticleWriter } from './particle-system.ts';

/** irradiance-grid.glsl.ts UNIT_IRRADIANCE_GRID, whose text loads only for a scene with a grid. */
const UNIT_IRRADIANCE_GRID = 31;
// The lines irradiance-grid.glsl.ts irradianceGridGlsl edits.
const GRID_SKELETON = `vec3 shadeSurface(
  if (!lightmapped && frame.time.w == 0.0)
  indirectDiffuse = lm;
  indirectDiffuse = textureLod(ambientCube, N, 0.0).rgb;`;

/** A scene's particles on WebGL 2: the CPU side, and the draw gl/renderer.ts makes at the end of the main pass. */
export interface GlParticleSystem extends ParticleSystemCore, GlSceneEffects {}

interface KindGl {
  readonly records: GlTable;
  readonly order: GlTable | null;
  readonly params: GlBuffer;
  /** The kind's scene texture, read from the scene at each draw as a scene edit may replace it; −1: none. */
  readonly texture: number;
  readonly program: GlParticleProgram;
  readonly volumeFade: boolean;
  /** A soft kind's twin that fades against part A's depth; null for the others. */
  readonly softProgram: GlParticleProgram | null;
  readonly lit: boolean;
}

const RECORD_BYTES = PARTICLE_RECORD_FLOATS * 4;

/** A kind's program options in `scene` (its hard twin's). */
function optionsOf(k: Kind, scene: GlRenderScene, rangeCompressed: boolean, grid: number): ParticleGlslOptions {
  // A lit kind under a sun that casts reads its cascades.
  const sun = k.features.lit && scene.shadows.cascadeEntry >= 0;
  const f = k.features;
  return {
    sorted: f.sorted, velocity: f.velocity, sheet: f.sheet, ground: f.ground, drag: f.drag, turbulence: f.turbulence, lit: f.lit,
    // Display colour is the scene's target, every kind's (particle-gpu.ts), fogged or not.
    textured: f.textured, fog: f.fog, displayColor: scene.fog?.space === 'srgb', soft: false, rangeCompressed, grid, sun, forces: f.forces, volumeFade: scene.volumes?.caps.fade === true && k.volumeFade,
  };
}

/**
 * Builds a scene's particles from its kinds (load time): compiles the programs the renderer does not have yet, all at
 * once, and makes the tables and blocks in the scene's scope. Fails with an EngineError naming the kind and field on
 * a description it cannot draw.
 */
export async function createGlParticles(
  host: GlParticleHost, scene: GlRenderScene, descs: ParticleKinds,
): Promise<GlParticleSystem> {
  const mem: GpuMemory = scene.mem;
  checkSceneOpen(mem, 'particles');
  const gl = host.record.gl, programs = host.programs;
  const kinds = compileKinds(descs, scene.textures.length, scene.fog !== null, host.soft());
  // Loaded with the first scene that has a lit kind.
  const lamps = kinds.some(k => k.features.lit) ? await import('../../shaders/gl/particles-lit.glsl.ts') : null;
  const gridMode = lamps === null ? 0 : scene.irradianceGrid?.mode ?? 0;
  // The kinds' key: 0 none, 1 one grid, 2 a set, 3 probe boxes.
  const gridKind = gridMode === 0 ? 0 : (gridMode & GL_IRRADIANCE_BOXES) !== 0 ? 3 : (gridMode & GL_IRRADIANCE_SET) !== 0 ? 2 : 1;
  // The scene's grid has set the edit of the forward texts, which puts the grid's functions before shadeSurface:
  // importing their module here would split it off every page with a grid.
  const grid = gridMode === 0 ? '' : programs.irradianceText!
    .fragment(gl, GRID_SKELETON, { irradianceGrid: gridMode } as ForwardGlslOptions, 0).split('vec3 shadeSurface(')[0];
  // Loaded with the first scene that has a kind with forces.
  const forces = kinds.some(k => k.features.forces) ? (await import('./particle-forces.ts')).createParticleForces() : null;
  const push = forces !== null ? await import('../../shaders/gl/particles-forces.glsl.ts') : null;
  checkSceneOpen(mem, 'particles');
  // A scene with a lamp of another decay has lit programs of its own: 16 beside the grid's kind, a bit of the key.
  const options = kinds.map(k => optionsOf(k, scene, programs.rangeCompressed, k.features.lit ? gridKind + (scene.lights.decay ? 16 : 0) : 0));
  const softOptions = kinds.map((k, i) => (k.features.soft ? { ...options[i], soft: true } : null));
  const started = new Map<number, StartedProgram>();
  for (const o of [...options, ...softOptions]) {
    if (o === null) continue;
    const key = particleKey(o);
    if (programs.particles.has(key) || started.has(key)) continue;
    const vertex = o.forces === true ? push!.particleForceVertexGlsl(particleVertexGlsl(o)) : particleVertexGlsl(o);
    const fragment = o.lit ? lamps!.particleLampFragmentGlsl(particleFragmentGlsl(o), o.sun === true) : particleFragmentGlsl(o);
    started.set(key, startProgram(gl, `particles ${key}`, (scene.lights.decay ?? String)(o.lit ? lamps!.particleLampVertexGlsl(vertex, grid, o.sun === true) : vertex),
      o.volumeFade ? programs.volumeGlass!.volumeParticleGlsl(fragment) : fragment));

  }
  const pending = [...started];
  try {
    await programsSettled(gl, programs.parallel, [...started.values()], () => mem.parent!.released);
    checkSceneOpen(mem, 'particles');
    while (pending.length > 0) {
      const [key, s] = pending.shift()!;
      // A load that overlapped this one may have finished the same key first.
      if (programs.particles.has(key)) dropProgram(gl, s);
      else programs.particles.set(key, finishParticleProgram(programs, s));
    }
  } catch (error) {
    // The failed one is deleted (finishProgram); the ones after it are not.
    for (const [, s] of pending) dropProgram(gl, s);
    throw error;
  }

  const kindGl: KindGl[] = kinds.map((k, i) => {
    const records = createGlTable(host.record, mem, `particles.${k.name}.records`, 'uint', k.maxEmitters * k.capacity * 2, host.maxTableRows);
    const order = k.features.sorted ? createGlTable(host.record, mem, `particles.${k.name}.order`, 'word', k.maxEmitters * k.capacity, host.maxTableRows) : null;
    const params = createGlBuffer(host.record, mem, `particles.${k.name}.params`, ParticleKindStruct.size, gl.UNIFORM_BUFFER);
    gl.bufferSubData(gl.UNIFORM_BUFFER, 0, k.params);
    const sprite = k.features.textured ? scene.textures[k.texture] ?? fail(`particles: kind ${k.name}'s texture ${k.texture} is not in the scene`) : null;
    if (sprite?.target !== undefined) fail(`particles: kind ${k.name}'s texture ${k.texture} is a typed texture; a sprite takes a 2D one`);
    if (sprite !== null) ((scene.textures as HeldTextures).holders ??= []).push({ texture: k.texture, what: `particle kind '${k.name}'`, follows: true });
    const soft = softOptions[i];
    return {
      records, order, params, texture: k.features.textured ? k.texture : -1, volumeFade: options[i].volumeFade === true, program: programs.particles.get(particleKey(options[i]))!,
      softProgram: soft !== null ? programs.particles.get(particleKey(soft))! : null,
      lit: k.features.lit,
    };
  });
  const clock = createGlBuffer(host.record, mem, 'particles.clock', ParticleFrameStruct.size, gl.UNIFORM_BUFFER);
  gl.bindBuffer(gl.UNIFORM_BUFFER, null);

  const writer: ParticleWriter = {
    records(kind, first, count, data) {
      writeGlTable(gl, kindGl[kind].records, first * RECORD_BYTES, data.buffer, data.byteOffset + first * RECORD_BYTES, count * RECORD_BYTES);
    },
    clock(data) {
      gl.bindBuffer(gl.UNIFORM_BUFFER, clock.handle);
      gl.bufferSubData(gl.UNIFORM_BUFFER, 0, data, 0, ParticleFrameStruct.size >> 2);
      gl.bindBuffer(gl.UNIFORM_BUFFER, null);
    },
    order(kind, first, count, data) {
      writeGlTable(gl, kindGl[kind].order!, first * 4, data.buffer, data.byteOffset + first * 4, count * 4);
    },
  };
  const names = [...new Set([...options, ...softOptions].flatMap(o => (o !== null ? [`particles ${particleKey(o)}`] : [])))];
  const system = createParticleSystem(kinds, scene.dynamic, host.stats, writer, names, forces) as GlParticleSystem;
  (system as { draw: GlParticleSystem['draw'] }).draw = (vao, depth) => {
    const st = system.debug;
    if (st === null || st.drawN === 0 || host.record.lost) return;
    gl.bindVertexArray(vao);
    if (depth !== null) {
      // Read with texelFetch: no sampler, no comparison.
      gl.activeTexture(gl.TEXTURE0 + UNIT_PARTICLE_DEPTH);
      gl.bindTexture(gl.TEXTURE_2D, depth.handle);
      gl.bindSampler(UNIT_PARTICLE_DEPTH, null);
    }
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.depthMask(false);
    gl.disable(gl.CULL_FACE);
    gl.bindBufferBase(gl.UNIFORM_BUFFER, PARTICLE_CLOCK_BINDING, clock.handle);
    if (gridKind !== 0) scene.irradianceGrid!.bind!();
    let volumeBound = false;
    let lastKind = -1, lastProgram: GlParticleProgram | null = null;
    for (let i = 0; i < st.drawN; i++) {
      const k = st.kindOf[st.drawSlot[i]], kg = kindGl[k];
      const program = depth !== null && kg.softProgram !== null ? kg.softProgram : kg.program;
      if (kg.volumeFade && !volumeBound) {
        const coverage = scene.volumes!.coverage!;
        gl.activeTexture(gl.TEXTURE0 + UNIT_OPAQUE_COLOR);
        gl.bindTexture(gl.TEXTURE_2D, coverage[0]);
        gl.bindSampler(UNIT_OPAQUE_COLOR, null);
        gl.activeTexture(gl.TEXTURE0 + UNIT_VOLUME_COLOR);
        gl.bindTexture(gl.TEXTURE_2D, coverage[1]);
        gl.bindSampler(UNIT_VOLUME_COLOR, null);
        volumeBound = true;
      }
      if (k !== lastKind) {
        lastKind = k;
        if (program !== lastProgram) {
          lastProgram = program;
          gl.useProgram(program.program);
          if (forces !== null && program.forces !== null) gl.uniform4fv(program.forces, forces.data);
        }
        gl.bindBufferBase(gl.UNIFORM_BUFFER, PARTICLE_KIND_BINDING, kg.params.handle);
        gl.activeTexture(gl.TEXTURE0 + UNIT_PARTICLE_RECORDS);
        gl.bindTexture(gl.TEXTURE_2D, kg.records.texture.handle);
        gl.bindSampler(UNIT_PARTICLE_RECORDS, null);
        if (kg.order !== null) {
          gl.activeTexture(gl.TEXTURE0 + UNIT_PARTICLE_ORDER);
          gl.bindTexture(gl.TEXTURE_2D, kg.order.texture.handle);
          gl.bindSampler(UNIT_PARTICLE_ORDER, null);
        }
        if (kg.texture >= 0) {
          gl.activeTexture(gl.TEXTURE0 + UNIT_PARTICLE_SPRITE);
          gl.bindTexture(gl.TEXTURE_2D, scene.textures[kg.texture]!.handle);
          gl.bindSampler(UNIT_PARTICLE_SPRITE, host.sampler);
        }
      }
      gl.uniform1ui(program.firstInstance, st.drawFirst[i]);
      if (kg.lit) gl.uniform1ui(program.lightMask, st.masks[k][st.localOf[st.drawSlot[i]]]);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, st.drawCount[i]);
    }
    gl.disable(gl.BLEND);
    gl.depthMask(true);
  };
  return system;
}

/** Checks a started particle program and points its blocks and samplers at their bindings and units. */
function finishParticleProgram(p: GlPrograms, s: StartedProgram): GlParticleProgram {
  const gl = p.gl, program = finishProgram(gl, s);
  gl.useProgram(program);
  for (const [name, binding] of [[FrameStruct.name, FRAME_BINDING], [ParticleKindStruct.name, PARTICLE_KIND_BINDING], [ParticleFrameStruct.name, PARTICLE_CLOCK_BINDING]] as const) {
    const block = gl.getUniformBlockIndex(program, name);
    if (block !== gl.INVALID_INDEX) gl.uniformBlockBinding(program, block, binding);
  }
  for (const [name, unit] of [...PARTICLE_SAMPLERS, ['lights', UNIT_LIGHTS], ['ambientCube', UNIT_AMBIENT], ['shadowAtlas', UNIT_SHADOW], ['irradianceGrid', UNIT_IRRADIANCE_GRID]] as const) {
    const at = gl.getUniformLocation(program, name);
    if (at !== null) gl.uniform1i(at, unit);
  }
  p.volumeGlass?.bindGlVolumeGlass(gl, program, p.volumeDivisor);
  const interval = gl.getUniformLocation(program, 'volumeInterval');
  if (interval !== null) gl.uniform1i(interval, UNIT_VOLUME_COLOR);
  const firstInstance = gl.getUniformLocation(program, 'firstInstance') ?? fail(`${s.label}: the program has no firstInstance uniform`);
  return { program, firstInstance, lightMask: gl.getUniformLocation(program, 'lightMask'), forces: gl.getUniformLocation(program, 'forces') };
}
