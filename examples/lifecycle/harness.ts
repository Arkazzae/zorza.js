// What every lifecycle page mode shares: the __zorza harness record, checks
// (a failed check sets __zorza.error, so tools/shot.ts exits non-zero), and
// reading back what the canvas shows.

export interface Check {
  name: string;
  pass: boolean;
  measured: Record<string, number | string | boolean>;
}

export interface Harness {
  ready: boolean;
  error: string | null;
  frame: number;
  stats: Record<string, unknown>;
}

export const harness: Harness = { ready: false, error: null, frame: 0, stats: { checksDone: false } };
(globalThis as unknown as { __zorza: Harness }).__zorza = harness;
export const checks: Check[] = [];

export function fail(message: string): void {
  harness.error = message;
  const el = document.getElementById('error');
  if (el) { el.textContent = message; el.style.display = 'block'; }
  console.error(message);
}

/** Records a check; failures are reported together by finishChecks (so every result is collected first). */
export function check(name: string, pass: boolean, measured: Check['measured']): void {
  checks.push({ name, pass, measured });
  if (!pass) console.warn(`check failed: ${name} ${JSON.stringify(measured)}`);
}

/**
 * Reports the checks: __zorza.error when any failed (tools/shot.ts then exits non-zero), and only
 * now __zorza.ready, so a runner waits for the checks instead of finishing before them.
 */
export function finishChecks(): void {
  const failed = checks.filter((c) => !c.pass);
  harness.stats.checksDone = true;
  harness.ready = true;
  harness.stats.passed = checks.length - failed.length;
  harness.stats.failed = failed.length;
  if (failed.length > 0) fail(failed.map((c) => `check failed: ${c.name} ${JSON.stringify(c.measured)}`).join('\n'));
}

/**
 * A 2D context that draws on the CPU, for a picture that is handed on or read back. Under the Vulkan flags of Chrome an
 * accelerated canvas reads as zeros, so the texture or the bytes made from it would be black (docs/development/gpu-testing.md).
 */
export function cpuContext(canvas: HTMLCanvasElement, settings?: CanvasRenderingContext2DSettings): CanvasRenderingContext2D;
export function cpuContext(canvas: OffscreenCanvas, settings?: CanvasRenderingContext2DSettings): OffscreenCanvasRenderingContext2D;
export function cpuContext(canvas: HTMLCanvasElement | OffscreenCanvas, settings?: CanvasRenderingContext2DSettings) {
  return canvas.getContext('2d', { ...settings, willReadFrequently: true })!;
}

/** RGBA bytes of what the WebGPU canvas holds now (call right after the frame was submitted, in the same task). */
export function readCanvas(canvas: HTMLCanvasElement): Uint8ClampedArray {
  const copy = new OffscreenCanvas(canvas.width, canvas.height);
  const ctx = cpuContext(copy);
  ctx.drawImage(canvas, 0, 0);
  return ctx.getImageData(0, 0, canvas.width, canvas.height).data;
}

/** Pixels whose channels differ by more than `tolerance`, and the largest channel difference. */
export function diffImages(a: Uint8ClampedArray, b: Uint8ClampedArray, width: number, tolerance = 0): { pixels: number; maxDiff: number; at: string } {
  let pixels = 0, maxDiff = 0, at = '';
  for (let i = 0; i < a.length; i += 4) {
    const d = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]));
    if (d > maxDiff) maxDiff = d;
    if (d > tolerance) {
      pixels++;
      if (at.length < 200) at += `${(i / 4) % width},${Math.floor(i / 4 / width)}:${a[i]},${a[i + 1]},${a[i + 2]}/${b[i]},${b[i + 1]},${b[i + 2]} `;
    }
  }
  return { pixels, maxDiff, at };
}

/** Mean luminance (0–255) of the pixels inside a rectangle of a readback. */
export function meanLuma(px: Uint8ClampedArray, width: number, x0: number, y0: number, x1: number, y1: number): number {
  let sum = 0, n = 0;
  for (let y = Math.max(0, y0 | 0); y < y1; y++) for (let x = Math.max(0, x0 | 0); x < x1; x++) {
    const i = (y * width + x) * 4;
    sum += 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2];
    n++;
  }
  return n > 0 ? sum / n : 0;
}

/** Calls `step` once per animation frame until it returns false; resolves then. */
export function frames(step: (now: number) => boolean): Promise<void> {
  return new Promise((resolve) => {
    const tick = (now: number): void => {
      if (step(now)) requestAnimationFrame(tick); else resolve();
    };
    requestAnimationFrame(tick);
  });
}

/** Deterministic xorshift32 random numbers in [0, 1). */
export function rng(seed: number): () => number {
  let x = seed | 0 || 1;
  return () => {
    x ^= x << 13; x ^= x >>> 17; x ^= x << 5;
    return (x >>> 0) / 4294967296;
  };
}
