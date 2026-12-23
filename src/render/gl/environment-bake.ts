// Custom HDR environments on the WebGL 2 renderer (RFC 23, decisions 3 and 5): the passes environment-bake.ts runs
// on WebGPU, as GL draws into one cube face and level at a time, from the same source checks and half floats
// (environment-source.ts) and the GLSL twins of the bake shaders (shaders/gl/environment.glsl.ts).
//
//   source      the panorama (a 2-D texture) or six faces (a cube), half floats or sRGB bytes, with mips
//   radiance    a work cube at max(32, size) with every mip: the source reprojected (rotated, capped), mipped
//   specular    `size` down to 8, level 0 copied from the radiance cube's level of that size, then each level
//               prefiltered for its roughness 2^(level − last)
//   irradiance  16², the prefilter at roughness 1; read back as half floats for the scene's ambient cube, which
//               this renderer fills on the CPU (gl/environment.ts)
//   BRDF        one 64² table for the engine, made with the first environment
//
// Rendering to RGBA16F needs EXT_color_buffer_float: without it createEnvironment fails, naming it.

import { fail } from '../../core/assert.ts';
import { finishPrograms, startProgram, type Gl } from '../../gpu/gl.ts';
import { mipCount, release, toHalf, type GlTexture, type GpuMemory } from '../../gpu/resources.ts';
import { createGlTexture } from '../../gpu/resources-gl.ts';
import {
  ENV_GRID_SIZE, ENVIRONMENT_BRDF_GLSL, ENVIRONMENT_CUBE_GLSL, ENVIRONMENT_PANORAMA_GLSL, ENVIRONMENT_PREFILTER_GLSL,
  ENVIRONMENT_VERTEX_GLSL, FULLSCREEN_VERTEX_GLSL,
} from '../../../shaders/gl/environment.glsl.ts';
import { ENVIRONMENT_BRDF_SIZE } from '../material-layout.ts';
import { IRRADIANCE_SIZE } from '../environment.ts';
import { checkEnvironmentOptions, checkEnvironmentSource, gridDirections, halfPixels } from '../environment-source.ts';

import type { Environment, EnvironmentOptions, EnvironmentSource } from '../environments.ts';
import { ambientBasisOf } from './environment.ts';
import type { GlEnvironmentBinding } from './environments.ts';
import { environmentHandle, type EnvironmentLifetime } from '../environment.ts';

/** What a capture bakes into again (gl/cube-capture.ts), by the environment made. */
export const glBakedMaps = new WeakMap<Environment, {
  readonly binding: GlEnvironmentBinding; readonly irradiance: GlTexture; readonly kernels: GlEnvironmentKernels;
}>();

/** Engine-local kernels and handles. The studio needs neither, so the first custom bake creates them. */
export function createCustomEnvironments(record: Gl, mem: GpuMemory, defaultSize: number, floatColor: boolean) {
  const live = new Map<Environment, { binding: GlEnvironmentBinding; lifetime: EnvironmentLifetime }>();
  let kernels: GlEnvironmentKernels | null = null, brdf: GlTexture | null = null;
  return {
    create(source: EnvironmentSource, options: EnvironmentOptions): Environment {
      const { size, rotation, maxRadiance } = checkEnvironmentOptions(options, defaultSize);
      if (mem.released) fail('createEnvironment: the engine was destroyed');
      if (!floatColor) {
        fail('createEnvironment: a custom environment is baked into float cube maps, which WebGL 2 renders only with EXT_color_buffer_float');
      }
      kernels ??= createGlEnvironmentKernels(record, mem);
      brdf ??= bakeGlEnvironmentBrdf(record, mem, kernels);
      const baked = bakeGlEnvironment(record, mem, kernels, source, size, rotation, maxRadiance);
      const binding: GlEnvironmentBinding = {
        cube: baked.specular, maxMip: baked.maxMip, ggx: true, brdf, basis: ambientBasisOf(baked.irradianceTexels), users: 0,
      };
      const lifetime: EnvironmentLifetime = { dispose: null };
      const env = environmentHandle(size, lifetime);
      lifetime.dispose = (): void => {
        if (binding.users > 0) fail('destroy environment: a live or loading scene uses it');
        live.delete(env);
        lifetime.dispose = null;
        release(mem, baked.specular);
        release(mem, baked.irradiance);
      };
      live.set(env, { binding, lifetime });
      glBakedMaps.set(env, { binding, irradiance: baked.irradiance, kernels });
      return env;
    },
    lookup(environment: Environment) { return live.get(environment)?.binding; },
    close(lost: boolean) {
      for (const asset of live.values()) asset.lifetime.dispose = null;
      live.clear();
      if (kernels !== null) deleteGlEnvironmentKernels(record.gl, kernels, lost);
      kernels = null;
    },
  };
}

