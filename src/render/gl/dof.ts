// Depth of field on WebGL 2 (post-dof-pass.ts; GLSL in shaders/gl/dof.glsl.ts): prefilter, tiles and gather at half
// the canvas resolution into WebGPU's formats (RGBA16F colour and CoC, R16F tile reach, RGBA16F result), which the
// output pass blends over the scene as on WebGPU. Like WebGPU's, the textures are sized from the canvas, allocated the
// first frame depth of field is on, and kept afterwards; they need float colour targets (EXT_color_buffer_float).
//
// The passes read a single-sample copy of the scene depth: a DEPTH_COMPONENT32F texture the scene's depth renderbuffer
// is blitted into over the rendered sub-rectangle (a renderbuffer cannot be sampled). Under MSAA the blit resolves
// the depth samples as the context chooses, where WebGPU's depth resolve keeps the nearest, so the CoC of an
// antialiased edge may differ between the backends; elsewhere every sample of a pixel holds the same depth.

import { EngineError } from '../../core/assert.ts';
import { linkProgram } from '../../gpu/gl.ts';
import { release, type GlOwner, type GlTexture, type GpuMemory } from '../../gpu/resources.ts';
import { createGlTexture } from '../../gpu/resources-gl.ts';
import { dofFragmentGlsl } from '../../../shaders/gl/dof.glsl.ts';
import { OUTPUT_VERTEX_GLSL } from '../../../shaders/gl/output.glsl.ts';
import { dofSizes, PostStruct } from '../post-settings.ts';
import { POST_BINDING } from './programs.ts';

export interface GlDof {
  readonly gl: WebGL2RenderingContext;
  readonly prefilter: WebGLProgram;
  readonly tiles: WebGLProgram;
  readonly gather: WebGLProgram;
  /** Colour and CoC, tile reach, and the blurred (premultiplied) result, with a framebuffer each (empty until allocated). */
  textures: GlTexture[];
  framebuffers: WebGLFramebuffer[];
  canvasWidth: number;
  canvasHeight: number;
  /** The single-sample scene depth at the scene target's size, and the framebuffer the blit writes it through. */
  depth: GlTexture | null;
  depthFramebuffer: WebGLFramebuffer | null;
}

/** Links the three programs (engine creation: no compile at the first frame that turns depth of field on). */
export function createGlDof(gl: WebGL2RenderingContext): GlDof {
  const link = (label: string, fragment: string, units: Readonly<Record<string, number>>): WebGLProgram => {
    const program = linkProgram(gl, label, OUTPUT_VERTEX_GLSL, fragment);
    gl.useProgram(program);
    for (const [name, unit] of Object.entries(units)) gl.uniform1i(gl.getUniformLocation(program, name), unit);
    gl.uniformBlockBinding(program, gl.getUniformBlockIndex(program, PostStruct.name), POST_BINDING);
    return program;
  };
  const programs: WebGLProgram[] = [];
  try {
    programs.push(link('dof prefilter', dofFragmentGlsl('prefilter'), { sceneColor: 0, sceneDepth: 1 }));
    programs.push(link('dof tiles', dofFragmentGlsl('tiles'), { cocTex: 0 }));
    programs.push(link('dof gather', dofFragmentGlsl('gather'), { cocTex: 0, tileTex: 1 }));
  } catch (error) {
    for (const p of programs) gl.deleteProgram(p);
    throw error;
  } finally {
    gl.useProgram(null);
  }
  return {
    gl, prefilter: programs[0], tiles: programs[1], gather: programs[2],
    textures: [], framebuffers: [], canvasWidth: 0, canvasHeight: 0, depth: null, depthFramebuffer: null,
  };
}

/**
 * Sizes the passes for the canvas and the depth copy for the scene target (`targetWidth` × `targetHeight`): on the
 * first frame that needs them and after a resize, never in between.
 */
