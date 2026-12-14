import { bufferUploadBytes, trackGpuWork } from '../../harness/census.ts';

export interface Counts { draws: number; bufferBytes: number; textureBytes: number }

export function gpuCounters() {
  const work = trackGpuWork();
  return (render: () => void): Counts => {
    const before = work.read().uploads;
    work.beginFrame(1);
    try { render(); } finally { work.endFrame(); }
    const { frame, uploads } = work.read();
    return {
      draws: frame!.directDraws + frame!.bundledDraws,
      bufferBytes: uploads.writeBuffer + uploads.mappedBuffer - before.writeBuffer - before.mappedBuffer,
      textureBytes: uploads.writeTexture + uploads.externalImage - before.writeTexture - before.externalImage,
    };
  };
}

// The two fixtures use RGBA8 textures. Count logical CPU writes, excluding allocations with no source and GPU copies.
export function glCount(gl: WebGL2RenderingContext, render: () => void): Counts {
  const counts = { draws: 0, bufferBytes: 0, textureBytes: 0 };
  const restore: (() => void)[] = [];
  function wrap(name: keyof WebGL2RenderingContext, observe: (args: unknown[]) => void): void {
    const original = Reflect.get(gl, name);
    if (typeof original !== 'function') return;
    const own = Object.getOwnPropertyDescriptor(gl, name);
    Reflect.set(gl, name, function (this: WebGL2RenderingContext, ...args: unknown[]) {
      const result = Reflect.apply(original, this, args);
      observe(args);
      return result;
    });
    restore.push(() => {
      if (own) Object.defineProperty(gl, name, own);
      else Reflect.deleteProperty(gl, name);
    });
  }
  const sourceBytes = (data: unknown, offset?: unknown, size?: unknown): number =>
    ArrayBuffer.isView(data) || data instanceof ArrayBuffer
      ? bufferUploadBytes(data, typeof offset === 'number' ? offset : 0, typeof size === 'number' && size > 0 ? size : undefined) : 0;
  const textureBytes = (data: unknown, width?: unknown, height?: unknown): number => {
    if (data === null || typeof data !== 'object') return 0;
    if (typeof width === 'number' && typeof height === 'number') return width * height * 4;
    if ('width' in data && 'height' in data && typeof data.width === 'number' && typeof data.height === 'number') {
      return data.width * data.height * 4;
    }
    return 0;
  };
  for (const name of ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced', 'drawRangeElements'] as const) {
    wrap(name, () => { counts.draws++; });
  }
  wrap('bufferData', a => { counts.bufferBytes += sourceBytes(a[1], a[3], a[4]); });
  wrap('bufferSubData', a => { counts.bufferBytes += sourceBytes(a[2], a[3], a[4]); });
  wrap('texImage2D', a => { counts.textureBytes += a.length >= 9 ? textureBytes(a[8], a[3], a[4]) : textureBytes(a[5]); });
  wrap('texSubImage2D', a => { counts.textureBytes += a.length >= 9 ? textureBytes(a[8], a[4], a[5]) : textureBytes(a[6]); });
  try { render(); } finally { while (restore.length) restore.pop()!(); }
  return counts;
}
