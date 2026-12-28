// Compare single-scene portals with independent temporal solves through public APIs only.
// The original split control uses two engines. Native modes resolve in scene-linear colour.
import { createEngine, type Engine, type MaterialDesc, type SceneContent } from '../../src/engine.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { timer } from '../lifecycle/gpu-timer.ts';
import { check, harness } from '../lifecycle/harness.ts';
import { backend, bytes, destroy, height, plane, progress } from './shared.ts';

export type Mode = 'portal' | 'split' | 'temporal' | 'native' | 'upscale75' | 'upscale50';
export const rasterScale = (mode: Mode) => mode === 'upscale75' ? 0.75 : mode === 'upscale50' ? 0.5 : mode === 'native' ? 1 : undefined;
const frames = 24, cut = 22;
export const sky = 1;
const front = 2;
const colour = (rgb: number[]): MaterialDesc => ({ unlit: true, color: rgb });

// Thin slanted rails behind the moving foreground give the jitter sequence subpixel detail.
function rails(width: number) {
  const positions: number[] = [], indices: number[] = [];
  for (let x = -width / 2; x < width / 2; x += 6) {
    const n = positions.length / 3;
    for (const [px, py] of [[x, 0.55], [x + 1.2, 0.55], [x + 17.2, 1.2], [x + 16, 1.2]]) {
      positions.push(px * 8 / width, py, 0);
    }
    indices.push(n, n + 1, n + 2, n, n + 2, n + 3);
  }
  return buildMesh({ name: 'rails', positions, indices, material: 2 });
}

function content(width: number, part: 'both' | 'source' | 'front', native: boolean): SceneContent {
  const both = part === 'both', half = 4 * height(width) / width;
  return {
    textures: both ? [{ usage: 'color', target: { width, height: height(width) } }] : [],
    meshes: [plane('background', 5, 2), plane('mover', 0.32, 0.4, 1), rails(width),
      ...(both ? [plane('portal', 4, half, 5, native ? 2 / height(width) : 0)] : [])],
    materials: [colour([0, 0, 0.18]), colour([1, 0, 0]), colour([1, 1, 1]), colour([0, 1, 0]), colour([0, 0, 0.72]),
      ...(both ? [{ unlit: true, colorTexture: 0 }] : [])],
    statics: [...(part === 'front' ? [] : [{ mesh: 2, position: [0, 0, 0.1], visibility: sky }]),
      ...(both ? [{ mesh: 3, visibility: front }] : [])],
  };
}

export async function open(width: number, mode: Mode, part: 'both' | 'source' | 'front') {
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height(width);
  const engine = await createEngine(canvas, { tier: 'medium', fixedDt: 1 / 60, backend, transparent: part === 'front' });
  try {
    engine.post.toneMapper = 'none';
    engine.post.directOutput = false;
    engine.post.dither = 0;
    engine.post.taa = mode === 'temporal';
    const camera = () => engine.createCamera({ projection: 'orthographic', height: 8 * height(width) / width,
      position: [0, 0, 3], target: [0, 0, 0], near: 0.1, far: 20 });
    const main = camera(), other = camera();
    const native = rasterScale(mode) !== undefined;
    const scene = await engine.createScene(content(width, part, native), { mergeStatics: false });
    const back = part !== 'front' ? scene.add(0, { visibility: sky }) : null;
    const red = part !== 'front' ? scene.add(1, { visibility: sky }) : null;
    const green = part !== 'source' ? scene.add(1, { visibility: front, materials: [3] }) : null;
    const views = part === 'both' ? await engine.prepareViews(scene, [
      { camera: other, mask: sky, destination: 0, temporalScale: rasterScale(mode) },
      { camera: main, mask: front, temporalScale: native ? 1 : undefined },
    ]) : null;
    return {
      canvas, engine, views, scene, other, gpu: timer(canvas, engine),
      // One frame without the comparison's cuts and colour switches, the movers parked (motion.ts).
      step(f: number) {
        if (back !== null) back.material = 0;
        if (red !== null) red.position.set(-2.5, 0, 0.5);
        if (green !== null) green.position.set(5, 0, 0.5);
        if (views) engine.frameViews(scene, views, f * 1000 / 60);
        else engine.frame(scene, main, f * 1000 / 60);
      },
      draw(f: number, x: number, y: number) {
        if (native && f === 0) { views!.cut(0); views!.cut(1); }
        if (f === 1 || f === cut) {
          if (views) views.cut(0);
          else if (part === 'source') engine.cut();
        }
        if (back !== null) back.material = f === 0 || f >= cut ? 4 : 0;
        if (red !== null) red.position.set(x, 0, 0.5);
        if (green !== null) green.position.set(y, 0, 0.5);
        if (views) engine.frameViews(scene, views, f * 1000 / 60);
        else engine.frame(scene, main, f * 1000 / 60);
      },
    };
  } catch (e) { destroy(engine, canvas); throw e; }
}

