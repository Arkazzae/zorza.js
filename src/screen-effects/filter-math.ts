// CPU twins of the screen effects' filters (shaders/antialias.wgsl.ts, shaders/motion-blur.wgsl.ts and their GLSL
// twins), for the tests and the check page: the same steps in the same order on RGBA floats. Images are rows from the top.
// FXAA: T. Lottes, "FXAA", 2009, with the end search and sub-pixel term of FXAA 3.11 (2011) and a search schedule of
// this engine's own (shaders/antialias.wgsl.ts). SMAA: J. Jimenez et al., "SMAA: Enhanced Subpixel Morphological Antialiasing", 2012.
// Motion blur: M. McGuire et al., "A Reconstruction Filter for Plausible Motion Blur", 2012, jittered by the interleaved
// gradient noise of J. Jimenez, "Next Generation Post Processing in Call of Duty: Advanced Warfare", 2014.

export interface Image {
  readonly width: number;
  readonly height: number;
  /** RGBA per pixel. */
  readonly data: Float32Array;
}

export function image(width: number, height: number): Image {
  return { width, height, data: new Float32Array(width * height * 4) };
}

const clamp = (v: number, low: number, high: number): number => Math.min(high, Math.max(low, v));
const smoothstep = (a: number, b: number, x: number): number => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};

function channel(img: Image, x: number, y: number, c: number): number {
  return img.data[(clamp(y, 0, img.height - 1) * img.width + clamp(x, 0, img.width - 1)) * 4 + c];
}

/** The bilinear tap at a position in pixels (centres at halves), clamped to the image. */
function tap(img: Image, x: number, y: number, c: number): number {
  const u = clamp(x, 0.5, img.width - 0.5) - 0.5, v = clamp(y, 0.5, img.height - 0.5) - 0.5;
  const x0 = Math.floor(u), y0 = Math.floor(v), fx = u - x0, fy = v - y0;
  const top = channel(img, x0, y0, c) * (1 - fx) + channel(img, x0 + 1, y0, c) * fx;
  const bottom = channel(img, x0, y0 + 1, c) * (1 - fx) + channel(img, x0 + 1, y0 + 1, c) * fx;
  return top * (1 - fy) + bottom * fy;
}

export interface FxaaSettings {
  readonly subpixel: number;
  readonly threshold: number;
  readonly thresholdMin: number;
}

export const FXAA_DEFAULTS: FxaaSettings = { subpixel: 0.75, threshold: 0.125, thresholdMin: 1 / 32 };
/** The end search's taps a side: unit steps for the first FXAA_NEAR of them, each later one FXAA_GROWTH times the last. */
const FXAA_TAPS = 10, FXAA_NEAR = 4, FXAA_GROWTH = 1.5;

