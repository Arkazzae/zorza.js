// The waters' WebGL 2 half (../water.ts has their data, shaders/gl/water.glsl.ts draws them), loaded by zorzajs/water:
// water-webgpu.ts's pass on the framebuffer of a split frame. gl/renderer.ts resolves part A's depth, calls draw,
// which leaves the framebuffer, its depth test and blending as the rest of the pass expects them, and takes the
// opaque picture again where glass would refract it. Its textures sit on units past the forward
// programs' and the output pass's, so nothing bound for part B is displaced. A frame allocates nothing.

import { UNIT_HOOK_TEXTURES } from '../../../shaders/gl/forward-units.glsl.ts';
import { OUTPUT_VERTEX_GLSL } from '../../../shaders/gl/output.glsl.ts';
import { foggedWaterGlsl, WATER_FRAGMENT_GLSL, WATER_VERTEX_GLSL, waterUnderGlsl } from '../../../shaders/gl/water.glsl.ts';
import { fail } from '../../core/assert.ts';
import { linkProgram } from '../../gpu/gl.ts';
import { record, COUNT_NONE, type GlTexture, type GpuMemory, type OwnedGpuObject } from '../../gpu/resources.ts';
import { createGlBuffer } from '../../gpu/resources-gl.ts';
import type { SceneCore } from '../backend.ts';
import { SCREEN_PARAMS_BINDING } from '../hook-core.ts';
import { WATER_FLOATS, WATER_VERTEX_FLOATS, type WaterCamera, type WaterSet, type WaterView } from '../water.ts';
import { FRAME_BINDING } from './program-store.ts';
import type { GlBackend } from './renderer.ts';

/** The first of the four units the water programs read: hook textures' units, which every owner binds again at use. */
const UNIT = UNIT_HOOK_TEXTURES;

/** What gl/renderer.ts calls on a scene with waters. */
export interface GlWater {
  prepare(camera: WaterCamera, view: WaterView | null | undefined, time: number): boolean;
  /**
   * Draws the view's waters into `framebuffer`, which holds the scene's colour and depth, over `opaque` (the picture
   * of part A) and its depth, reflecting `environment`, and leaves it bound. `resolved` is that depth if the frame has
   * resolved it already, else `resolve` makes it. `glass`, where glass or a screen pass will read the picture, takes it again.
   */
  draw(
    framebuffer: WebGLFramebuffer, opaque: GlTexture | null, resolved: GlTexture | null, resolve: (rw: number, rh: number) => GlTexture,
    environment: WebGLTexture, rw: number, rh: number, glass: WebGLFramebuffer | null | false,
  ): void;
}

