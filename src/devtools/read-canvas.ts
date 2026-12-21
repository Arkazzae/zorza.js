// The readback a capture's checkpoints use in a browser, apart from replay.ts so that tools can read capture files.
import { fail } from '../core/assert.ts';
import type { ReplayImage } from './replay.ts';

/** Reads a canvas as a picture. Call it in the same task as the draw, before the browser takes the canvas away. */
export function readCanvas(canvas: HTMLCanvasElement | OffscreenCanvas): ReplayImage {
  const { width, height } = canvas;
  const context = new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true })
    ?? fail('readCanvas: no 2d context');
  context.drawImage(canvas, 0, 0);
  return { width, height, data: context.getImageData(0, 0, width, height).data };
}
