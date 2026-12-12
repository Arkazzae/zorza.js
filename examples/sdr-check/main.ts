// GPU check of WebGL 2's capability-limited SDR path (plan-0.6.0 "HDR and bloom"): without EXT_color_buffer_float the
// scene target is 8-bit sRGB and holds c / (1 + max(c)), which the output pass expands again (forward.glsl.ts and
// output.glsl.ts RANGE_COMPRESSED). One scene, an emissive ramp from 0.05 to 16 times its colour with a blended veil
// over its lower band and an additive layer over its upper band (unlit, so each tile is exactly its colour), is drawn
// on forced WebGL 2 with float colour targets
// and without them, and each sample is held to its CPU twin below: the same light through each path's storage (half
// floats, or the range compression in 8-bit sRGB, blended and added in that range as the GPU does), exposure, the
// neutral tone mapper and sRGB encoding. The float path must land within one 8-bit step of its twin. The SDR path's
// bound is derived per sample: the display change when its stored 8-bit values are one step off, plus one step for the
// output's rounding. Exact checks: the reported colour format of each path, and that bloom and auto exposure on the
// SDR path are reported once through onError and draw nothing (the frame is the one without them), while the float
// path draws them. Run with
//   node tools/build.ts && node tools/shot.ts --page examples/sdr-check/index.html --frames 3

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Engine, type SceneContent } from '../../src/engine.ts';
import { toneMapperId } from '../../src/render/post-settings.ts';
import { sceneToDisplay } from '../../src/render/post-tonemap.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { check, diffImages, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const W = 320, H = 240, FRAMES = 3;
const RAMP = [0.05, 0.2, 0.5, 1, 2, 4, 8, 16];
const TINT = [1, 0.7, 0.45];
const VEIL = { rgb: [0.3, 0.6, 0.9], a: 0.5 }, ADD = { rgb: [0.9, 0.5, 0.2], a: 0.6 };
const NEUTRAL = toneMapperId('neutral');

const quad = buildMesh({ name: 'quad', positions: [-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0], indices: [0, 1, 2, 0, 2, 3] });
const STEP = 0.55, X0 = -STEP * (RAMP.length - 1) / 2;

/**
 * The ramp's tiles (unlit, their base colour factor above 1 where the ramp is: an unlit surface draws exactly its base
 * colour, so the scene holds the twin's values), the veil over their lower band and the additive layer over their upper band.
 */
function content(): SceneContent {
  const materials: Record<string, unknown>[] = RAMP.map((e, i) => ({ name: `ramp${i}`, unlit: true, baseColorFactor: [...TINT.map((t) => t * e), 1] }));
  materials.push({ name: 'veil', unlit: true, alphaMode: 'blend', baseColorFactor: [...VEIL.rgb, VEIL.a] });
  materials.push({ name: 'add', unlit: true, alphaMode: 'additive', baseColorFactor: [...ADD.rgb, ADD.a] });
  const statics: Record<string, unknown>[] = RAMP.map((_, i) => ({ mesh: 0, position: [X0 + i * STEP, 0, 0], scale: [0.5, 1.2, 1], materials: [i] }));
  const band = (y: number, m: number) => ({ mesh: 0, position: [0, y, 0.05], scale: [STEP * RAMP.length, 0.3, 1], materials: [m] });
  statics.push(band(-0.4, RAMP.length), band(0.4, RAMP.length + 1));
  return { meshes: [quad], materials, statics, lights: [] } as unknown as SceneContent;
}

// ---- The CPU twin

const enc = (c: number): number => (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055);
const dec = (s: number): number => (s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4);
/** An 8-bit sRGB store of linear `v` (unorm rounding), `off` steps away, and its linear value as a read decodes it. */
const store8 = (v: number, off = 0): number => dec(Math.min(255, Math.max(0, Math.round(enc(Math.min(1, Math.max(0, v))) * 255) + off)) / 255);
const half = (v: number): number => (Math as unknown as { f16round?: (x: number) => number }).f16round?.(v) ?? Math.fround(v);
const maxOf = (c: readonly number[]): number => Math.max(c[0], c[1], c[2]);
const display = (c: readonly number[]): number[] => {
  const out = sceneToDisplay(new Float64Array(3), NEUTRAL, 1, c[0], c[1], c[2]);
  return [out[0] * 255, out[1] * 255, out[2] * 255];
};