/** FXAA of an opaque picture. */
export function fxaa(img: Image, settings: FxaaSettings = FXAA_DEFAULTS): Image {
  const out = image(img.width, img.height);
  const luma = (x: number, y: number): number => 0.299 * channel(img, x, y, 0) + 0.587 * channel(img, x, y, 1) + 0.114 * channel(img, x, y, 2);
  const lumaTap = (x: number, y: number): number => 0.299 * tap(img, x, y, 0) + 0.587 * tap(img, x, y, 1) + 0.114 * tap(img, x, y, 2);
  for (let y = 0; y < img.height; y++) for (let x = 0; x < img.width; x++) {
    const o = (y * img.width + x) * 4;
    out.data.set(img.data.subarray(o, o + 4), o);
    const m = luma(x, y), n = luma(x, y - 1), s = luma(x, y + 1), w = luma(x - 1, y), e = luma(x + 1, y);
    const top = Math.max(m, n, s, w, e), contrast = top - Math.min(m, n, s, w, e);
    if (contrast < Math.max(settings.thresholdMin, top * settings.threshold) || contrast <= 0) continue;
    const nw = luma(x - 1, y - 1), ne = luma(x + 1, y - 1), sw = luma(x - 1, y + 1), se = luma(x + 1, y + 1);
    const around = (2 * (n + s + w + e) + nw + ne + sw + se) / 12;
    const detail = smoothstep(0, 1, Math.abs(around - m) / contrast);
    const horizontal = Math.abs(nw - 2 * w + sw) + 2 * Math.abs(n - 2 * m + s) + Math.abs(ne - 2 * e + se)
      >= Math.abs(nw - 2 * n + ne) + 2 * Math.abs(w - 2 * m + e) + Math.abs(sw - 2 * s + se);
    const before = horizontal ? n : w, after = horizontal ? s : e;
    const back = Math.abs(before - m) >= Math.abs(after - m), sign = back ? -1 : 1;
    const ax = horizontal ? 0 : sign, ay = horizontal ? sign : 0, lx = horizontal ? 1 : 0, ly = horizontal ? 0 : 1;
    const gradient = 0.25 * Math.max(Math.abs(before - m), Math.abs(after - m));
    const level = 0.5 * (m + (back ? before : after));
    const cx = x + 0.5, cy = y + 0.5, ex = cx + ax * 0.5, ey = cy + ay * 0.5;
    let toStart = 0, toEnd = 0, start = 0, end = 0, startFound = false, endFound = false;
    for (let i = 0, stride = 1; i < FXAA_TAPS && !(startFound && endFound); i++, stride *= i >= FXAA_NEAR ? FXAA_GROWTH : 1) {
      if (!startFound) {
        toStart += stride;
        start = lumaTap(ex - lx * toStart, ey - ly * toStart) - level;
        startFound = Math.abs(start) >= gradient;
      }
      if (!endFound) {
        toEnd += stride;
        end = lumaTap(ex + lx * toEnd, ey + ly * toEnd) - level;
        endFound = Math.abs(end) >= gradient;
      }
    }
    const nearest = toStart < toEnd ? start : end;
    let offset = (nearest < 0) !== (m - level < 0) ? 0.5 - Math.min(toStart, toEnd) / (toStart + toEnd) : 0;
    offset = Math.max(offset, detail * detail * settings.subpixel);
    for (let c = 0; c < 3; c++) out.data[o + c] = tap(img, cx + ax * offset, cy + ay * offset, c);
  }
  return out;
}

/** SMAA's edge search reaches at most this many pixels each way. */
export const SMAA_SEARCH = 16;

function piece(x0: number, h0: number, x1: number, h1: number, from: number, out: number[]): void {
  const a = Math.max(x0, from), b = Math.min(x1, from + 1);
  if (b <= a) return;
  const u = h0 + (h1 - h0) * (a - x0) / (x1 - x0), w = h0 + (h1 - h0) * (b - x0) / (x1 - x0);
  const add = (area: number): void => { out[area > 0 ? 0 : 1] += Math.abs(area); };
  if (u * w >= 0) { add(0.5 * (u + w) * (b - a)); return; }
  const cut = u / (u - w) * (b - a);
  add(0.5 * u * cut);
  add(0.5 * w * (b - a - cut));
}

/**
 * The areas the reconstructed line cuts off the pixel `d1` from its start in a run of d1 + d2 + 1 pixels, whose ends
 * sit at heights e1 and e2 (±0.5, or 0 where nothing crosses): [into this pixel, into the one across the edge].
 */
export function smaaCoverage(e1: number, e2: number, d1: number, d2: number): [number, number] {
  const run = d1 + d2 + 1, out: [number, number] = [0, 0];
  if (e1 * e2 < 0) piece(0, e1, run, e2, d1, out);
  else {
    piece(0, e1, run / 2, 0, d1, out);
    piece(run / 2, 0, run, e2, d1, out);
  }
  return out;
}