interface FaceProgram {
  readonly program: WebGLProgram;
  readonly face: WebGLUniformLocation | null;
  readonly params: WebGLUniformLocation | null;
}

/** The bake's programs, its framebuffer, an empty vertex array and the integration grid's directions table. */
export interface GlEnvironmentKernels {
  readonly panorama: FaceProgram;
  readonly cube: FaceProgram;
  readonly prefilter: FaceProgram;
  readonly brdf: WebGLProgram;
  readonly framebuffer: WebGLFramebuffer;
  readonly vao: WebGLVertexArrayObject;
  readonly directions: GlTexture;
  readonly linear: WebGLSampler;
  readonly panoramaSampler: WebGLSampler;
}

/** The maps of a baked environment. */
export interface GlBakedEnvironment {
  readonly specular: GlTexture;
  /** The specular cube's last level (frame word exposure.z). */
  readonly maxMip: number;
  readonly irradiance: GlTexture;
  /** The irradiance cube read back: 16² RGBA half floats a face, faces in cube order, rows as in the texture. */
  readonly irradianceTexels: Uint16Array;
}

/** Links the bake's programs and makes its objects (the first custom environment of an engine). Load time. */
export function createGlEnvironmentKernels(record: Gl, mem: GpuMemory): GlEnvironmentKernels {
  const gl = record.gl;
  const started = [
    startProgram(gl, 'environment panorama', ENVIRONMENT_VERTEX_GLSL, ENVIRONMENT_PANORAMA_GLSL),
    startProgram(gl, 'environment cube', ENVIRONMENT_VERTEX_GLSL, ENVIRONMENT_CUBE_GLSL),
    startProgram(gl, 'environment prefilter', ENVIRONMENT_VERTEX_GLSL, ENVIRONMENT_PREFILTER_GLSL),
    startProgram(gl, 'environment BRDF', FULLSCREEN_VERTEX_GLSL, ENVIRONMENT_BRDF_GLSL),
  ];
  const [panorama, cube, prefilter, brdf] = finishPrograms(gl, started);
  const face = (program: WebGLProgram, sampler: string, unit: number): FaceProgram => {
    gl.useProgram(program);
    gl.uniform1i(gl.getUniformLocation(program, sampler), unit);
    return { program, face: gl.getUniformLocation(program, 'face'), params: gl.getUniformLocation(program, 'params') };
  };
  const kernels = {
    panorama: face(panorama, 'panorama', 0), cube: face(cube, 'sourceCube', 0), prefilter: face(prefilter, 'sourceCube', 0), brdf,
  };
  gl.uniform1i(gl.getUniformLocation(prefilter, 'sourceDirections'), 1);
  gl.useProgram(null);
  // The grid's directions: 6 · 32² texels of RGBA32F, rows of 1 024 (read with texelFetch).
  const grid = gridDirections(ENV_GRID_SIZE), rows = grid.length / 4 / 1024;
  const directions = createGlTexture(record, mem, { label: 'environment grid', width: 1024, height: rows, internalFormat: gl.RGBA32F, bytesPerTexel: 16 }, 'buffer');
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 1024, rows, gl.RGBA, gl.FLOAT, grid);
  gl.bindTexture(gl.TEXTURE_2D, null);
  const sampler = (wrapS: GLenum): WebGLSampler => {
    const s = gl.createSampler() ?? fail('createEnvironment: WebGL could not create a sampler (context lost?)');
    gl.samplerParameteri(s, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.samplerParameteri(s, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.samplerParameteri(s, gl.TEXTURE_WRAP_S, wrapS);
    gl.samplerParameteri(s, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.samplerParameteri(s, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
    return s;
  };
  return {
    ...kernels,
    framebuffer: gl.createFramebuffer() ?? fail('createEnvironment: WebGL could not create a framebuffer (context lost?)'),
    vao: gl.createVertexArray() ?? fail('createEnvironment: WebGL could not create a vertex array (context lost?)'),
    directions, linear: sampler(gl.CLAMP_TO_EDGE), panoramaSampler: sampler(gl.REPEAT),
  };
}

/** Deletes the kernels' objects (not after a context loss); their textures go with the engine's scope. */
export function deleteGlEnvironmentKernels(gl: WebGL2RenderingContext, k: GlEnvironmentKernels, lost: boolean): void {
  if (lost) return;
  for (const p of [k.panorama.program, k.cube.program, k.prefilter.program, k.brdf]) gl.deleteProgram(p);
  gl.deleteFramebuffer(k.framebuffer);
  gl.deleteVertexArray(k.vao);
  gl.deleteSampler(k.linear);
  gl.deleteSampler(k.panoramaSampler);
}

/** The bake's fixed state: no blending, depth, culling or scissor; its vertex array and framebuffer bound. */
export function beginBake(gl: WebGL2RenderingContext, k: GlEnvironmentKernels): void {
  gl.disable(gl.BLEND);
  gl.disable(gl.DEPTH_TEST);
  gl.disable(gl.CULL_FACE);
  gl.disable(gl.SCISSOR_TEST);
  gl.bindVertexArray(k.vao);
  gl.bindFramebuffer(gl.FRAMEBUFFER, k.framebuffer);
}

export function endBake(gl: WebGL2RenderingContext): void {
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.bindVertexArray(null);
  gl.useProgram(null);
  for (let unit = 0; unit < 2; unit++) {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.bindTexture(gl.TEXTURE_CUBE_MAP, null);
    gl.bindSampler(unit, null);
  }
}

/** Draws each face of `level` of `cube` with `p` (environment-bake.ts renderFaces). */
export function renderFaces(gl: WebGL2RenderingContext, p: FaceProgram, cube: GlTexture, level: number, params: Float32Array): void {
  const size = Math.max(1, cube.width >> level);
  gl.useProgram(p.program);
  gl.uniform4fv(p.params, params);
  gl.viewport(0, 0, size, size);
  for (let face = 0; face < 6; face++) {
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_CUBE_MAP_POSITIVE_X + face, cube.handle, level);
    gl.uniform1i(p.face, face);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
}

/** The engine-wide environment BRDF table (environment-bake.ts bakeEnvironmentBrdf). Load time. */
export function bakeGlEnvironmentBrdf(record: Gl, mem: GpuMemory, k: GlEnvironmentKernels): GlTexture {
  const gl = record.gl;
  const table = createGlTexture(record, mem, { label: 'environment BRDF', width: ENVIRONMENT_BRDF_SIZE, height: ENVIRONMENT_BRDF_SIZE, internalFormat: gl.RGBA16F, bytesPerTexel: 8 });
  beginBake(gl, k);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, table.handle, 0);
  gl.viewport(0, 0, ENVIRONMENT_BRDF_SIZE, ENVIRONMENT_BRDF_SIZE);
  gl.useProgram(k.brdf);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  endBake(gl);
  return table;
}

/**
 * Bakes a custom environment: the specular cube of `size` with its prefiltered mips and the irradiance cube, from a
 * checked source, and reads the irradiance back (environment-bake.ts bakeEnvironment). Its scratch textures are
 * released before it returns. Load time.
 */
export function bakeGlEnvironment(
  record: Gl, mem: GpuMemory, k: GlEnvironmentKernels, source: EnvironmentSource, size: number, rotation: number, maxRadiance: number,
): GlBakedEnvironment {
  const gl = record.gl;
  const input = checkEnvironmentSource(source, record.caps.maxTextureSize);
  const workSize = Math.max(ENV_GRID_SIZE, size);
  const lod = Math.max(0, Math.log2(input.texelsPerFace / workSize));
  const scratch: GlTexture[] = [];
  const made: GlTexture[] = [];
  try {
    // The source with the mips its reprojection reads.
    const target = input.isCube ? gl.TEXTURE_CUBE_MAP : gl.TEXTURE_2D;
    const src = createGlTexture(record, mem, {
      label: 'environment source pixels', width: input.width, height: input.height, levels: Math.ceil(lod) + 1, target,
      internalFormat: input.float ? gl.RGBA16F : gl.SRGB8_ALPHA8, bytesPerTexel: input.float ? 8 : 4,
    });
    scratch.push(src);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    input.images.forEach((image, i) => {
      const data = image.data instanceof Float32Array ? halfPixels(image.data, maxRadiance) : new Uint8Array(image.data.buffer, image.data.byteOffset, image.data.byteLength);
      gl.texSubImage2D(input.isCube ? gl.TEXTURE_CUBE_MAP_POSITIVE_X + i : gl.TEXTURE_2D, 0, 0, 0, input.width, input.height,
        gl.RGBA, input.float ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE, data);
    });
    gl.generateMipmap(target);

    const radiance = createGlTexture(record, mem, {
      label: 'environment radiance', width: workSize, height: workSize, levels: mipCount(workSize, workSize), target: gl.TEXTURE_CUBE_MAP,
      internalFormat: gl.RGBA16F, bytesPerTexel: 8,
    });
    scratch.push(radiance);
    const maxMip = Math.log2(size / 8);
    const specular = createGlTexture(record, mem, {
      label: 'environment specular', width: size, height: size, levels: maxMip + 1, target: gl.TEXTURE_CUBE_MAP,
      internalFormat: gl.RGBA16F, bytesPerTexel: 8,
    });
    made.push(specular);
    const irradiance = createGlTexture(record, mem, {
      label: 'environment irradiance', width: IRRADIANCE_SIZE, height: IRRADIANCE_SIZE, target: gl.TEXTURE_CUBE_MAP,
      internalFormat: gl.RGBA16F, bytesPerTexel: 8,
    });
    made.push(irradiance);
    gl.bindTexture(gl.TEXTURE_CUBE_MAP, null);

    beginBake(gl, k);
    // Reprojection into the radiance cube's level 0, then its mips.
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(target, src.handle);
    gl.bindSampler(0, input.isCube ? k.linear : k.panoramaSampler);
    renderFaces(gl, input.isCube ? k.cube : k.panorama, radiance, 0, Float32Array.of(Math.cos(rotation), Math.sin(rotation), lod, maxRadiance));
    gl.bindTexture(target, null);
    gl.bindTexture(gl.TEXTURE_CUBE_MAP, radiance.handle);
    gl.generateMipmap(gl.TEXTURE_CUBE_MAP);

    // The specular cube's level 0: the radiance cube's level of that size, face by face.
    const copyLevel = Math.log2(workSize / size);
    gl.bindTexture(gl.TEXTURE_CUBE_MAP, specular.handle);
    for (let face = 0; face < 6; face++) {
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_CUBE_MAP_POSITIVE_X + face, radiance.handle, copyLevel);
      gl.copyTexSubImage2D(gl.TEXTURE_CUBE_MAP_POSITIVE_X + face, 0, 0, 0, 0, 0, size, size);
    }

    // The prefilter reads the whole radiance cube, its grid at the 32² level.
    gl.bindTexture(gl.TEXTURE_CUBE_MAP, radiance.handle);
    gl.bindSampler(0, k.linear);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, k.directions.handle);
    gl.bindSampler(1, null);
    const texelArea = (4 * Math.PI) / (6 * workSize * workSize), gridLevel = Math.log2(workSize / ENV_GRID_SIZE);
    const params = new Float32Array(4);
    const filter = (cube: GlTexture, level: number, roughness: number): void => {
      params[0] = roughness; params[1] = texelArea; params[2] = gridLevel; params[3] = 0;
      renderFaces(gl, k.prefilter, cube, level, params);
    };
    for (let level = 1; level <= maxMip; level++) filter(specular, level, 2 ** (level - maxMip));
    filter(irradiance, 0, 1);

    // The irradiance, read back for the scene's CPU-filled ambient cube (as floats: every float target reads so).
    const texels = new Uint16Array(IRRADIANCE_SIZE * IRRADIANCE_SIZE * 6 * 4), row = new Float32Array(IRRADIANCE_SIZE * IRRADIANCE_SIZE * 4);
    for (let face = 0; face < 6; face++) {
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_CUBE_MAP_POSITIVE_X + face, irradiance.handle, 0);
      gl.readPixels(0, 0, IRRADIANCE_SIZE, IRRADIANCE_SIZE, gl.RGBA, gl.FLOAT, row);
      const o = face * row.length;
      for (let i = 0; i < row.length; i++) texels[o + i] = toHalf(row[i]);
    }
    endBake(gl);
    return { specular, irradiance, maxMip, irradianceTexels: texels };
  } catch (error) {
    endBake(gl);
    for (const t of made) release(mem, t);
    throw error;
  } finally {
    for (const t of scratch) release(mem, t);
  }
}
