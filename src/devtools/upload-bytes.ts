// The bytes a recorded frame hands to the GPU, counted at the calls that hand them over: the queue's writes on WebGPU,
// the buffer and texture uploads of the context on WebGL 2. The arguments of each are those of
// https://www.w3.org/TR/webgpu/ and https://registry.khronos.org/webgl/specs/latest/2.0/.
import { override } from './frame-session.ts';

type Call = (...args: any[]) => unknown;

/** The bytes of `size` elements of `data` from element `offset`: an ArrayBuffer and a DataView count in bytes. */
function span(data: { byteLength: number; BYTES_PER_ELEMENT?: number }, offset = 0, size?: number): number {
  const element = data.BYTES_PER_ELEMENT ?? 1;
  return size ? size * element : data.byteLength - offset * element;
}

const extent = (s: any): [width: number, height: number, layers: number] =>
  [s.width ?? s[0] ?? 0, s.height ?? s[1] ?? 1, s.depthOrArrayLayers ?? s[2] ?? 1];

/** Calls `add` with the bytes of each write of `queue`, until the returned calls are made. */
export function tapQueueUploads(queue: GPUQueue, add: (bytes: number) => void): (() => void)[] {
  const tap = (name: string, bytes: (a: any[]) => number): (() => void) | null =>
    typeof (queue as unknown as Record<string, unknown>)[name] === 'function'
      ? override(queue as unknown as Record<string, Call>, name, original => (...args) => {
        add(bytes(args));
        return original(...args);
      }) : null;
  return [
    tap('writeBuffer', a => span(a[2], a[3], a[4])),
    tap('writeTexture', ([, data, layout, size]) => {
      const [, height, layers] = extent(size);
      const bytes = data.byteLength - (layout.offset ?? 0);
      return Math.min(bytes, (layout.bytesPerRow ?? bytes) * (layout.rowsPerImage ?? height) * layers);
    }),
    // An image has no length to read: four bytes a texel copied.
    tap('copyExternalImageToTexture', ([, , size]) => {
      const [width, height, layers] = extent(size);
      return width * height * layers * 4;
    }),
  ].filter(off => off !== null);
}

/** Bytes a texel of a client format and type (OpenGL ES 3.0 tables 3.2 and 3.3). A packed type holds a whole texel. */
function texel(gl: WebGL2RenderingContext, format: number, type: number): number {
  if (type === gl.UNSIGNED_INT_2_10_10_10_REV || type === gl.UNSIGNED_INT_10F_11F_11F_REV || type === gl.UNSIGNED_INT_24_8) return 4;
  const parts = format === gl.RGBA || format === gl.RGBA_INTEGER ? 4 : format === gl.RGB || format === gl.RGB_INTEGER ? 3
    : format === gl.RG || format === gl.RG_INTEGER ? 2 : 1;
  const bytes = type === gl.FLOAT || type === gl.UNSIGNED_INT || type === gl.INT ? 4
    : type === gl.HALF_FLOAT || type === gl.UNSIGNED_SHORT || type === gl.SHORT ? 2 : 1;
  return parts * bytes;
}

/** Calls `add` with the bytes of each upload of `gl`, until the returned calls are made. */
export function tapContextUploads(gl: WebGL2RenderingContext, add: (bytes: number) => void): (() => void)[] {
  const context = gl as unknown as Record<string, Call>;
  const tap = (name: string, bytes: (a: any[]) => number): (() => void) | null =>
    typeof context[name] === 'function' ? override(context, name, original => (...args) => {
      add(bytes(args));
      return original(...args);
    }) : null;
  // An image source has no length to read: four bytes a texel.
  const image = (source: any): number => (source?.width ?? 0) * (source?.height ?? 0) * 4;
  return [
    // A size alone allocates and uploads nothing.
    tap('bufferData', a => (typeof a[1] === 'number' || a[1] === null ? 0 : span(a[1], a[3], a[4]))),
    tap('bufferSubData', a => span(a[2], a[3], a[4])),
    // The region written, not the view it comes from: an upload may pass a whole table and an offset into it.
    tap('texSubImage2D', a => (a.length >= 9 ? a[4] * a[5] * texel(gl, a[6], a[7]) : image(a[6]))),
    tap('texSubImage3D', a => (a.length >= 11 ? a[5] * a[6] * a[7] * texel(gl, a[8], a[9]) : image(a.at(-1)))),
    tap('texImage2D', a => (a.length >= 9 ? (a[8] === null ? 0 : a[3] * a[4] * texel(gl, a[6], a[7])) : image(a[5]))),
    tap('texImage3D', a => (a[9] === null || a[9] === undefined ? 0 : a[3] * a[4] * a[5] * texel(gl, a[7], a[8]))),
    tap('compressedTexSubImage2D', a => (ArrayBuffer.isView(a[7]) ? span(a[7] as Uint8Array, a[8], a[9]) : a[7])),
    tap('compressedTexSubImage3D', a => (ArrayBuffer.isView(a[9]) ? span(a[9] as Uint8Array, a[10], a[11]) : a[9])),
  ].filter(off => off !== null);
}