/** SMAA 1x (orthogonal patterns) of an opaque picture, its intermediate targets held in 8 bits as the GPU's are. */
export function smaa(img: Image, threshold = 0.1): Image {
  const { width, height } = img;
  const luma = (x: number, y: number): number => 0.2126 * channel(img, x, y, 0) + 0.7152 * channel(img, x, y, 1) + 0.0722 * channel(img, x, y, 2);
  const edges = new Uint8Array(width * height * 2), weights = new Float32Array(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const m = luma(x, y), l = luma(x - 1, y), t = luma(x, y - 1), dl = Math.abs(m - l), dt = Math.abs(m - t);
    if (dl < threshold && dt < threshold) continue;
    const most = Math.max(dl, dt, Math.abs(m - luma(x + 1, y)), Math.abs(m - luma(x, y + 1)));
    const o = (y * width + x) * 2;
    edges[o] = dl >= threshold && 2 * dl >= Math.max(most, Math.abs(l - luma(x - 2, y))) ? 1 : 0;
    edges[o + 1] = dt >= threshold && 2 * dt >= Math.max(most, Math.abs(t - luma(x, y - 2))) ? 1 : 0;
  }
  const edge = (x: number, y: number, c: number): number => x < 0 || y < 0 || x >= width || y >= height ? 0 : edges[(y * width + x) * 2 + c];
  // `mine`: the channel of the run's edges; `cross`: of those crossing its ends.
  const pass = (x: number, y: number, lx: number, ly: number, mine: number, out: number): void => {
    const cross = 1 - mine, ax = ly, ay = lx;
    const crossing = (px: number, py: number): number => edge(px, py, cross) + edge(px - ax, py - ay, cross);
    let sx = x, sy = y, d1 = 0, ex = x, ey = y, d2 = 0;
    while (d1 < SMAA_SEARCH && crossing(sx, sy) === 0 && edge(sx - lx, sy - ly, mine) > 0) { sx -= lx; sy -= ly; d1++; }
    while (d2 < SMAA_SEARCH && crossing(ex + lx, ey + ly) === 0 && edge(ex + lx, ey + ly, mine) > 0) { ex += lx; ey += ly; d2++; }
    const e1 = 0.5 * (edge(sx, sy, cross) - edge(sx - ax, sy - ay, cross));
    const e2 = 0.5 * (edge(ex + lx, ey + ly, cross) - edge(ex + lx - ax, ey + ly - ay, cross));
    if (e1 === 0 && e2 === 0) return;
    const [mineArea, otherArea] = smaaCoverage(e1, e2, d1, d2);
    weights[(y * width + x) * 4 + out] = Math.round(mineArea * 255) / 255;
    weights[(y * width + x) * 4 + out + 1] = Math.round(otherArea * 255) / 255;
  };
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    if (edge(x, y, 1) > 0) pass(x, y, 1, 0, 1, 0);
    if (edge(x, y, 0) > 0) pass(x, y, 0, 1, 0, 2);
  }
  const weight = (x: number, y: number, c: number): number => x >= width || y >= height ? 0 : weights[(y * width + x) * 4 + c];
  const out = image(width, height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const o = (y * width + x) * 4;
    out.data.set(img.data.subarray(o, o + 4), o);
    const top = weight(x, y, 0), bottom = weight(x, y + 1, 1), left = weight(x, y, 2), right = weight(x + 1, y, 3);
    const sideways = Math.max(left, right) > Math.max(top, bottom);
    const a = sideways ? left : top, b = sideways ? right : bottom;
    if (a + b <= 0) continue;
    const sx = sideways ? 1 : 0, sy = sideways ? 0 : 1;
    for (let c = 0; c < 3; c++) {
      const here = channel(img, x, y, c);
      const first = here + (channel(img, x - sx, y - sy, c) - here) * a, second = here + (channel(img, x + sx, y + sy, c) - here) * b;
      out.data[o + c] = (first * a + second * b) / (a + b);
    }
  }
  return out;
}

export interface MotionFrame {
  readonly color: Image;
  /** Each pixel's motion since the last frame in pixels, current minus previous, y down (x, y). */
  readonly velocity: Float32Array;
  /** Each pixel's distance along the view axis in metres. */
  readonly depth: Float32Array;
}

export interface MotionSettings {
  readonly shutter: number;
  readonly radius: number;
  readonly depthRange: number;
  /** The tile size in pixels (MotionBlurOptions.maxRadius). */
  readonly tile: number;
}

