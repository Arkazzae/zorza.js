// A scene's background on WebGL 2 (background-webgpu.ts on WebGPU): a full-screen triangle at far depth after the solid
// draws. Its program is linked per scene and released with it, as are its textures, uniform buffer and sampler. It
// binds the units past the forward programs' (UNIT_HOOK_TEXTURES), which their owners bind again at every use.

import { FRAME_GLSL, GLSL_HEADER } from '../../../shaders/gl/common.glsl.ts';
import { UNIT_HOOK_TEXTURES } from '../../../shaders/gl/forward-units.glsl.ts';
import { BACKGROUND_VERTEX_GLSL, backgroundFragmentGlsl } from '../../../shaders/gl/background.glsl.ts';
import { fail } from '../../core/assert.ts';
import { finishPrograms, startProgram } from '../../gpu/gl.ts';
import { COUNT_NONE, record as own, release, type GlTexture, type GpuMemory } from '../../gpu/resources.ts';
import { createGlBuffer, createGlTexture } from '../../gpu/resources-gl.ts';
import { hookGlslNames } from '../../gpu/hooks/wgsl-glsl.ts';
import {
  BACKGROUND_UNIFORM_FLOATS, MODE_CUBE, backgroundHookOf, checkBackground,
  type BackgroundHookDef, type BackgroundPixels, type BackgroundState,
} from '../background-common.ts';
import type { BackgroundDesc } from '../background-types.ts';
import { glslIdentifiers } from './identifiers.ts';
import { FRAME_BINDING } from './program-store.ts';
import type { GlBackend } from './renderer.ts';

/** The uniform buffer binding of the background's block, bound at every draw (as a screen hook binds it at every use). */
const BINDING = 3;
const hooks = new WeakMap<object, Map<string, { readonly def: BackgroundHookDef }>>();

