export const width = 512, height = 288, half = width / 2;
export const tolerance = 3, alphaTolerance = 0.02;
const red = 0xff0000, green = 0x00ff00;
// Integer pixel boundaries, no filtering. Both halves contain exactly the same layer.
const tiles = [
  { x: 14, y: 16, w: 2, h: 24, tint: red, a: 64 },
  { x: 16, y: 16, w: 200, h: 24, tint: red, a: 255 },
  { x: 216, y: 16, w: 2, h: 24, tint: red, a: 128 },
  { x: 16, y: 48, w: 200, h: 24, tint: red, a: 64 },
  { x: 16, y: 80, w: 200, h: 24, tint: red, a: 128 },
  { x: 16, y: 112, w: 200, h: 24, tint: red, a: 192 },
  { x: 16, y: 152, w: 136, h: 88, tint: red, a: 128 },
  { x: 88, y: 176, w: 128, h: 88, tint: green, a: 128 },
];
export const items = [...tiles, ...tiles.map(t => ({ ...t, x: t.x + half }))];
export const shift = (phase: number) => phase * 12;
export const opacity = (phase: number) => phase ? 128 / 255 : 1;

function encode(t: number): number {
  return t <= 0.0031308 ? 12.92 * t : 1.055 * Math.pow(t, 1 / 2.4) - 0.055;
}
function decode(t: number): number {
  return t <= 0.04045 ? t / 12.92 : Math.pow((t + 0.055) / 1.055, 2.4);
}

// Independent source-over oracle. Primary colors 0 and 1 are identical in both spaces.
// The final blue channel carries only background, even in the overlapping area.
export function reference(phase: number, direct = false) {
  const linear = new Uint8ClampedArray(width * height * 4);
  const encoded = new Uint8ClampedArray(linear.length);
  const coverage = new Float64Array(half * height);
  const k = direct ? 1 : opacity(phase);
  for (let y = 0; y < height; y++) for (let x = 0; x < half; x++) {
    let r = 0, g = 0, a = 0;
    for (const tile of tiles) {
      const dx = x - shift(phase) - tile.x, dy = y - tile.y;
      if (dx < 0 || dy < 0 || dx >= tile.w || dy >= tile.h) continue;
      const f = tile.a / 255;
      r = r * (1 - f) + (tile.tint === red ? f : 0);
      g = g * (1 - f) + (tile.tint === green ? f : 0);
      a = a * (1 - f) + f;
    }
    coverage[y * half + x] = a * k;
    for (let bg = 0; bg < 2; bg++) {
      const at = (y * width + x + half * bg) * 4;
      for (let c = 0; c < 3; c++) {
        const channel = c === 0 ? r : c === 1 ? g : 0;
        const v = direct ? (a ? channel / a : 0) : k * channel + bg * (1 - a * k);
        encoded[at + c] = Math.round(v * 255);
        linear[at + c] = Math.round(encode(v) * 255);
      }
      linear[at + 3] = encoded[at + 3] = direct ? Math.round(a * 255) : 255;
    }
  }
  return { linear, encoded, coverage, direct };
}

export function inspect(image: Uint8ClampedArray, expected: ReturnType<typeof reference>, model: 'linear' | 'encoded') {
  const ref = expected[model];
  let max = 0, wrong = 0, alphaError = 0, nonOpaque = 0, exactErrors = 0;
  let black = 0, white = 0;
  for (let y = 0; y < height; y++) for (let x = 0; x < half; x++) {
    const p = 4 * (y * width + x), q = p + half * 4, a = expected.coverage[y * half + x];
    const b0 = image[p + 2] / 255, b1 = image[q + 2] / 255;
    const measured = expected.direct ? image[p + 3] / 255 : 1 - (model === 'linear' ? decode(b1) - decode(b0) : b1 - b0);
    alphaError = Math.max(alphaError, Math.abs(measured - a));
    for (const i of [p, q]) {
      const d = Math.max(Math.abs(image[i] - ref[i]), Math.abs(image[i + 1] - ref[i + 1]), Math.abs(image[i + 2] - ref[i + 2]));
      max = Math.max(max, d);
      if (expected.direct) alphaError = Math.max(alphaError, Math.abs(image[i + 3] / 255 - a));
      else if (image[i + 3] !== 255) nonOpaque++;
      if ((a === 0 || a === 1) && d) exactErrors++;
      if (d > tolerance) { wrong++; if (i === p) black++; else white++; }
    }
  }
  const matches = !nonOpaque && !wrong && !exactErrors && alphaError <= alphaTolerance;
  return { model, matches, max, wrong, black, white, exactErrors, nonOpaque, alphaError };
}