/** A velocity x at or above this marks a pixel without one (taa-math.ts TAA_INVALID_VELOCITY). */
const INVALID = 1e4;
const TAPS = 24;

/** The motion blur of one frame: tile maximum, neighbour maximum, then the gather. */
export function motionBlurImage(frame: MotionFrame, settings: MotionSettings): Image {
  const { color, velocity, depth } = frame, { width, height } = color, { tile, shutter, radius, depthRange } = settings;
  const motion = (x: number, y: number): [number, number] => {
    const o = (y * width + x) * 2;
    return velocity[o] >= INVALID ? [0, 0] : [velocity[o], velocity[o + 1]];
  };
  const longer = (a: [number, number], b: [number, number]): [number, number] => (b[0] * b[0] + b[1] * b[1] > a[0] * a[0] + a[1] * a[1] ? b : a);
  const tw = Math.ceil(width / tile), th = Math.ceil(height / tile);
  const tiles: [number, number][] = [];
  for (let ty = 0; ty < th; ty++) for (let tx = 0; tx < tw; tx++) {
    let longest: [number, number] = [0, 0];
    for (let y = ty * tile; y < Math.min((ty + 1) * tile, height); y++) for (let x = tx * tile; x < Math.min((tx + 1) * tile, width); x++) longest = longer(longest, motion(x, y));
    tiles.push(longest);
  }
  const spread = ([x, y]: [number, number]): [number, number] => {
    const vx = x * 0.5 * shutter, vy = y * 0.5 * shutter, len = Math.hypot(vx, vy);
    return len <= radius ? [vx, vy] : [vx * radius / len, vy * radius / len];
  };
  const inFront = (a: number, b: number): number => clamp(1 - (b - a) / depthRange, 0, 1);
  const cone = (d: number, v: number): number => clamp(1 - d / v, 0, 1);
  const cylinder = (d: number, v: number): number => 1 - smoothstep(0.95 * v, 1.05 * v, d);
  const fract = (v: number): number => v - Math.floor(v);
  // WGSL's round: ties to even.
  const round = (v: number): number => { const f = Math.floor(v), r = v - f; return r > 0.5 || (r === 0.5 && f % 2 !== 0) ? f + 1 : f; };
  const out = image(width, height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const o = (y * width + x) * 4;
    out.data.set(color.data.subarray(o, o + 4), o);
    let longest: [number, number] = [0, 0];
    for (let ny = -1; ny <= 1; ny++) for (let nx = -1; nx <= 1; nx++) {
      longest = longer(longest, tiles[clamp(Math.floor(y / tile) + ny, 0, th - 1) * tw + clamp(Math.floor(x / tile) + nx, 0, tw - 1)]);
    }
    const [lx, ly] = spread(longest);
    if (Math.hypot(lx, ly) <= 0.5) continue;
    const here = Math.max(Math.hypot(...spread(motion(x, y))), 0.5), z = depth[y * width + x];
    const jitter = fract(52.9829189 * fract(x * 0.06711056 + y * 0.00583715)) - 0.5;
    let total = 1 / here;
    const sum = [0, 0, 0, 0]; // of the taps' differences from this pixel, as in the shaders
    for (let i = 0; i < TAPS; i++) {
      const t = (i + 0.5 + jitter) / TAPS * 2 - 1;
      const qx = clamp(x + round(lx * t), 0, width - 1), qy = clamp(y + round(ly * t), 0, height - 1);
      const d = Math.hypot(qx - x, qy - y), there = Math.max(Math.hypot(...spread(motion(qx, qy))), 0.5), other = depth[qy * width + qx];
      const w = inFront(z, other) * cone(d, there) + inFront(other, z) * cone(d, here) + 2 * cylinder(d, there) * cylinder(d, here);
      total += w;
      for (let c = 0; c < 4; c++) sum[c] += (color.data[(qy * width + qx) * 4 + c] - color.data[o + c]) * w;
    }
    for (let c = 0; c < 4; c++) out.data[o + c] = color.data[o + c] + sum[c] / total;
  }
  return out;
}
