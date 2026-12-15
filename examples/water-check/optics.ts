// Orthographic camera, 30 degrees down. Track red geometry below the waterline in a strip around x = 1.5 m.
// The direct view of the bank is above it, and the blue post is to its left.
import { W, H, ppm } from '../weather-check/shared.ts';

const centre = W / 2 + 1.5 * ppm;

function marker(image: Uint8ClampedArray) {
  const pixels = new Set<number>();
  let x = 0, y = 0;
  for (let row = H / 3 + 4; row < H - 12; row++) for (let col = centre - ppm; col < centre + ppm; col++) {
    const i = (row * W + col) * 4;
    if (image[i] > 170 && image[i + 1] < 60 && image[i + 2] < 60) {
      pixels.add(i);
      x += col + 0.5;
      y += row + 0.5;
    }
  }
  const count = pixels.size;
  return { pixels, count, x: x / (count || 1), y: y / (count || 1) };
}

function changed(a: ReturnType<typeof marker>, b: ReturnType<typeof marker>): number {
  let n = 0;
  for (const i of a.pixels) if (!b.pixels.has(i)) n++;
  for (const i of b.pixels) if (!a.pixels.has(i)) n++;
  return n;
}

export function refraction(straight: Uint8ClampedArray, bent: Uint8ClampedArray) {
  // A 1 m square painted on the sloping bed projects to 40 by 20 pixels. Snell's law at 60 degrees
  // incidence gives the angle between the refracted and straight rays. Its sine times the submerged
  // path is the downward shift of the sample, so the image of the square must move up by that much.
  const a = marker(straight), b = marker(bent);
  const depth = 0.755, incidence = Math.PI / 3;
  const row = H / 2 + (depth * Math.sin(incidence) + (1.3 - 0.5) * Math.cos(incidence)) * ppm;
  const angle = incidence - Math.asin(Math.sin(incidence) / 1.333);
  const expected = 0.85 * ppm * depth / Math.cos(incidence) * Math.sin(angle);
  const dy = a.y - b.y;
  return {
    pass: Math.abs(a.count - 800) < 120 && Math.abs(b.count - 800) < 120
      && Math.abs(a.x - centre) < 2 && Math.abs(b.x - centre) < 2 && Math.abs(a.y - row) < 2 && Math.abs(dy - expected) < 2,
    measured: { straight: a.count, bent: b.count, x0: a.x, x1: b.x, y0: a.y, y1: b.y, dy, expected },
  };
}

export function waves(flat: Uint8ClampedArray, repeat: Uint8ClampedArray, first: Uint8ClampedArray, later: Uint8ClampedArray) {
  const a = marker(flat), b = marker(repeat), c = marker(first), d = marker(later);
  const noise = changed(a, b), deformed = changed(b, c), moving = changed(c, d);
  return {
    pass: a.count > 110 && c.count > 90 && d.count > 90 && noise <= 2 && deformed > 80 && moving > 30,
    measured: { flat: a.count, first: c.count, later: d.count, noise, deformed, moving },
  };
}