/** Links the programs (load time) and makes the scene's buffers in `mem`. */
export async function glWater(backend: GlBackend, scene: SceneCore, set: WaterSet, mem: GpuMemory): Promise<GlWater> {
  const owner = backend.gl, gl = owner.gl;
  if (!owner.caps.floatColor) fail('createWaters: water on WebGL 2 needs float colour targets (EXT_color_buffer_float), which this context does not offer');
  const link = (name: string, vertex: string, fragment: string): WebGLProgram => {
    const program = linkProgram(gl, name, vertex, fragment);
    record(mem, { label: name, destroy: () => { if (!owner.lost) gl.deleteProgram(program); } } as unknown as OwnedGpuObject, COUNT_NONE, 0);
    gl.useProgram(program);
    ['opaqueColor', 'opaqueDepth', 'envCube', 'mirrorColor'].forEach((sampler, i) => gl.uniform1i(gl.getUniformLocation(program, sampler), UNIT + i));
    for (const [block, binding] of [['Frame', FRAME_BINDING], ['Water', SCREEN_PARAMS_BINDING]] as const) {
      const index = gl.getUniformBlockIndex(program, block);
      if (index !== gl.INVALID_INDEX) gl.uniformBlockBinding(program, index, binding);
    }
    gl.useProgram(null);
    return program;
  };
  const surface = scene.fog ? link('water.fog', ...foggedWaterGlsl()) : link('water', WATER_VERTEX_GLSL, WATER_FRAGMENT_GLSL);
  const absorb = link('water.under.absorb', OUTPUT_VERTEX_GLSL, waterUnderGlsl(false));
  const haze = link('water.under.haze', OUTPUT_VERTEX_GLSL, waterUnderGlsl(true));
  const sampler = (min: GLenum, mag: GLenum): WebGLSampler => {
    const s = gl.createSampler() ?? fail('createWaters: WebGL could not create a sampler (context lost?)');
    gl.samplerParameteri(s, gl.TEXTURE_MIN_FILTER, min);
    gl.samplerParameteri(s, gl.TEXTURE_MAG_FILTER, mag);
    gl.samplerParameteri(s, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.samplerParameteri(s, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    record(mem, { label: 'water sampler', destroy: () => { if (!owner.lost) gl.deleteSampler(s); } } as unknown as OwnedGpuObject, COUNT_NONE, 0);
    return s;
  };
  // The opaque picture and the mirror at one level, the depth unfiltered, the environment's level 0.
  const linear = sampler(gl.LINEAR, gl.LINEAR), nearest = sampler(gl.NEAREST, gl.NEAREST), cube = sampler(gl.LINEAR_MIPMAP_LINEAR, gl.LINEAR);
  const empty = gl.createVertexArray() ?? fail('createWaters: WebGL could not create a vertex array (context lost?)');
  record(mem, { label: 'water vao', destroy: () => { if (!owner.lost) gl.deleteVertexArray(empty); } } as unknown as OwnedGpuObject, COUNT_NONE, 0);
  const uniforms: WebGLBuffer[] = [], corners: WebGLBuffer[] = [], arrays: WebGLVertexArrayObject[] = [];
  const mirrors: (WebGLTexture | null)[] = set.list.map((water, i) => {
    uniforms.push(createGlBuffer(owner, mem, 'water.uniform', WATER_FLOATS * 4, gl.UNIFORM_BUFFER).handle);
    const vao = gl.createVertexArray() ?? fail('createWaters: WebGL could not create a vertex array (context lost?)');
    record(mem, { label: 'water vao', destroy: () => { if (!owner.lost) gl.deleteVertexArray(vao); } } as unknown as OwnedGpuObject, COUNT_NONE, 0);
    gl.bindVertexArray(vao);
    const buffer = createGlBuffer(owner, mem, 'water.outline', WATER_VERTEX_FLOATS * 4, gl.ARRAY_BUFFER).handle;
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 8, 0);
    gl.bindVertexArray(null);
    corners.push(buffer); arrays.push(vao);
    water.dirty = water.shapeDirty = true;
    if (water.mirror === null) return null;
    const target = scene.viewTargets.find((v) => v.index === water.mirror!.texture)!;
    const texture = scene.textures[target.index] as GlTexture;
    set.targets[i] = texture;
    water.hasMirror();
    return texture.handle;
  });
  gl.bindBuffer(gl.ARRAY_BUFFER, null);
  gl.bindBuffer(gl.UNIFORM_BUFFER, null);

  const texture = (unit: number, target: GLenum, handle: WebGLTexture | null, with_: WebGLSampler | null): void => {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(target, handle);
    gl.bindSampler(unit, with_);
  };
  return {
    prepare: (camera, view, time) => set.select(camera, view, time),
    draw(framebuffer, opaque, resolved, resolve, environment, rw, rh, glass) {
      const list = set.list;
      let any = 0;
      for (let i = 0; i < list.length; i++) any |= set.surface[i] | set.under[i];
      if (any === 0 || opaque === null) return;
      const depth = resolved ?? resolve(rw, rh);
      for (let i = 0; i < list.length; i++) {
        const water = list[i];
        if (water.dirty) {
          gl.bindBuffer(gl.UNIFORM_BUFFER, uniforms[i]);
          gl.bufferSubData(gl.UNIFORM_BUFFER, 0, water.data);
          water.dirty = false;
        }
        if (water.shapeDirty) {
          gl.bindBuffer(gl.ARRAY_BUFFER, corners[i]);
          gl.bufferSubData(gl.ARRAY_BUFFER, 0, water.vertices);
          water.shapeDirty = false;
        }
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
      gl.viewport(0, 0, rw, rh);
      texture(UNIT, gl.TEXTURE_2D, opaque.handle, linear);
      texture(UNIT + 1, gl.TEXTURE_2D, depth.handle, nearest);
      texture(UNIT + 2, gl.TEXTURE_CUBE_MAP, environment, cube);
      gl.disable(gl.CULL_FACE);
      gl.disable(gl.BLEND);
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.GEQUAL);
      gl.depthMask(true);
      gl.useProgram(surface);
      for (let i = 0; i < list.length; i++) {
        if (set.surface[i] === 0) continue;
        texture(UNIT + 3, gl.TEXTURE_2D, mirrors[i], linear);
        gl.bindBufferBase(gl.UNIFORM_BUFFER, SCREEN_PARAMS_BINDING, uniforms[i]);
        gl.bindVertexArray(arrays[i]);
        gl.drawArrays(gl.TRIANGLES, 0, list[i].vertexCount);
      }
      gl.bindVertexArray(empty);
      gl.disable(gl.DEPTH_TEST);
      gl.depthMask(false);
      for (let i = 0; i < list.length; i++) {
        if (set.under[i] === 0) continue;
        texture(UNIT + 3, gl.TEXTURE_2D, mirrors[i], linear);
        gl.bindBufferBase(gl.UNIFORM_BUFFER, SCREEN_PARAMS_BINDING, uniforms[i]);
        gl.enable(gl.BLEND);
        // Scene × what gets through, then the scattered light on top; the coverage in alpha stays.
        gl.blendFuncSeparate(gl.ZERO, gl.SRC_COLOR, gl.ZERO, gl.ONE);
        gl.useProgram(absorb);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.blendFuncSeparate(gl.ONE, gl.ONE, gl.ZERO, gl.ONE);
        gl.useProgram(haze);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }
      // Nothing stays on these units: a picture left bound would be read where it is next drawn into, and a sampler
      // left would override the filtering of the next owner's texture.
      for (let i = 0; i < 4; i++) texture(UNIT + i, i === 2 ? gl.TEXTURE_CUBE_MAP : gl.TEXTURE_2D, null, null);
      // The renderer's one blend state (premultiplied), and the depth state of part B.
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.disable(gl.BLEND);
      gl.enable(gl.DEPTH_TEST);
      gl.depthMask(true);
      if (glass) {
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, framebuffer);
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, glass);
        gl.blitFramebuffer(0, 0, rw, rh, 0, 0, rw, rh, gl.COLOR_BUFFER_BIT, gl.NEAREST);
      }
      // What volumes read next holds the surfaces too.
      if (resolved !== null) resolve(rw, rh);
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    },
  };
}