type Layer = 'ramp' | 'veil' | 'add';

/** The float path: each draw stored as half floats, blended in scene-linear colour. */
function floatTwin(e: number, layer: Layer): number[] {
  const ramp = TINT.map((t) => half(t * e));
  if (layer === 'ramp') return display(ramp);
  const over = layer === 'veil' ? VEIL : ADD;
  const src = over.rgb.map((c) => c * over.a);
  return display(ramp.map((d, k) => half(src[k] + (layer === 'veil' ? d * (1 - over.a) : d))));
}

/**
 * The SDR path, with its stored values `off` 8-bit steps away (both stores of a layered sample alike): each draw writes
 * c / (1 + max c) (a blend premultiplied after, an additive layer's alpha applied before), the 8-bit sRGB target stores
 * it, blending decodes it, and the output pass expands v / max(1 − max v, 1/256).
 */
function sdrTwin(e: number, layer: Layer, off = 0): number[] {
  const c = TINT.map((t) => t * e), m = 1 + maxOf(c);
  const ramp = c.map((x) => store8(x / m, off));
  let v = ramp;
  if (layer !== 'ramp') {
    const over = layer === 'veil' ? VEIL : ADD;
    const lit = layer === 'veil' ? over.rgb : over.rgb.map((x) => x * over.a);
    const k = 1 + maxOf(lit);
    const src = layer === 'veil' ? lit.map((x) => (x / k) * over.a) : lit.map((x) => x / k);
    v = ramp.map((d, i) => store8(src[i] + (layer === 'veil' ? d * (1 - over.a) : d), off));
  }
  const s = Math.max(1 - maxOf(v), 1 / 256);
  return display(v.map((x) => x / s));
}

/** The SDR bound of a sample: the most its display moves with its stores one step off, plus one for the output's rounding. */
function sdrBound(e: number, layer: Layer): number {
  const at = sdrTwin(e, layer);
  let worst = 0;
  for (const off of [-1, 1]) {
    const moved = sdrTwin(e, layer, off);
    for (let k = 0; k < 3; k++) worst = Math.max(worst, Math.abs(moved[k] - at[k]));
  }
  return worst + 1;
}

// ---- Rendering

interface Run { pixels: Uint8ClampedArray; colorFormat: string; reports: string[]; samples: { e: number; layer: Layer; x: number; y: number }[] }

/** FRAMES frames of a fresh WebGL 2 engine, with or without float colour targets, `effects` turning bloom and auto exposure on. */
async function render(float: boolean, effects: boolean): Promise<Run> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const reports: string[] = [];
  const engine: Engine = await createEngine(canvas, {
    backend: 'webgl2', tier: 'high', fixedDt: 1 / 60, maxDpr: 1, onError: (m: string) => reports.push(m),
    gpu: { disableFeatures: float ? [] : ['EXT_color_buffer_float'] },
  } as Parameters<typeof createEngine>[1]);
  try {
    Object.assign(engine.post, { dither: 0, grain: 0, vignette: 0, renderScale: 1, toneMapper: 'neutral', bloom: effects ? 0.6 : 0, autoExposure: effects });
    const scene = await engine.createScene(content());
    scene.clearColor.set([0, 0, 0]);
    const camera = engine.createCamera();
    lookAt(camera, 0, 0, 4.2, 0, 0, 0);
    let pixels: Uint8ClampedArray | null = null;
    for (let f = 0; f < FRAMES; f++) {
      engine.frame(scene, camera, f * 16);
      if (f === FRAMES - 1) pixels = readCanvas(canvas);
    }
    // Each tile's three bands, where the frame drew them (the camera's matrices after the frame).
    const vp = camera.viewProj, samples: Run['samples'] = [];
    const at = (x: number, y: number): [number, number] => {
      const cx = vp[0] * x + vp[4] * y + vp[12], cy = vp[1] * x + vp[5] * y + vp[13], cw = vp[3] * x + vp[7] * y + vp[15];
      return [Math.floor((cx / cw * 0.5 + 0.5) * W), Math.floor((0.5 - cy / cw * 0.5) * H)];
    };
    RAMP.forEach((e, i) => {
      for (const [layer, y] of [['add', 0.4], ['ramp', 0], ['veil', -0.4]] as const) {
        const [px, py] = at(X0 + i * STEP, y);
        samples.push({ e, layer, x: px, y: py });
      }
    });
    scene.destroy();
    return { pixels: pixels!, colorFormat: engine.stats.colorFormat, reports, samples };
  } finally {
    engine.destroy();
    canvas.remove();
  }
}

