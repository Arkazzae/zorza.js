/** Reuses the readback surface while giving every frame its own pixel array. */
export function createFrameReader(width: number, height: number): (source: CanvasImageSource) => Uint8ClampedArray {
  const copy = new OffscreenCanvas(width, height);
  const context = copy.getContext('2d', { willReadFrequently: true })!;
  // Replace the previous frame, including pixels that have become transparent.
  context.globalCompositeOperation = 'copy';
  const read = (source: CanvasImageSource): Uint8ClampedArray => {
    context.drawImage(source, 0, 0);
    return context.getImageData(0, 0, width, height).data;
  };

  // Warm the same 2D context with initialized pixels before touching the renderer's canvas.
  const sample = new OffscreenCanvas(width, height);
  const paint = sample.getContext('2d')!;
  paint.fillStyle = '#2468ac';
  paint.fillRect(0, 0, width, height);
  read(sample);
  return read;
}
