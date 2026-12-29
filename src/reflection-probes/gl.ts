// Reflection probes on the WebGL 2 renderer: the half of `zorzajs/reflection-probes` that createReflectionProbes loads.
//
// A scene with probes draws with a forward mode of its own (GL_REFLECTIONS over the mode it was built with), whose
// fragment texts carry the probe edit (shaders/gl/reflection-probes.glsl.ts). Its two textures, the table and the array
// of probes, take two texture units the scene's forward programs do not sample; they are bound before the opaque draws
// of every frame.

import { fail } from '../core/assert.ts';
import { finishPrograms, startProgram } from '../gpu/gl.ts';
import { COUNT_NONE, record } from '../gpu/resources.ts';
import { createGlTexture } from '../gpu/resources-gl.ts';
import { glBakedMaps } from '../render/gl/environment-bake.ts';
import {
  dropVariants, ensureVariant, finishVariants, fragmentSamplers, GL_IRRADIANCE_GRID, GL_REFLECTIONS, glVariantTable, planVariant, startVariants,
  type GlPrograms, type GlVariant,
} from '../render/gl/programs.ts';
import type { FeatureTable } from '../render/forward-variants.ts';
import type { GlBackend } from '../render/gl/renderer.ts';
import type { GlRenderScene } from '../render/gl/scene.ts';
import type { Environment } from '../render/environments.ts';
import {
  REFLECTION_FILL_FRAGMENT_GLSL, REFLECTION_FILL_VERTEX_GLSL, reflectionProbesGlsl, ROOM_DATA_UNIFORM, ROOM_DATA_WIDTH,
  ROOM_PROBES_UNIFORM,
} from '../../shaders/gl/reflection-probes.glsl.ts';
import type { ReflectionAttach, ReflectionHalf } from './create.ts';
import { fillLod, fillTaps } from './fill.ts';
import { reflectionLevels } from './set.ts';

/**
 * Units a forward program may leave free, in the order they are taken: the split frame's opaque colour, the hook
 * textures from the last, then the units of maps a scene may not have. 31 is the irradiance grid's.
 */
const UNITS: readonly number[] = [21, 30, 29, 28, 27, 26, 25, 24, 23, 22, 20, 19, 17, 16, 15, 14];

interface Units { readonly table: number; readonly probes: number }

// The programs are the engine's and shared by its scenes, so the two units are chosen once for an engine.
const chosen = new WeakMap<GlPrograms, Units>();

/** The texture units a sampler of the scene's forward programs points at. */
function sampledUnits(gl: WebGL2RenderingContext, scene: GlRenderScene): Set<number> {
  const units = new Set<number>(), seen = new Set<WebGLProgram>();
  scene.variants.forEach(({ program: { program } }) => {
    if (seen.has(program)) return;
    seen.add(program);
    const source = (gl.getAttachedShaders(program) ?? []).map((s) => gl.getShaderSource(s) ?? '').join('');
    const declared = new Set([...source.matchAll(/uniform\s+(?:\w+p\s+)?[iu]?sampler\w+\s+(\w+)/g)].map((m) => m[1]));
    const active = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS) as number;
    for (let i = 0; i < active; i++) {
      // Null on a lost context.
      const info = gl.getActiveUniform(program, i);
      if (!info || info.name === ROOM_DATA_UNIFORM || info.name === ROOM_PROBES_UNIFORM) continue;
      const name = info.name.replace('[0]', '');
      if (!declared.has(name)) continue;
      for (let k = 0; k < info.size; k++) {
        const at = gl.getUniformLocation(program, info.size > 1 ? `${name}[${k}]` : info.name);
        if (at !== null) units.add(gl.getUniform(program, at) as number);
      }
    }
  });
  return units;
}

/** Refused by name where a variant of the scene would declare more fragment samplers than a stage takes. */
function checkSamplers(programs: GlPrograms, features: FeatureTable, scene: GlRenderScene, variants: readonly number[], limit: number): void {
  for (const v of variants) {
    const { forward, hook } = planVariant(programs, features, v, 'createReflectionProbes', scene.environment.ggx, scene.forwardMode | GL_REFLECTIONS);
    // The irradiance grid's sampler is not in the count: the grid adds it beside (render/gl/irradiance-grid.ts).
    const grid = (forward.irradianceGrid! & GL_IRRADIANCE_GRID) !== 0 ? 1 : 0;
    const taken = fragmentSamplers(forward, hook?.textures.length ?? 0) + grid;
    if (taken > limit) {
      fail(`createReflectionProbes: probes add 2 fragment texture units, and a material of the scene would then take ${taken} of this WebGL 2 context's ${limit}`);
    }
  }
}

