/** CSS position of a 2D world origin, optionally quantized in physical pixels. */
export function screenOffset(center: number, zoom: number, cssSize: number, pixels: number, snap: boolean, phase = 0): number {
  const offset = cssSize * 0.5 - center * zoom;
  if (!snap || pixels === 0 || cssSize === 0) return offset;
  const ratio = pixels / cssSize;
  return (Math.round(offset * ratio - phase) + phase) / ratio;
}