export function fitGlDof(
  owner: GlOwner, mem: GpuMemory, d: GlDof, canvasWidth: number, canvasHeight: number, targetWidth: number, targetHeight: number,
): void {
  const gl = d.gl;
  if (d.depth === null || d.depth.width !== targetWidth || d.depth.height !== targetHeight) {
    deleteDepth(d, owner.lost, mem);
    const depth = createGlTexture(owner, mem, { label: 'dof scene depth', width: targetWidth, height: targetHeight, internalFormat: gl.DEPTH_COMPONENT32F, bytesPerTexel: 4 }, 'target');
    // Depth is not filterable: read with texelFetch, and NEAREST so the texture is complete.
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.bindTexture(gl.TEXTURE_2D, null);
    d.depth = depth;
    d.depthFramebuffer = framebufferOf(gl, gl.DEPTH_ATTACHMENT, depth.handle);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }
  if (d.canvasWidth === canvasWidth && d.canvasHeight === canvasHeight && d.textures.length > 0) return;
  deletePasses(d, owner.lost, mem);
  const { half, tiles } = dofSizes(canvasWidth, canvasHeight);
  const descs = [
    { label: 'dof coc', size: half, format: gl.RGBA16F, bytes: 8 },
    { label: 'dof tiles', size: tiles, format: gl.R16F, bytes: 2 },
    { label: 'dof result', size: half, format: gl.RGBA16F, bytes: 8 },
  ];
  for (const { label, size, format, bytes } of descs) {
    const t = createGlTexture(owner, mem, { label, width: size[0], height: size[1], internalFormat: format, bytesPerTexel: bytes }, 'target');
    d.textures.push(t);
    d.framebuffers.push(framebufferOf(gl, gl.COLOR_ATTACHMENT0, t.handle));
  }
  gl.bindTexture(gl.TEXTURE_2D, null);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  d.canvasWidth = canvasWidth; d.canvasHeight = canvasHeight;
}

function framebufferOf(gl: WebGL2RenderingContext, attachment: GLenum, texture: WebGLTexture): WebGLFramebuffer {
  const fbo = gl.createFramebuffer();
  if (fbo === null) throw new EngineError('WebGL could not create a depth of field framebuffer (context lost?)');
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, attachment, gl.TEXTURE_2D, texture, 0);
  return fbo;
}

/**
 * The depth of field passes after the main pass (post-chain.ts executePost): the depth blit from `sceneFramebuffer`
 * (the main pass's, with the depth renderbuffer) over the rendered `renderWidth` × `renderHeight`, then prefilter,
 * tiles and gather. `scene` is the resolved scene colour; `sampler` filters linearly and clamps (the renderer's scene
 * sampler). Expects the empty vertex array bound and blending off; leaves no framebuffer or program bound and texture
 * unit 0 active. `reps`: PostSettings.passRepeat.
 */
export function drawGlDof(
  d: GlDof, sceneFramebuffer: WebGLFramebuffer, scene: WebGLTexture, sampler: WebGLSampler, renderWidth: number, renderHeight: number, reps: number,
): void {
  const gl = d.gl, [coc, tiles, result] = d.textures;
  for (let r = 0; r < reps; r++) {
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, sceneFramebuffer);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, d.depthFramebuffer);
    gl.blitFramebuffer(0, 0, renderWidth, renderHeight, 0, 0, renderWidth, renderHeight, gl.DEPTH_BUFFER_BIT, gl.NEAREST);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);

    gl.bindFramebuffer(gl.FRAMEBUFFER, d.framebuffers[0]);
    gl.viewport(0, 0, coc.width, coc.height);
    gl.useProgram(d.prefilter);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, scene);
    gl.bindSampler(0, sampler);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, d.depth!.handle);
    gl.bindSampler(1, null);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // The tiles and the gather read with texelFetch, which ignores filtering: no sampler.
    gl.bindFramebuffer(gl.FRAMEBUFFER, d.framebuffers[1]);
    gl.viewport(0, 0, tiles.width, tiles.height);
    gl.useProgram(d.tiles);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, coc.handle);
    gl.bindSampler(0, null);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    gl.bindFramebuffer(gl.FRAMEBUFFER, d.framebuffers[2]);
    gl.viewport(0, 0, result.width, result.height);
    gl.useProgram(d.gather);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, tiles.handle);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.activeTexture(gl.TEXTURE0);
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.useProgram(null);
}

function deletePasses(d: GlDof, lost: boolean, mem: GpuMemory | null): void {
  if (!lost) for (const f of d.framebuffers) d.gl.deleteFramebuffer(f);
  if (mem !== null) for (const t of d.textures) release(mem, t);
  d.textures = []; d.framebuffers = [];
}

function deleteDepth(d: GlDof, lost: boolean, mem: GpuMemory | null): void {
  if (!lost && d.depthFramebuffer !== null) d.gl.deleteFramebuffer(d.depthFramebuffer);
  if (mem !== null) release(mem, d.depth);
  d.depth = null; d.depthFramebuffer = null;
}

/** Deletes the programs and framebuffers; the textures go with the renderer's memory scope. */
export function deleteGlDof(d: GlDof, lost: boolean): void {
  if (!lost) for (const p of [d.prefilter, d.tiles, d.gather]) d.gl.deleteProgram(p);
  deletePasses(d, lost, null);
  deleteDepth(d, lost, null);
}
