// Compare the single-scene portal with independent temporal solves through public APIs only. Two
// engines own the two histories. Their full-resolution canvases meet in display space, after output.
import { createEngine, type Engine, type MaterialDesc, type SceneContent } from '../../src/engine.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { check, harness } from '../lifecycle/harness.ts';
import { backend, bytes, destroy, height, plane, progress } from './shared.ts';

type Mode = 'portal' | 'split' | 'temporal';
const frames = 24, cut = 22;
const sky = 1, front = 2;
const colour = (rgb: number[]): MaterialDesc => ({ unlit: true, baseColorFactor: [...rgb, 1] });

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

function content(width: number, part: 'both' | 'source' | 'front'): SceneContent {
  const both = part === 'both', half = 4 * height(width) / width;
  return {
    textures: both ? [{ usage: 'baseColor', target: { width, height: height(width) } }] : [],
    meshes: [plane('background', 5, 2), plane('mover', 0.32, 0.4, 1), rails(width),
      ...(both ? [plane('portal', 4, half, 5)] : [])],
    materials: [colour([0, 0, 0.18]), colour([1, 0, 0]), colour([1, 1, 1]), colour([0, 1, 0]), colour([0, 0, 0.72]),
      ...(both ? [{ unlit: true, baseColorTexture: 0 }] : [])],
    statics: [...(part === 'front' ? [] : [{ mesh: 2, position: [0, 0, 0.1], visibility: sky }]),
      ...(both ? [{ mesh: 3, visibility: front }] : [])],
  };
}

// The engine exposes single-camera WebGPU sample origins. For WebGL 2, request a disjoint timer
// around the draw only when the browser exposes the extension. Never substitute readback time.
function timer(canvas: HTMLCanvasElement, engine: Engine) {
  const gl = backend === 'webgl2' ? canvas.getContext('webgl2') : null;
  const ext = gl?.getExtension('EXT_disjoint_timer_query_webgl2');
  const pending: { query: WebGLQuery; frame: number }[] = [];
  const samples: { frame: number; ms: number }[] = [];
  return {
    result: { enabled: !!ext || engine.stats.timestampQuery, samples },
    begin(frame: number) {
      if (!gl || !ext) return;
      const bad = gl.getParameter(ext.GPU_DISJOINT_EXT);
      while (pending.length && (bad || gl.getQueryParameter(pending[0].query, gl.QUERY_RESULT_AVAILABLE))) {
        const p = pending.shift()!;
        if (!bad) samples.push({ frame: p.frame, ms: gl.getQueryParameter(p.query, gl.QUERY_RESULT) / 1e6 });
        gl.deleteQuery(p.query);
      }
      const query = gl.createQuery()!;
      gl.beginQuery(ext.TIME_ELAPSED_EXT, query);
      pending.push({ query, frame });
    },
    end() {
      if (gl && ext) gl.endQuery(ext.TIME_ELAPSED_EXT);
      const s = engine.stats, origin = s.gpuSampleFrame;
      if (origin && s.gpuMs.total > 0 && origin !== samples.at(-1)?.frame) {
        samples.push({ frame: origin, ms: s.gpuMs.total });
      }
    },
    close() { for (const p of pending) gl?.deleteQuery(p.query); },
  };
}

async function open(width: number, mode: Mode, part: 'both' | 'source' | 'front') {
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
    const scene = await engine.createScene(content(width, part), { mergeStatics: false });
    const back = part !== 'front' ? scene.spawn(0, { visibility: sky }) : null;
    const red = part !== 'front' ? scene.spawn(1, { visibility: sky }) : null;
    const green = part !== 'source' ? scene.spawn(1, { visibility: front, materials: [3] }) : null;
    const views = part === 'both' ? await engine.prepareViews(scene,
      [{ camera: other, mask: sky, destination: 0 }, { camera: main, mask: front }]) : null;
    return {
      canvas, engine, gpu: timer(canvas, engine),
      draw(f: number, x: number, y: number) {
        if (f === 1 || f === cut) {
          if (views) views.cut(0);
          else if (part === 'source') engine.cut();
        }
        if (back !== null) scene.setMaterial(back, f === 0 || f >= cut ? 4 : 0);
        if (red !== null) scene.setPosition(red, x, 0, 0.5);
        if (green !== null) scene.setPosition(green, y, 0, 0.5);
        if (views) engine.frameViews(scene, views, f * 1000 / 60);
        else engine.frame(scene, main, f * 1000 / 60);
      },
    };
  } catch (e) { destroy(engine, canvas); throw e; }
}

