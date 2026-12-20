// Measure persistence through one and two portal histories against phase-matched neutral frames. Each sequence draws
// `change` frames of neutral history (64 and more, so the reference has settled), eight frames of stimulus, then eight
// after the change (test/render/flight-trail-compare.ts).
import { createEngine, type LightDesc, type MaterialDesc } from '../../src/engine.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { check, checks, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';
import { plane, backend, destroy, params } from '../flight-check/shared.ts';
import { expectViewFrame } from '../taa-check/view-history.ts';

const width = 320, height = 180, source = 1, front = 2, ppm = 40;
// The first frame after the stimulus: a whole number of jitter cycles from the start.
const change = 72, length = change + 8;
const unlit: MaterialDesc = { unlit: true, color: [1, 1, 1] };
const lamp = (x: number, intensity: number): LightDesc =>
  ({ kind: 'point', position: [x, 0, 1.5], color: [1, 1, 1], intensity, range: 4, castShadows: false });

type Stimulus = 'neutral' | 'shutter' | 'light' | 'delayed' | 'repeat';
const stimuli: readonly Stimulus[] = ['neutral', 'shutter', 'light', 'delayed', 'repeat'];

function wall() {
  // Coplanar bands of fine bright stripes, softer stripes, and flat colour. Quads share edges without overlap.
  const positions: number[] = [], indices: number[] = [], normals: number[] = [], colors: number[] = [];
  for (let band = 0; band < 3; band++) {
    const y = 2.25 - band * 1.5;
    for (let x = -192; x < 192; x += 6) {
      // The bright stripe occupies 1.2 pixels of every six.
      for (const [x0, x1, lit] of [[x, x + 1.2, true], [x + 1.2, x + 6, false]] as const) {
        const value = band === 2 ? 0.35 : band === 1 ? (lit ? 0.5 : 0.3) : (lit ? 0.95 : 0.06);
        const first = positions.length / 3;
        for (const [px, py] of [[x0 + 6, y - 1.5], [x1 + 6, y - 1.5], [x1, y], [x0, y]]) {
          positions.push(px / ppm, py, 0);
          colors.push(value, value, value, 1);
          normals.push(0, 0, 1);
        }
        indices.push(first, first + 1, first + 2, first, first + 2, first + 3);
      }
    }
  }
  return buildMesh({ name: 'wall', material: 0, positions, indices, normals, colors });
}

async function encode(pixels: Uint8ClampedArray<ArrayBuffer>): Promise<string> {
  const stream = new Blob([pixels]).stream().pipeThrough(new CompressionStream('gzip'));
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 65536) binary += String.fromCharCode(...bytes.subarray(i, i + 65536));
  return btoa(binary);
}

function show(pixels: Uint8ClampedArray<ArrayBuffer>): void {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  document.body.append(canvas);
  canvas.getContext('2d')!.putImageData(new ImageData(pixels, width, height), 0, 0);
}

async function sample(dual: boolean) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const engine = await createEngine(canvas, { tier: 'medium', fixedDt: 1 / 60, backend });
  try {
    Object.assign(engine.post, { toneMapper: 'none', directOutput: false, dither: 0, taa: false, autoExposure: false });
    const scene = await engine.createScene({
      textures: [{ usage: 'color', target: { width, height } }],
      meshes: [wall(), plane('shutter', 0.4, 2.4, 1), plane('panel', 4, 2.25, 2, 2 / height)],
      materials: [{ color: [1, 1, 1], roughness: 1 }, unlit, { unlit: true, colorTexture: 0 }],
      statics: [{ mesh: 0, visibility: source, castShadows: false }, { mesh: 2, visibility: front, castShadows: false }],
      lights: [lamp(0, 0)],
    }, { ambient: { intensity: Math.PI * 0.5 }, mergeStatics: false });
    scene.envIntensity = 0;
    const shutter = scene.add(1, { visibility: source });
    const camera = () => engine.createCamera({ projection: 'orthographic', position: [0, 0, 3], target: [0, 0, 0],
      height: 4.5, near: 0.1, far: 20 });
    const views = await engine.prepareViews(scene, [{ camera: camera(), mask: source, destination: 0, temporalScale: 1 },
      { camera: camera(), mask: front, temporalScale: dual ? 1 : undefined }]);
    const samples: Record<string, { history: (number[] | null)[][]; stats: number[][]; frames: string[] }> = {};
    const label = dual ? 'dual' : 'source';
    function draw(name: Stimulus, frame: number) {
      const active = frame >= change - 8 && frame < (name === 'delayed' ? change + 1 : change);
      const x = (Math.min(change - 1, frame) - (change - 4.5)) * 0.25 / ppm;
      shutter.position.set(active && (name === 'shutter' || name === 'delayed') ? x : 10, 0, 0.5);
      const lightOn = active && name === 'light';
      scene.lights[0].set(lamp(lightOn ? x : 0, lightOn ? 6 : 0));
      engine.frameViews(scene, views, (frame + 1) * 1000 / 60);
      return new Uint8ClampedArray(readCanvas(canvas));
    }

    for (const name of stimuli) {
      draw('neutral', -1);
      views.cut(0);
      views.cut(1);
      const reads: Uint8ClampedArray<ArrayBuffer>[] = [], history: (number[] | null)[][] = [], stats: number[][] = [];
      for (let f = 0; f < length; f++) {
        const pixels = draw(name, f);
        expectViewFrame(views, 0, f + 1);
        expectViewFrame(views, 1, f + 1, dual);
        history.push([0, 1].map(i => {
          const t = views.temporal(i);
          return t ? [t.historyFrames, t.jitterX, t.jitterY, t.renderWidth, t.renderHeight] : null;
        }));
        stats.push([engine.stats.gpuErrors, engine.stats.lateCompiles]);
        if (f === change - 9 || f >= change - 1) reads.push(pixels);
      }
      if (dual) show(reads[1]);
      samples[name] = { history, stats, frames: await Promise.all(reads.map(encode)) };
      check(label + ' ' + name + ' error counters', stats.every(row => row[0] === 0 && row[1] === 0), {});
    }
    await new Promise(resolve => setTimeout(resolve, 80));
    draw('neutral', 24);
    check(label + ' backend and late errors', engine.backend === backend && engine.stats.gpuErrors === 0 && engine.stats.lateCompiles === 0,
      { backend: engine.backend, errors: engine.stats.gpuErrors, late: engine.stats.lateCompiles });
    views.release();
    scene.destroy();
    return samples;
  } finally { destroy(engine, canvas); }
}

async function main(): Promise<void> {
  Object.assign(harness.stats, { backend, width, height, checks });
  if (params.has('panel')) await (await import('./panel.ts')).panelCheck(width, height, wall());
  else Object.assign(harness.stats, { frameIds: [change - 9, ...Array.from({ length: 9 }, (_, i) => change - 1 + i)],
    source: await sample(false), dual: await sample(true) });
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  tick();
}
main().catch(error => fail(String(error?.stack ?? error)));
