// Bloom and auto exposure on WebGL 2 (bloom-pass.ts and post-exposure-pass.ts; GLSL in shaders/gl/bloom.glsl.ts).
// The chain has the WebGPU chain's level sizes (bloomMipSizes: the canvas over QualityKnobs.bloomDivisor, up to
// bloomMips levels) in the scene colour format, one texture and framebuffer per level: sampling one level of a texture
// while drawing into another level of it would be a feedback loop to WebGL unless its base level moved every pass.
// Like WebGPU's, it is sized from the canvas, allocated the first frame bloom or auto exposure is on, and kept
// afterwards. Auto exposure's state is WebGPU's 16-byte storage buffer as one RGBA32F texel, in two 1×1 targets the
// pass reads one of and writes the other. Both need float colour targets (EXT_color_buffer_float): the renderer makes
// this only on that profile.

import { EngineError } from '../../core/assert.ts';
import { linkProgram } from '../../gpu/gl.ts';
import { release, type GlOwner, type GlTexture, type GpuMemory } from '../../gpu/resources.ts';
import { createGlTexture } from '../../gpu/resources-gl.ts';
import { bloomFragmentGlsl, EXPOSURE_FRAGMENT_GLSL, EXPOSURE_TRANSPARENT_GLSL } from '../../../shaders/gl/bloom.glsl.ts';
import { OUTPUT_VERTEX_GLSL } from '../../../shaders/gl/output.glsl.ts';
import { bloomMipSizes, PostStruct } from '../post-settings.ts';
import { POST_BINDING } from './programs.ts';

/** The meter a context draws with in place of its chains' own (gl/tone.ts, zorzajs/tone). */
export const GL_METERS: WeakMap<WebGL2RenderingContext, { readonly program: WebGLProgram; set(): void }> = new WeakMap();

export interface GlBloom {
  readonly gl: WebGL2RenderingContext;
  readonly first: WebGLProgram;
  readonly down: WebGLProgram;
  readonly up: WebGLProgram;
  readonly exposure: WebGLProgram;
  readonly maxMips: number;
  readonly divisor: number;
  /** One texture and framebuffer per level, level 0 first (empty until allocated). */
  levels: GlTexture[];
  framebuffers: WebGLFramebuffer[];
  /** Level 0's size and the canvas the chain was sized for (0 until allocated). */
  width: number;
  height: number;
  canvasWidth: number;
  canvasHeight: number;
  /** The exposure state targets and their framebuffers; `current` holds the latest state. */
  state: GlTexture[];
  stateFramebuffers: WebGLFramebuffer[];
  current: number;
}

/** Links the four programs (engine creation: no compile at the first frame that turns bloom on). */
export function createGlBloom(gl: WebGL2RenderingContext, maxMips: number, divisor: number, transparent = false): GlBloom {
  const link = (label: string, fragment: string, units: Readonly<Record<string, number>>): WebGLProgram => {
    const program = linkProgram(gl, label, OUTPUT_VERTEX_GLSL, fragment);
    gl.useProgram(program);
    for (const [name, unit] of Object.entries(units)) gl.uniform1i(gl.getUniformLocation(program, name), unit);
    gl.uniformBlockBinding(program, gl.getUniformBlockIndex(program, PostStruct.name), POST_BINDING);
    return program;
  };
  const programs: WebGLProgram[] = [];
  try {
    // A transparent canvas's downsamples also carry the coverage its meter weights by.
    programs.push(link('bloom first', bloomFragmentGlsl('first', transparent), { src: 0 }));
    programs.push(link('bloom down', bloomFragmentGlsl('down', transparent), { src: 0 }));
    programs.push(link('bloom up', bloomFragmentGlsl('up'), { src: 0 }));
    // A transparent canvas meters by coverage (EXPOSURE_TRANSPARENT_GLSL).
    programs.push(link('auto exposure', transparent ? EXPOSURE_TRANSPARENT_GLSL : EXPOSURE_FRAGMENT_GLSL, { src: 0, state: 1 }));
  } catch (error) {
    for (const p of programs) gl.deleteProgram(p);
    throw error;
  } finally {
    gl.useProgram(null);
  }
  return {
    gl, first: programs[0], down: programs[1], up: programs[2], exposure: programs[3], maxMips, divisor,
    levels: [], framebuffers: [], width: 0, height: 0, canvasWidth: 0, canvasHeight: 0, state: [], stateFramebuffers: [], current: 0,
  };
}

/**
 * Sizes the chain for the canvas: on the first frame that needs it and after a resize, never in between. The
 * exposure state is made once, cleared to zero (not yet initialised: the first metering snaps).
 */