const cameraHistory = (e: Engine) => e.stats.taa.historyFrames;

async function compare(width: number, mode: Mode, output: CanvasRenderingContext2D) {
  const both = mode === 'portal', temporal = mode === 'temporal';
  progress(width + ' · ' + mode);
  const layers = [await open(width, mode, both ? 'both' : 'source')];
  try {
    if (!both) layers.push(await open(width, mode, 'front'));
    // Acquire readable depth first on WebGPU. Then both histories start from a real resolve.
    for (const layer of layers) { layer.draw(0, -2.5, 5); layer.engine.cut(); }
    const times = [], h = height(width);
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
        if (s.taa.jitterX || s.taa.jitterY) jitter = true;
        output.drawImage(layer.canvas, 0, 0);
      }
      const line = output.getImageData(0, h / 2, width, 1).data;
      const detail = output.getImageData(0, h / 4, width, 1).data;
      if (f >= 2) times.push(performance.now() - start);
      if (f === 0) fresh = line;
      if (f === cut - 1) before = cameraHistory(layers[0].engine);
      if (f === cut) {
        after = cameraHistory(layers[0].engine);
        if (!both) other = cameraHistory(layers[1].engine);
        for (let i = 0; i < line.length; i++) cutError = Math.max(cutError, Math.abs(line[i] - fresh![i]));
      }
      for (let p = 0; p < width; p++) {
        const pos = (p + 0.5) * 8 / width - 4;
        const i = p * 4;
        // Score every flat pixel outside both bars plus a two-pixel raster boundary.
        if (moving && Math.min(Math.abs(pos - x), Math.abs(pos - y)) > 0.32 + 16 / width) {
          ghost = Math.max(ghost, line[i], line[i + 1]);
        }
        if (moving && line[i] > 170) red++;
        if (moving && line[i + 1] > 170) green++;
        if (f >= 5 && f < 10) { drift += Math.abs(detail[i] - previous![i]); samples++; }
      }
      previous = detail;
    }
    const totals = (select: (engine: Engine) => number) => layers.reduce((sum, layer) => sum + select(layer.engine), 0);
    const targets = totals(e => e.stats.targetBytes), resident = totals(bytes);
    harness.stats[mode] = { width, height: h, targets, resident, wallWithProbesMs: times,
      timestamps: layers.map(l => l.gpu.result) };
    check(mode + ' moving foreground', Math.min(red, green) > width / 2 && ghost === 0, { red, green, ghost, stationaryDelta: drift / samples });
    check(mode + ' destination cut', cutError === 0 && (!temporal || before === cut - 2 && after === 0 && other === cut),
      { cutError, before, after, other, jitter });
    check(mode + ' targets and backend', errors === 0 && late === 0 && jitter === temporal
      && layers.every(l => l.engine.backend === backend && l.engine.stats.renderWidth === width && l.engine.stats.renderHeight === h),
      { errors, late, targets, resident });
  } finally { for (const layer of layers) { layer.gpu.close(); destroy(layer.engine, layer.canvas); } }
}

export async function history(width: number): Promise<void> {
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height(width);
  document.body.append(canvas);
  const output = canvas.getContext('2d', { willReadFrequently: true, alpha: false })!;
  for (const mode of ['portal', 'split', 'temporal'] as const) await compare(width, mode, output);
}