export function attachGlBackground(
  host: GlBackend['particleHost'], mem: GpuMemory, desc: BackgroundDesc,
): BackgroundState {
  const gl = host.record.gl;
  const checked = checkBackground(desc, host.maxTableRows, host.programs.rangeCompressed);
  const { state, hook } = checked;
  let registry = hooks.get(host);
  if (registry === undefined) hooks.set(host, registry = new Map());
  const def = hook === null ? null : backgroundHookOf(registry, hook, (d) => ({ def: d })).def;

  let program: WebGLProgram;
  try {
    let text = backgroundFragmentGlsl(null, '');
    if (def !== null) {
      const base = backgroundFragmentGlsl(def.params, '');
      const translated = hookGlslNames(def.module, { reserved: glslIdentifiers(`${GLSL_HEADER}${FRAME_GLSL}${base}`) });
      text = backgroundFragmentGlsl(def.params, translated.text, translated.name('background'));
    }
    program = finishPrograms(gl, [startProgram(gl, def === null ? 'background' : `background.${def.name}`, BACKGROUND_VERTEX_GLSL, text)])[0];
  } catch (error) {
    // A name whose source the driver refused is free again.
    if (def !== null) registry.delete(def.name);
    throw error;
  }
  own(mem, { gl, handle: program, label: 'background', destroy: () => { if (!host.record.lost) gl.deleteProgram(program); } }, COUNT_NONE, 0);
  gl.uniformBlockBinding(program, gl.getUniformBlockIndex(program, 'Frame'), FRAME_BINDING);
  gl.uniformBlockBinding(program, gl.getUniformBlockIndex(program, 'Background'), BINDING);
  gl.useProgram(program);
  if (def === null) {
    gl.uniform1i(gl.getUniformLocation(program, 'imageTex'), UNIT_HOOK_TEXTURES);
    gl.uniform1i(gl.getUniformLocation(program, 'cubeTex'), UNIT_HOOK_TEXTURES + 1);
  }
  gl.useProgram(null);

  const buffer = createGlBuffer(host.record, mem, 'background', BACKGROUND_UNIFORM_FLOATS * 4, gl.UNIFORM_BUFFER);
  gl.bindBuffer(gl.UNIFORM_BUFFER, null);
  const vao = gl.createVertexArray() ?? fail('background: WebGL could not create a vertex array (context lost?)');
  own(mem, { gl, handle: vao, label: 'background', destroy: () => { if (!host.record.lost) gl.deleteVertexArray(vao); } }, COUNT_NONE, 0);
  const sampler = (wrapS: GLenum): WebGLSampler => {
    const s = gl.createSampler() ?? fail('background: WebGL could not create a sampler (context lost?)');
    own(mem, { gl, handle: s, label: 'background', destroy: () => { if (!host.record.lost) gl.deleteSampler(s); } }, COUNT_NONE, 0);
    gl.samplerParameteri(s, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.samplerParameteri(s, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.samplerParameteri(s, gl.TEXTURE_WRAP_S, wrapS);
    gl.samplerParameteri(s, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.samplerParameteri(s, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
    return s;
  };
  const repeat = sampler(gl.REPEAT), clamp = sampler(gl.CLAMP_TO_EDGE);

  // The image or panorama, or the cube: one of the two units holds a stand-in.
  let flat: GlTexture, box: GlTexture, image: GlTexture | null = null, cube: GlTexture | null = null;
  const upload = (pixels: BackgroundPixels): void => {
    const isCube = pixels.mode === MODE_CUBE, target = isCube ? gl.TEXTURE_CUBE_MAP : gl.TEXTURE_2D;
    const texture = createGlTexture(host.record, mem, {
      label: 'background', width: pixels.width, height: pixels.height, target,
      internalFormat: pixels.float ? gl.RGBA16F : gl.SRGB8_ALPHA8, bytesPerTexel: pixels.float ? 8 : 4,
    });
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    pixels.faces.forEach((data, i) => {
      gl.texSubImage2D(isCube ? gl.TEXTURE_CUBE_MAP_POSITIVE_X + i : gl.TEXTURE_2D, 0, 0, 0, pixels.width, pixels.height,
        gl.RGBA, pixels.float ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE, data);
    });
    gl.bindTexture(target, null);
    release(mem, isCube ? image : cube);
    release(mem, isCube ? cube : image);
    image = isCube ? null : texture;
    cube = isCube ? texture : null;
  };
  if (def === null) {
    const stand = (target: GLenum): GlTexture => {
      const t = createGlTexture(host.record, mem, { label: 'background (none)', width: 1, height: 1, internalFormat: gl.RGBA8, bytesPerTexel: 4, target });
      gl.bindTexture(target, null);
      return t;
    };
    flat = stand(gl.TEXTURE_2D);
    box = stand(gl.TEXTURE_CUBE_MAP);
    upload(checked.pixels!);
    state.upload = upload;
  }
  state.draw = () => {
    gl.useProgram(program);
    gl.bindVertexArray(vao);
    gl.bindBufferBase(gl.UNIFORM_BUFFER, BINDING, buffer.handle);
    if (state.dirty) { gl.bufferSubData(gl.UNIFORM_BUFFER, 0, state.data); state.dirty = false; }
    if (def === null) {
      const two = image ?? flat, six = cube ?? box;
      gl.activeTexture(gl.TEXTURE0 + UNIT_HOOK_TEXTURES);
      gl.bindTexture(gl.TEXTURE_2D, two.handle);
      gl.bindSampler(UNIT_HOOK_TEXTURES, state.data[3] === 1 ? repeat : clamp);
      gl.activeTexture(gl.TEXTURE0 + UNIT_HOOK_TEXTURES + 1);
      gl.bindTexture(gl.TEXTURE_CUBE_MAP, six.handle);
      gl.bindSampler(UNIT_HOOK_TEXTURES + 1, clamp);
    }
    gl.disable(gl.CULL_FACE);
    gl.depthMask(false);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.depthMask(true);
    gl.bindVertexArray(null);
    if (def === null) {
      // Uploads later in the frame bind on the active unit: left on a post chain's unit, a data texture would stay there.
      gl.bindSampler(UNIT_HOOK_TEXTURES, null);
      gl.bindSampler(UNIT_HOOK_TEXTURES + 1, null);
      gl.activeTexture(gl.TEXTURE0);
    }
  };
  return state;
}