const edited = new WeakSet<GlPrograms>();

/**
 * Puts the probe edit behind the cutoff fade's in the programs' last edit of a forward program's texts
 * (GlPrograms.cutFade), and keeps it there when a scene with a fade sets that slot later. Last, because the edits before
 * it find the environment's samples as the stock text writes them.
 */
function editTexts(programs: GlPrograms): void {
  if (edited.has(programs)) return;
  edited.add(programs);
  let fade = programs.cutFade;
  const both: NonNullable<GlPrograms['cutFade']> = (texts, features2) => {
    const faded = fade?.(texts, features2) ?? texts;
    return (features2 & GL_REFLECTIONS) !== 0 ? { vertex: faded.vertex, fragment: reflectionProbesGlsl(faded.fragment) } : faded;
  };
  Object.defineProperty(programs, 'cutFade', { get: () => both, set: (next: GlPrograms['cutFade']) => { fade = next; } });
}

/** Gives `scene` its probe programs, textures and frame hook. A load step. */
export async function attachGlProbes(backend: GlBackend, scene: GlRenderScene, attach: ReflectionAttach): Promise<ReflectionHalf> {
  const { programs, features, record: context } = backend.particleHost, gl = context.gl;
  if (gl.getExtension('EXT_color_buffer_float') === null) {
    fail('createReflectionProbes: probes are filled by drawing into float textures, which WebGL 2 does only with EXT_color_buffer_float');
  }
  const variants: number[] = [];
  scene.variants.forEach((_, v) => variants.push(v));
  checkSamplers(programs, features, scene, variants, gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS) as number);
  const used = sampledUnits(gl, scene), taken = programs.units ??= new Set<number>();
  let units = chosen.get(programs);
  if (units === undefined) {
    const combined = gl.getParameter(gl.MAX_COMBINED_TEXTURE_IMAGE_UNITS) as number;
    const free = UNITS.filter((unit) => unit < combined && !used.has(unit) && !taken.has(unit));
    if (free.length < 2) fail('createReflectionProbes: the scene\'s materials leave no two texture units free on WebGL 2');
    chosen.set(programs, units = { table: free[0], probes: free[1] });
    taken.add(units.table).add(units.probes);
  } else if (used.has(units.table) || used.has(units.probes)) {
    fail('createReflectionProbes: this scene\'s materials sample the texture units another scene\'s probes took on WebGL 2');
  }
  editTexts(programs);
  const { table: tableUnit, probes: probesUnit } = units;

  const mode = scene.forwardMode | GL_REFLECTIONS, custom = scene.environment.ggx;
  try {
    const batch = startVariants(programs, features, variants, 'createReflectionProbes', custom, false, mode);
    try {
      await finishVariants(programs, batch, scene.mem);
    } finally {
      dropVariants(programs, batch);
    }
    for (const v of variants) ensureVariant(programs, features, v, 'createReflectionProbes', custom, mode);
  } catch (error) {
    if (scene.mem.released) fail('createReflectionProbes: the scene was destroyed while the probes loaded');
    fail(`createReflectionProbes: the programs could not be made (probes add two fragment samplers): ${error instanceof Error ? error.message : String(error)}`);
  }

  const { size, max } = attach, levels = reflectionLevels(size);
  const rows = Math.ceil(attach.floats / (ROOM_DATA_WIDTH * 4));
  gl.activeTexture(gl.TEXTURE0 + units.table);
  const table = createGlTexture(context, scene.mem, { label: 'reflection probe table', width: ROOM_DATA_WIDTH, height: rows, internalFormat: gl.RGBA32F, bytesPerTexel: 16 }, 'buffer').handle;
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.activeTexture(gl.TEXTURE0 + units.probes);
  const probes = createGlTexture(context, scene.mem, {
    label: 'reflection probes', width: size, height: size, layers: max, levels, target: gl.TEXTURE_2D_ARRAY,
    internalFormat: gl.RGBA16F, bytesPerTexel: 8,
  }).handle;

  const program = finishPrograms(gl, [startProgram(gl, 'reflection probe fill', REFLECTION_FILL_VERTEX_GLSL, REFLECTION_FILL_FRAGMENT_GLSL)])[0];
  gl.useProgram(program);
  gl.uniform1i(gl.getUniformLocation(program, 'sourceCube'), 0);
  const fillAt = gl.getUniformLocation(program, 'fill');
  const framebuffer = gl.createFramebuffer() ?? fail('createReflectionProbes: WebGL could not create a framebuffer (context lost?)');
  const vao = gl.createVertexArray() ?? fail('createReflectionProbes: WebGL could not create a vertex array (context lost?)');
  const sampler = (): WebGLSampler => {
    const s = gl.createSampler() ?? fail('createReflectionProbes: WebGL could not create a sampler (context lost?)');
    gl.samplerParameteri(s, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.samplerParameteri(s, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.samplerParameteri(s, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.samplerParameteri(s, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return s;
  };
  const probeSampler = sampler(), sourceSampler = sampler();
  record(scene.mem, {
    label: 'reflection probe objects', gl,
    destroy() {
      if (context.lost) return;
      gl.deleteProgram(program);
      gl.deleteFramebuffer(framebuffer);
      gl.deleteVertexArray(vao);
      gl.deleteSampler(probeSampler);
      gl.deleteSampler(sourceSampler);
    },
  }, COUNT_NONE, 0);

  const roomed = glVariantTable(programs, custom, mode);
  Object.assign(scene, { forwardMode: mode, variants: roomed });
  Object.assign(scene.dynamicResources, { pipelines: roomed });
  // A program's samplers are pointed at the two units before its first draw: those of now, and an edit's later.
  const pointed = new WeakSet<WebGLProgram>();
  let linked = 0;
  const point = ({ program: { program: made } }: GlVariant): void => {
    if (pointed.has(made)) return;
    pointed.add(made);
    gl.useProgram(made);
    gl.uniform1i(gl.getUniformLocation(made, ROOM_DATA_UNIFORM), tableUnit);
    gl.uniform1i(gl.getUniformLocation(made, ROOM_PROBES_UNIFORM), probesUnit);
  };
  scene.reflections = (): void => {
    if (programs.forward.size !== linked) {
      linked = programs.forward.size;
      // The scene's table of now: an extension attached after this one linked programs of its own into another.
      scene.variants.forEach(point);
    }
    gl.activeTexture(gl.TEXTURE0 + units.probes);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, probes);
    gl.bindSampler(units.probes, probeSampler);
    gl.activeTexture(gl.TEXTURE0 + units.table);
    gl.bindTexture(gl.TEXTURE_2D, table);
    gl.bindSampler(units.table, null);
  };

  const uniform = new Float32Array(16);
  return {
    fill(slot: number, environment: Environment, axes: Float32Array): void {
      if (typeof environment !== 'object' || environment === null) fail('reflection probe: give an environment of engine.createEnvironment');
      // Fails for one destroyed or of another engine.
      backend.holdEnvironment(environment)();
      const maps = glBakedMaps.get(environment) ?? fail('reflection probe: the default studio is not a room; give an environment of engine.createEnvironment');
      const { cube, maxMip } = maps.binding;
      gl.disable(gl.BLEND);
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.CULL_FACE);
      gl.disable(gl.SCISSOR_TEST);
      gl.bindVertexArray(vao);
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
      gl.useProgram(program);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_CUBE_MAP, cube.handle);
      gl.bindSampler(0, sourceSampler);
      uniform.set(axes.subarray(0, 12));
      for (let level = 0; level < levels; level++) {
        uniform[12] = size >> level;
        uniform[13] = fillLod(level, levels, maxMip);
        uniform[14] = fillTaps(level, size, cube.width, uniform[13]);
        gl.uniform4fv(fillAt, uniform);
        gl.viewport(0, 0, size >> level, size >> level);
        gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, probes, level, slot);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }
      gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, null, 0, 0);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.bindVertexArray(null);
      gl.useProgram(null);
      gl.bindTexture(gl.TEXTURE_CUBE_MAP, null);
      gl.bindSampler(0, null);
    },
    upload(data, from, to) {
      gl.activeTexture(gl.TEXTURE0 + units.table);
      gl.bindTexture(gl.TEXTURE_2D, table);
      // Whole texels, a row at a time.
      for (let texel = from >> 2, end = Math.ceil(to / 4); texel < end;) {
        const x = texel % ROOM_DATA_WIDTH, y = (texel / ROOM_DATA_WIDTH) | 0, width = Math.min(end - texel, ROOM_DATA_WIDTH - x);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, x, y, width, 1, gl.RGBA, gl.FLOAT, data, texel * 4);
        texel += width;
      }
    },
  };
}