export function fitGlBloom(owner: GlOwner, mem: GpuMemory, b: GlBloom, canvasWidth: number, canvasHeight: number, format: GLenum, bytesPerTexel: number): void {
  const gl = b.gl;
  if (b.state.length === 0) {
    const zero = new Float32Array(4);
    for (let i = 0; i < 2; i++) {
      const t = createGlTexture(owner, mem, { label: `exposure state ${i}`, width: 1, height: 1, internalFormat: gl.RGBA32F, bytesPerTexel: 16 }, 'target');
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 1, 1, gl.RGBA, gl.FLOAT, zero);
      // 32-bit float is not filterable: read with texelFetch, and NEAREST so the texture is complete (tables.ts).
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      b.state.push(t);
      b.stateFramebuffers.push(framebufferOf(gl, t.handle));
    }
    gl.bindTexture(gl.TEXTURE_2D, null);
  }
  if (b.canvasWidth === canvasWidth && b.canvasHeight === canvasHeight && b.levels.length > 0) return;
  deleteLevels(b, owner.lost, mem);
  const sizes = bloomMipSizes(canvasWidth, canvasHeight, b.divisor, b.maxMips);
  for (let i = 0; i < sizes.length; i++) {
    const t = createGlTexture(owner, mem, { label: `bloom level ${i}`, width: sizes[i][0], height: sizes[i][1], internalFormat: format, bytesPerTexel }, 'target');
    b.levels.push(t);
    b.framebuffers.push(framebufferOf(gl, t.handle));
  }
  gl.bindTexture(gl.TEXTURE_2D, null);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  b.width = sizes[0][0]; b.height = sizes[0][1];
  b.canvasWidth = canvasWidth; b.canvasHeight = canvasHeight;
}

function framebufferOf(gl: WebGL2RenderingContext, texture: WebGLTexture): WebGLFramebuffer {
  const fbo = gl.createFramebuffer();
  if (fbo === null) throw new EngineError('WebGL could not create a bloom framebuffer (context lost?)');
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
  return fbo;
}

function deleteLevels(b: GlBloom, lost: boolean, mem: GpuMemory | null): void {
  if (!lost) for (const f of b.framebuffers) b.gl.deleteFramebuffer(f);
  if (mem !== null) for (const t of b.levels) release(mem, t);
  b.levels = []; b.framebuffers = [];
}

/**
 * The bloom passes after the main pass (post-chain.ts executePost): the downsample chain from `scene`, the metering
 * when `exposureOn`, then the upsample chain blended with `radius` when `bloomOn`. Leaves the GL state as the
 * renderer keeps it between passes: blending off with the premultiplied function, no framebuffer, no program.
 * `sampler` filters linearly and clamps (the renderer's scene sampler). `reps`: PostSettings.passRepeat.
 */
export function drawGlBloom(
  b: GlBloom, scene: WebGLTexture, sampler: WebGLSampler, bloomOn: boolean, exposureOn: boolean, radius: number, reps: number,
): void {
  const gl = b.gl, mips = b.levels.length;
  gl.activeTexture(gl.TEXTURE0);
  gl.bindSampler(0, sampler);
  for (let r = 0; r < reps; r++) {
    for (let i = 0; i < mips; i++) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, b.framebuffers[i]);
      gl.viewport(0, 0, b.levels[i].width, b.levels[i].height);
      gl.useProgram(i === 0 ? b.first : b.down);
      gl.bindTexture(gl.TEXTURE_2D, i === 0 ? scene : b.levels[i - 1].handle);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    if (exposureOn) {
      const next = 1 - b.current;
      gl.bindFramebuffer(gl.FRAMEBUFFER, b.stateFramebuffers[next]);
      gl.viewport(0, 0, 1, 1);
      const own = GL_METERS.get(gl);
      gl.useProgram(own === undefined ? b.exposure : own.program);
      own?.set();
      gl.bindTexture(gl.TEXTURE_2D, b.levels[mips - 1].handle);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, b.state[b.current].handle);
      gl.bindSampler(1, null);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.activeTexture(gl.TEXTURE0);
      b.current = next;
    }
    if (bloomOn && mips > 1) {
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.CONSTANT_COLOR, gl.ONE_MINUS_CONSTANT_COLOR);
      gl.blendColor(radius, radius, radius, radius);
      gl.useProgram(b.up);
      for (let i = mips - 2; i >= 0; i--) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, b.framebuffers[i]);
        gl.viewport(0, 0, b.levels[i].width, b.levels[i].height);
        gl.bindTexture(gl.TEXTURE_2D, b.levels[i + 1].handle);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.disable(gl.BLEND);
    }
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.useProgram(null);
}

/** Deletes the programs and framebuffers; the textures go with the renderer's memory scope. */
export function deleteGlBloom(b: GlBloom, lost: boolean): void {
  if (!lost) {
    for (const p of [b.first, b.down, b.up, b.exposure]) b.gl.deleteProgram(p);
    for (const f of b.stateFramebuffers) b.gl.deleteFramebuffer(f);
  }
  deleteLevels(b, lost, null);
  b.state = []; b.stateFramebuffers = [];
}
