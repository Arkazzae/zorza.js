// A bright edge through a temporal view at 50%: the view's resolve upsamples its current frame with Catmull-Rom, whose
// negative lobes overshoot beside an edge 80 times brighter than its surroundings. Kept to the range of the four texels
// around each point, the grey beside the edge stays grey; without that clamp the undershoot went below zero and the
// grey beside the edge turned black. The target is shown 1:1 through an unjittered camera, so the canvas holds the
// resolved texels. Over the last frames the rows across the horizontal edge must also hold still.
import { createEngine, type MaterialDesc, type SceneContent } from '../../src/engine.ts';
import { check } from '../lifecycle/harness.ts';
import { backend, destroy, plane } from './shared.ts';

const width = 256, height = 128, frames = 16;
// Scene units across the view (an orthographic height of 2 at aspect 2) and the edge's x: a third of a raster pixel
// past a raster pixel boundary at 50% (32 raster pixels per unit), so the upsample reads the edge between texels. A
// second bright quad in the right half ends at a horizontal edge below the middle (y = level), so the rows the upsample
// reads are tested too: its profile does not depend on which way up a backend counts its rows or MSAA samples.
const units = 4, edge = 0.3 / 32, level = -0.25 - 0.3 / 32;
const unlit = (v: number): MaterialDesc => ({ unlit: true, baseColorFactor: [v, v, v, 1] });

function content(): SceneContent {
  return {
    textures: [{ usage: 'baseColor', target: { width, height } }],
    meshes: [plane('ground', 2, 1, 0), plane('bright', 1.5, 2, 1), plane('portal', 2, 1, 2), plane('floor', 0.625, 1, 1)],
    materials: [unlit(0.2), unlit(16), { unlit: true, baseColorTexture: 0 }],
    statics: [{ mesh: 0, visibility: 1 }, { mesh: 1, position: [edge - 1.5, 0, 0.1], visibility: 1 }, { mesh: 2, visibility: 2 },
      { mesh: 3, position: [1.125, level - 1, 0.1], visibility: 1 }],
  };
}

export async function ringing(): Promise<void> {
  const canvas = document.createElement('canvas'), probe = document.createElement('canvas');
  canvas.width = probe.width = width; canvas.height = probe.height = height;
  const read = probe.getContext('2d', { willReadFrequently: true, alpha: false })!;
  const engine = await createEngine(canvas, { tier: 'medium', fixedDt: 1 / 60, backend });
  try {
    engine.post.toneMapper = 'none';
    engine.post.dither = 0;
    engine.post.directOutput = false;
    const scene = await engine.createScene(content(), { mergeStatics: false });
    const camera = engine.createCamera({ projection: 'orthographic', height: 2, position: [0, 0, 3], target: [0, 0, 0], near: 0.1, far: 20 });
    const views = await engine.prepareViews(scene, [
      { camera, mask: 1, destination: 0, temporalScale: 0.5 },
      { camera, mask: 2 },
    ]);
    // The edge's output pixel and the row through the middle; the grey side starts two output pixels past the edge.
    const at = Math.floor((edge + units / 2) * width / units), row = height >> 1;
    // The horizontal edge's output row (64 output pixels per unit, y down) and a column through the floor's middle.
    const below = Math.floor((1 - level) * height / 2), column = Math.round((1.125 + units / 2) * width / units);
    let grey = 0, darkest = 255, darkestAt = -1, bright = 255, above = 255, aboveAt = -1;
    let profile: number[] = [];
    const low = new Array<number>(8).fill(255), high = new Array<number>(8).fill(0);
    for (let f = 0; f < frames; f++) {
      await new Promise(requestAnimationFrame);
      engine.frameViews(scene, views, f * 1000 / 60);
      if (f < frames - 4) continue;
      read.drawImage(canvas, 0, 0);
      const line = read.getImageData(0, row, width, 1).data;
      grey = line[(width - 8) * 4];
      for (let x = at + 2; x < width - 8; x++) {
        if (line[x * 4] < darkest) { darkest = line[x * 4]; darkestAt = x; }
      }
      for (let x = 8; x < at - 1; x++) bright = Math.min(bright, line[x * 4]);
      const col = read.getImageData(column, 0, 1, height).data;
      for (let y = 8; y < below - 2; y++) {
        if (col[y * 4] < above) { above = col[y * 4]; aboveAt = y; }
      }
      for (let y = below + 1; y < height - 8; y++) bright = Math.min(bright, col[y * 4]);
      profile = Array.from({ length: 8 }, (_, k) => col[(below - 5 + k) * 4]);
      profile.forEach((v, k) => { low[k] = Math.min(low[k], v); high[k] = Math.max(high[k], v); });
    }
    const history = views.temporal(0)?.historyFrames ?? -1;
    for (let f = frames; f < frames + 2; f++) {
      await new Promise((r) => setTimeout(r, 100));
      engine.frameViews(scene, views, f * 1000 / 60);
    }
    const errors = engine.stats.gpuErrors, late = engine.stats.lateCompiles;
    const flicker = Math.max(...high.map((v, k) => v - low[k]));
    check('upsampled bright edge keeps its range', history > 0 && grey > 100 && Math.min(darkest, above) >= grey - 1 && bright === 255 && errors === 0 && late === 0,
      { grey, darkest, darkestAt, edgeAt: at, above, aboveAt, edgeRow: below, profile: profile.join(' '), bright, history, errors, late });
    // Still, the edge's rows keep their history: in rg11b10ufloat (WebGPU) the clip once cut it away at the edge on the
    // frames whose neighbourhood held exact greys, and the edge row swung by 115 levels between frames.
    check('upsampled still edge holds still', history > 0 && flicker <= 16, { flicker, low: low.join(' '), high: high.join(' ') });
    views.release();
  } finally { destroy(engine, canvas); }
}