const cameraHistory = (e: Engine) => e.stats.taa.historyFrames;

// The 0.7.2 rail gate (docs/development/temporal-0.7.2.md): per temporal mode, a rail contrast the frames 5–9 average must
// exceed and a variance it must not, so a resolve that sharpens by aliasing fails. The figures are the 0.7.2 line's
// before the clamped Catmull-Rom upsample, the rg11b10ufloat take-back and the unjittered portal lookup (1417913b):
// contrast must rise at every scale, variance must not at 100% and 75% and may by 2 at 50% (each rounded up at the
// fourth decimal, so an unchanged contrast fails and an unchanged variance passes). Apple Metal 3, Chrome 158,
// width 1920: another GPU or browser rasterises the rails otherwise and measures other figures, so the page checks them
// on an Apple adapter only. Elsewhere the figures are compared with 0.7.2's on the same host
// (test/render/flight-rail-compare.ts --hold).
const GATE: Record<'webgpu' | 'webgl2', Partial<Record<Mode, readonly [contrast: number, variance: number]>>> = {
  webgpu: { native: [63.0719, 13.3871], upscale75: [55.8139, 4.5384], upscale50: [36.6652, 13.7614 + 2] },
  webgl2: { native: [64.3769, 8.2254], upscale75: [56.2139, 3.3249], upscale50: [27.9384, 2.0776 + 2] },
};

