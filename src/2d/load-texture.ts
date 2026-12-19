// engine.loadTexture (engine.ts): fetches an image file and decodes it into a texture. This module loads with the first
// call, so a game that makes its textures from bytes downloads none of it.
//
// A `data:` address is decoded here and a Blob read directly: a strict sandbox's Content-Security-Policy may refuse to
// fetch either (docs/guides/restrictive-embeds.md). Other addresses, `blob:` ones included, go through fetch.
//
// The browser decodes to an ImageBitmap with straight alpha and no colour conversion, and the renderer copies it into
// an sRGB RGBA8 texture as it is: the bytes the file holds are the bytes a sprite samples.
import { EngineError, fail } from '../core/assert.ts';
import { linearFilter } from './texture-formats.ts';
import type { Renderer2D } from './renderer.ts';
import type { GpuTextureRecord } from './webgpu.ts';
import type { GlTextureRecord } from './webgl2.ts';
import type { Texture2D, TextureRecord } from './scene.ts';

function copyImage(base: Renderer2D['base'], record: TextureRecord, bitmap: ImageBitmap): void {
  if ('gpu' in base) {
    const { texture, extent } = record as GpuTextureRecord;
    base.gpu.device.queue.copyExternalImageToTexture({ source: bitmap }, { texture, premultipliedAlpha: false }, extent);
  } else {
    const gl = base.record.gl;
    // The renderer leaves UNPACK_ROW_LENGTH at zero and the bitmap's bytes and alpha unchanged.
    gl.bindTexture(gl.TEXTURE_2D, (record as GlTextureRecord).texture.handle);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, bitmap);
  }
}

/** The longest part of an address an error repeats; a `data:` address can hold the whole file. */
const SHOWN = 64;

/** The bytes of a `data:` address, decoded in place: a strict sandbox may refuse to fetch it. */
function dataBytes(address: string, shown: string): Blob {
  const comma = address.indexOf(',');
  if (comma < 0) fail(`2D loadTexture: ${shown} is a data: address without a comma before its data`);
  const header = address.slice(5, comma), body = address.slice(comma + 1);
  const type = header.split(';')[0];
  if (/;base64$/i.test(header)) {
    let text: string;
    try {
      text = atob(decodeURIComponent(body));
    } catch {
      fail(`2D loadTexture: ${shown} is a data: address whose base64 is broken`);
    }
    const bytes = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
    return new Blob([bytes], { type });
  }
  // Percent-encoding: each %XX is one byte, any other character its UTF-8 bytes.
  // Decode in the same buffer. Even a heavily escaped file needs only one Blob part.
  const bytes = new TextEncoder().encode(body);
  let length = 0;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] !== 37) {
      bytes[length++] = bytes[i];
      continue;
    }
    const pair = String.fromCharCode(bytes[i + 1], bytes[i + 2]);
    if (!/^[0-9a-f]{2}$/i.test(pair)) fail(`2D loadTexture: ${shown} is a data: address with a broken percent escape at byte ${comma + 1 + i}`);
    bytes[length++] = parseInt(pair, 16);
    i += 2;
  }
  return new Blob([bytes.subarray(0, length)], { type });
}

/** Fetches an address: a failed request names it and its status. */
async function fetched(address: string, shown: string): Promise<Blob> {
  try {
    const response = await fetch(address);
    if (!response.ok) fail(`2D loadTexture: ${shown} answered with status ${response.status}`);
    return await response.blob();
  } catch (error) {
    if (error instanceof EngineError) throw error;
    // A strict sandbox (an embed's Content-Security-Policy) refuses to fetch blob: addresses.
    if (address.startsWith('blob:')) fail(`2D loadTexture: could not fetch ${shown} (${String(error)}); pass the Blob itself`);
    fail(`2D loadTexture: could not fetch ${shown} (${String(error)})`);
  }
}

export async function loadTexture<R extends TextureRecord>(
  source: string | URL | Blob, options: { readonly filter?: 'nearest' | 'linear' } | undefined,
  renderer: Pick<Renderer2D<R>, 'maxTextureSize' | 'makeTexture' | 'base' | 'releaseTexture'>,
  textures: Map<Texture2D, R>, checkOpen: () => void, uploaded: (bytes: number) => void,
): Promise<Texture2D> {
  checkOpen();
  const address = typeof source === 'string' ? source : source instanceof URL ? source.href
    : source instanceof Blob ? null : fail('2D loadTexture: expected an address (a string or a URL) or a Blob');
  const shown = address === null ? `a Blob of ${(source as Blob).size} bytes`
    : address.length > SHOWN ? `${address.slice(0, SHOWN)}...` : address;
  if (options !== undefined && (options === null || typeof options !== 'object')) fail('2D loadTexture: options must be an object');
  const linear = linearFilter(options?.filter);
  if (typeof createImageBitmap !== 'function') fail('2D loadTexture: needs createImageBitmap, which this environment lacks');
  const blob = address === null ? source as Blob
    : /^data:/i.test(address) ? dataBytes(address, shown) : await fetched(address, shown);
  checkOpen();
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(blob, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
  } catch {
    fail(`2D loadTexture: ${shown} is not an image this browser can decode`);
  }
  try {
    checkOpen();
    const { width, height } = bitmap, limit = renderer.maxTextureSize;
    if (width > limit || height > limit) fail(`2D loadTexture: ${shown} is ${width}×${height}, over the GPU limit of ${limit} texels a side`);
    const record = renderer.makeTexture(width, height, false, 'rgba8', true);
    try {
      copyImage(renderer.base, record, bitmap);
    } catch (error) {
      renderer.releaseTexture(record);
      throw error;
    }
    record.linear = linear;
    uploaded(width * height * 4);
    const texture: Texture2D = Object.freeze({ width, height, format: 'rgba8' as const });
    textures.set(texture, record);
    return texture;
  } finally {
    bitmap.close();
  }
}
