// The WebGL 2 objects of resources.ts's memory scopes: buffers, textures and renderbuffers. Apart from resources.ts,
// which both backends share (scopes, counting, the record types), so a WebGPU start does not download them
// (tools/check-architecture.ts). Constants come from the context, never from the WebGL2RenderingContext global, so the
// module still loads in Node.

import { EngineError } from '../core/assert.ts';
import {
  COUNT_BUFFER, COUNT_TARGET, COUNT_TEXTURE, align4, checkOpen, record,
  type GlBuffer, type GlOwner, type GlRenderbuffer, type GlTexture, type GlTextureCounter, type GlTextureDesc, type GpuMemory,
} from './resources.ts';

/**
 * A WebGL buffer of `size` bytes bound to `target` (ARRAY_BUFFER, ELEMENT_ARRAY_BUFFER, UNIFORM_BUFFER) and
 * left bound there. Its default usage is DYNAMIC_DRAW. Readback buffers can specify STREAM_READ.
 */
export function createGlBuffer(owner: GlOwner, mem: GpuMemory, label: string, size: number, target: GLenum, usage: GLenum = owner.gl.DYNAMIC_DRAW): GlBuffer {
  checkOpen(mem, label);
  const gl = owner.gl, handle = gl.createBuffer();
  if (handle === null) throw new EngineError(`${label}: WebGL could not create a buffer (context lost?)`);
  const bytes = Math.max(16, align4(size));
  gl.bindBuffer(target, handle);
  gl.bufferData(target, bytes, usage);
  const buffer: GlBuffer = { label, gl, handle, size: bytes, destroy: () => { if (!owner.lost) gl.deleteBuffer(handle); } };
  return record(mem, buffer, COUNT_BUFFER, bytes);
}

function newTexture(
  owner: GlOwner, mem: GpuMemory, label: string, width: number, height: number, layers: number, target: GLenum,
): GlTexture {
  checkOpen(mem, label);
  const gl = owner.gl, handle = gl.createTexture();
  if (handle === null) throw new EngineError(`${label}: WebGL could not create a texture (context lost?)`);
  gl.bindTexture(target, handle);
  return { label, gl, handle, width, height, layers, destroy: () => { if (!owner.lost) gl.deleteTexture(handle); } };
}

/** A single-level 2D image. No arrays, volume textures, cube faces or mip accounting on the sprite path. */
export function createGlImage(
  owner: GlOwner, mem: GpuMemory, label: string, width: number, height: number, format: GLenum, bytesPerTexel: number, target: boolean,
): GlTexture {
  const gl = owner.gl, texture = newTexture(owner, mem, label, width, height, 1, gl.TEXTURE_2D);
  gl.texStorage2D(gl.TEXTURE_2D, 1, format, width, height);
  return record(mem, texture, target ? COUNT_TARGET : COUNT_TEXTURE, width * height * bytesPerTexel);
}

/**
 * An immutable texture (texStorage2D, or texStorage3D for an array) left bound to its target on the active unit.
 * `counter` names the byte counter it adds to (GlTextureCounter); a cube map counts six faces.
 */
export function createGlTexture(owner: GlOwner, mem: GpuMemory, desc: GlTextureDesc, counter: GlTextureCounter = 'texture'): GlTexture {
  const gl = owner.gl, levels = desc.levels ?? 1, layers = desc.layers ?? 1, target = desc.target ?? gl.TEXTURE_2D;
  const texture = newTexture(owner, mem, desc.label, desc.width, desc.height, layers, target);
  const volume = target === gl.TEXTURE_3D;
  if (target === gl.TEXTURE_2D_ARRAY || volume) gl.texStorage3D(target, levels, desc.internalFormat, desc.width, desc.height, layers);
  else gl.texStorage2D(target, levels, desc.internalFormat, desc.width, desc.height);
  // A 3D texture's depth halves with its levels, as its width and height do; array layers and cube faces do not.
  let faces = target === gl.TEXTURE_CUBE_MAP ? 6 : layers;
  let w = desc.width, h = desc.height, bytes = 0;
  for (let l = 0; l < levels; l++) {
    bytes += w * h * desc.bytesPerTexel * faces;
    w = Math.max(1, w >> 1); h = Math.max(1, h >> 1);
    if (volume) faces = Math.max(1, faces >> 1);
  }
  return record(mem, texture, counter === 'target' ? COUNT_TARGET : counter === 'buffer' ? COUNT_BUFFER : COUNT_TEXTURE, bytes);
}

/**
 * A renderbuffer (multisampled when `samples` > 1) left bound to RENDERBUFFER, counted as a render target:
 * `bytesPerSample` × samples × width × height.
 */
export function createGlRenderbuffer(
  owner: GlOwner, mem: GpuMemory, label: string, internalFormat: GLenum, width: number, height: number, samples: number, bytesPerSample: number,
): GlRenderbuffer {
  checkOpen(mem, label);
  const gl = owner.gl, handle = gl.createRenderbuffer();
  if (handle === null) throw new EngineError(`${label}: WebGL could not create a renderbuffer (context lost?)`);
  gl.bindRenderbuffer(gl.RENDERBUFFER, handle);
  if (samples > 1) gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, internalFormat, width, height);
  else gl.renderbufferStorage(gl.RENDERBUFFER, internalFormat, width, height);
  const rb: GlRenderbuffer = { label, gl, handle, width, height, samples, destroy: () => { if (!owner.lost) gl.deleteRenderbuffer(handle); } };
  return record(mem, rb, COUNT_TARGET, width * height * Math.max(1, samples) * bytesPerSample);
}

/** What a WebGL object cannot be asked for: its internal format (or block format name), mip levels, layers or depth. */
export type GlShape = (object: GlTexture | GlRenderbuffer, format: GLenum | string, levels: number, layers: number) => void;

/** For the memory inspector (memory-inspector.ts): `shape` is told of every texture and renderbuffer made here, until the returned call. */
export function watchGlShapes(shape: GlShape): () => void {
  const image = createGlImage, texture = createGlTexture, renderbuffer = createGlRenderbuffer;
  // @ts-expect-error a module may reassign its own function declaration (resources.ts watchMemory)
  createGlImage = (...args: Parameters<typeof image>): GlTexture => {
    const made = image(...args);
    shape(made, args[5], 1, 1);
    return made;
  };
  // @ts-expect-error as above
  createGlTexture = (...args: Parameters<typeof texture>): GlTexture => {
    const made = texture(...args), [owner, , desc] = args;
    shape(made, desc.internalFormat, desc.levels ?? 1, desc.target === owner.gl.TEXTURE_CUBE_MAP ? 6 : desc.layers ?? 1);
    return made;
  };
  // @ts-expect-error as above
  createGlRenderbuffer = (...args: Parameters<typeof renderbuffer>): GlRenderbuffer => {
    const made = renderbuffer(...args);
    shape(made, args[3], 1, 1);
    return made;
  };
  return () => {
    // @ts-expect-error as above
    createGlImage = image;
    // @ts-expect-error as above
    createGlTexture = texture;
    // @ts-expect-error as above
    createGlRenderbuffer = renderbuffer;
  };
}