async function compare(width: number, mode: Mode, output: OffscreenCanvasRenderingContext2D) {
  const native = rasterScale(mode) !== undefined;
  const both = native || mode === 'portal', temporal = native || mode === 'temporal';
  progress(width + ' · ' + mode);
  const layers = [await open(width, mode, both ? 'both' : 'source')];
  try {
    if (!both) layers.push(await open(width, mode, 'front'));
    // Acquire readable depth first on WebGPU. Then both histories start from a real resolve.
    for (const layer of layers) { layer.draw(0, -2.5, 5); layer.engine.cut(); }
    const views = layers[0].views;
    const sourceHistory = () => views?.temporal(0)?.historyFrames ?? cameraHistory(layers[0].engine);
    const times = [], h = height(width);
    const sum = new Float64Array(width), squares = new Float64Array(width);
    let cutAt = 0, ghostAt = 0;
    let ghost = 0, red = 0, green = 0, drift = 0, samples = 0, cutError = 0, errors = 0, late = 0;
    let fresh: Uint8ClampedArray | undefined, previous: Uint8ClampedArray | undefined;
    let before = 0, after = 0, other = 0, jitter = false;
    for (let f = 0; f < frames; f++) {
      await new Promise(requestAnimationFrame);
      const moving = f >= 10 && f < cut;
      const x = moving ? -3 + 0.49 * (f - 10) : -2.5;
      const y = moving ? 2.8 - 0.45 * (f - 10) : 5;
      const start = performance.now();
      for (const layer of layers) {
        layer.gpu.begin(f);
        layer.draw(f, x, y);
        layer.gpu.end();
        const s = layer.engine.stats;
        errors += s.gpuErrors; late += s.lateCompiles;
        if (s.taa.jitterX || s.taa.jitterY || views?.temporal(0)?.jitterY) jitter = true;
        output.drawImage(layer.canvas, 0, 0);
      }
      const line = output.getImageData(0, h / 2, width, 1).data;
      const detail = output.getImageData(0, h / 4, width, 1).data;
      if (f >= 2) times.push(performance.now() - start);
      if (f === 0) fresh = line;
      if (f === cut - 1) before = sourceHistory();
      if (f === cut) {
        after = sourceHistory();
        if (native) other = views!.temporal(1)!.historyFrames;
        if (!both) other = cameraHistory(layers[1].engine);
        for (let i = 0; i < line.length; i++) {
          // A separately jittered foreground samples the portal at a new subpixel offset.
          if (native && Math.abs(Math.abs(((i >> 2) + 0.5) * 8 / width - 1.5) - 0.32) < 40 / width) continue;
          if (Math.abs(line[i] - fresh![i]) > cutError) { cutError = Math.abs(line[i] - fresh![i]); cutAt = i >> 2; }
        }
      }
      for (let p = 0; p < width; p++) {
        const pos = (p + 0.5) * 8 / width - 4;
        const i = p * 4;
        // Thin boundary skipped for raster coverage. Native modes filter two successive
        // histories and the panel, so bound the full footprint by five output pixels.
        if (moving && Math.min(Math.abs(pos - x), Math.abs(pos - y)) > 0.32 + (native ? 40 : 16) / width) {
          if (Math.max(line[i], line[i + 1]) > ghost) { ghost = Math.max(line[i], line[i + 1]); ghostAt = p; }
        }
        if (moving && line[i] > 170) red++;
        if (moving && line[i + 1] > 170) green++;
        if (f >= 5 && f < 10) {
          drift += Math.abs(detail[i] - previous![i]); samples++;
          sum[p] += detail[i]; squares[p] += detail[i] ** 2;
        }
      }
      previous = detail;
    }
    if (native) {
      const source = views!.temporal(0)!, foreground = views!.temporal(1)!;
      const scale = rasterScale(mode)!;
      check(mode + ' raster sizes', source.renderWidth === Math.round(width * scale) && source.renderHeight === Math.round(h * scale)
        && foreground.renderWidth === width && foreground.renderHeight === h, { sourceWidth: source.renderWidth, sourceHeight: source.renderHeight, canvasWidth: foreground.renderWidth, canvasHeight: foreground.renderHeight });
    }
    // Five stationary frames. Report mean per-pixel variance and adjacent contrast
    // of their time average, so jitter alone cannot artificially inflate detail.
    let variance = 0, contrast = 0;
    for (let p = 0; p < width; p++) {
      variance += squares[p] / 5 - (sum[p] / 5) ** 2;
      if (p) contrast += Math.abs(sum[p] - sum[p - 1]) / 5;
    }
    variance /= width; contrast /= width - 1;
    const totals = (select: (engine: Engine) => number) => layers.reduce((sum, layer) => sum + select(layer.engine), 0);
    const targets = totals(e => e.stats.targetBytes), resident = totals(bytes);
    harness.stats[mode] = { width, height: h, targets, resident, wallWithProbesMs: times,
      timestamps: layers.map(l => l.gpu.result) };
    check(mode + ' moving foreground', Math.min(red, green) > width / 2 && ghost === 0, { red, green, ghost, ghostAt, variance, contrast, stationaryDelta: drift / samples });
    const recorded = layers.every(l => /apple/i.test(l.engine.caps.vendor + ' ' + l.engine.caps.architecture));
    const gate = width === 1920 && recorded ? GATE[backend][mode] : undefined;
    if (gate !== undefined) {
      check(mode + ' rail gate', contrast > gate[0] && variance <= gate[1], { contrast, variance, contrastFloor: gate[0], varianceCeiling: gate[1] });
    }
    // A native portal has two successive half-float histories. Allow one 8-bit display step
    // on flat areas after the foreground's second resolve. Keep the split baseline byte-exact.
    check(mode + ' destination cut', cutError <= (native ? 1 : 0) && (!temporal || before === cut - 2 && after === 0 && other === cut),
      { cutError, cutAt, before, after, other, jitter });
    check(mode + ' targets and backend', errors === 0 && late === 0 && jitter === temporal
      && layers.every(l => l.engine.backend === backend && l.engine.stats.renderWidth === width && l.engine.stats.renderHeight === h),
      { errors, late, targets, resident });
  } finally { for (const layer of layers) { layer.gpu.close(); destroy(layer.engine, layer.canvas); } }
}

export async function history(width: number, native = false): Promise<void> {
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height(width);
  document.body.append(canvas);
  // The layers are put together and read off the page: Chrome on Linux with Vulkan draws a WebGPU canvas into a 2D canvas
  // of the page black, and into an OffscreenCanvas as it is. The page's canvas shows a copy.
  const output = new OffscreenCanvas(canvas.width, canvas.height).getContext('2d', { willReadFrequently: true, alpha: false })!;
  const shown = canvas.getContext('2d', { alpha: false })!;
  if (native && new URLSearchParams(location.search).has('motion')) {
    // ?motion=1 runs the three scales, ?motion=upscale50 one of them (a slow host runs them as separate pages).
    const only = new URLSearchParams(location.search).get('motion');
    for (const mode of ['native', 'upscale75', 'upscale50'] as const) {
      if (only === '1' || only === mode) await (await import('./motion.ts')).motion(width, mode, output, open, sky);
    }
    return;
  }
  if (native) {
    await (await import('./isolation.ts')).isolation();
    await (await import('./horizon.ts')).horizon();
    await (await import('./ringing.ts')).ringing();
    await (await import('./unjitter.ts')).unjitter();
  }
  const modes: Mode[] = native ? ['portal', 'native', 'upscale75', 'upscale50'] : ['portal', 'split', 'temporal'];
  for (const mode of modes) {
    await compare(width, mode, output);
    shown.drawImage(output.canvas, 0, 0);
  }
}