function pixel(run: Run, x: number, y: number): number[] {
  const o = (y * W + x) * 4;
  return [run.pixels[o], run.pixels[o + 1], run.pixels[o + 2]];
}

async function main(): Promise<void> {
  const float = await render(true, false), sdr = await render(false, false);
  check('float path reports rgba16float', float.colorFormat === 'rgba16float', { colorFormat: float.colorFormat });
  check('SDR path reports rgba8unorm-srgb', sdr.colorFormat === 'rgba8unorm-srgb', { colorFormat: sdr.colorFormat });
  // Per layer, published for the record: each path's worst distance from its twin, the widest derived SDR bound and the
  // widest distance between the two paths, in 8-bit display steps.
  const measured: Record<string, Record<string, number>> = {};
  for (const layer of ['ramp', 'veil', 'add'] as const) {
    let floatWorst = 0, sdrWorst = 0, sdrOver = 0, paths = 0, widest = 0;
    const misses: string[] = [];
    for (let i = 0; i < float.samples.length; i++) {
      const s = float.samples[i];
      if (s.layer !== layer) continue;
      const f = pixel(float, s.x, s.y), d = pixel(sdr, s.x, s.y);
      const ft = floatTwin(s.e, layer), st = sdrTwin(s.e, layer), bound = sdrBound(s.e, layer);
      widest = Math.max(widest, bound);
      for (let k = 0; k < 3; k++) {
        floatWorst = Math.max(floatWorst, Math.abs(f[k] - ft[k]));
        const off = Math.abs(d[k] - st[k]);
        sdrWorst = Math.max(sdrWorst, off);
        sdrOver = Math.max(sdrOver, off - bound);
        paths = Math.max(paths, Math.abs(d[k] - f[k]));
      }
      if (Math.max(...[0, 1, 2].map((k) => Math.abs(d[k] - st[k]) - bound)) > 0) misses.push(`${s.e}: ${d.join(',')} vs ${st.map((v) => v.toFixed(1)).join(',')} ±${bound.toFixed(1)}`);
    }
    measured[layer] = { floatWorst: +floatWorst.toFixed(2), sdrWorst: +sdrWorst.toFixed(2), sdrBound: +widest.toFixed(2), paths };
    check(`${layer}: float path within one step of its twin`, floatWorst <= 1, { worst: +floatWorst.toFixed(2) });
    check(`${layer}: SDR path within its derived bound of its twin`, sdrOver <= 0, { worst: +sdrWorst.toFixed(2), over: +sdrOver.toFixed(2), paths, misses: misses.slice(0, 4).join('; ') });
  }
  // Bloom and auto exposure: drawn with float colour; reported once and left out without it.
  const floatFx = await render(true, true), sdrFx = await render(false, true);
  const drawn = diffImages(floatFx.pixels, float.pixels, W, 2);
  check('float path draws bloom and auto exposure', drawn.pixels > 500 && floatFx.reports.length === 0, { pixels: drawn.pixels, reports: floatFx.reports.join(' | ') });
  const left = diffImages(sdrFx.pixels, sdr.pixels, W);
  const want = ['bloom', 'auto exposure'].map((n) => `engine.post: ${n} needs float colour targets (EXT_color_buffer_float), which this WebGL 2 context does not offer; the setting has no effect`);
  check('SDR path draws neither, the frame is the one without them', left.pixels === 0, { ...left });
  check('SDR path reports each once', JSON.stringify(sdrFx.reports) === JSON.stringify(want), { reports: sdrFx.reports.join(' | ') });
  harness.stats.layers = JSON.stringify(measured);
  finishChecks();
  const h = (globalThis as unknown as { __zorza: { frame: number } }).__zorza;
  const tick = (): void => { h.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => { const h = (globalThis as unknown as { __zorza: { error: string | null } }).__zorza; h.error = e instanceof Error ? `${e.message}\n${e.stack}` : String(e); });
