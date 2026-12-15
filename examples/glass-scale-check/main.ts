// Rough glass should sample the same picture at every render scale and in offset canvas views.
import { createEngine, lookAt } from '../../src/index.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { check, checks, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const params = new URLSearchParams(location.search);
const backend = params.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const W = 321, H = 181;
const panel = (name: string, x: number, y: number, material: number) => buildMesh({ name, material,
  positions: [-x, -y, 0, x, -y, 0, x, y, 0, -x, y, 0], uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3] });
const bed = buildMesh({ name: 'slope', material: 1, positions: [-4, 0.06, -1, 4, -1.14, -1, 4, -1.14, 8, -4, 0.06, 8],
  uvs: [0, 0, 1, 0, 1, 1, 0, 1], indices: [0, 2, 1, 0, 3, 2] });

const panes = [{ x: 7, y: 3, width: W, height: H }, { x: W + 13, y: 9, width: W, height: H }];

async function pane(roughnessFactor: number, renderScale: number, split = false): Promise<number[][]> {
  const canvas = document.createElement('canvas');
  canvas.width = split ? 2 * W + 19 : W;
  canvas.height = split ? H + 12 : H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'medium', backend, fixedDt: 1 / 60 });
  try {
    Object.assign(engine.post, { toneMapper: 'none', directOutput: false, dither: 0, sharpen: 0, renderScale });
    const scene = await engine.createScene({
      textures: [],
      materials: [{ unlit: true, baseColorFactor: [0.018, 0.202, 0.093, 1] }, { unlit: true, baseColorFactor: [0.45, 0.45, 0.45, 1] },
        { baseColorFactor: [1, 1, 1, 1], roughnessFactor, glass: { transmissionFactor: 1, thicknessFactor: 0.05 } }],
      meshes: [panel('wall', 4, 3, 0), bed, panel('glass', 0.3, 0.3, 2)],
      statics: [{ mesh: 0, position: [0, 0, -1] }, { mesh: 1 }, { mesh: 2, position: [-2.2, 0.5, 1.5] }],
    });
    const camera = engine.createCamera({ near: 0.05, fovY: Math.PI / 3 });
    lookAt(camera, 0, 2.5, 5, 0, 0, 0.5);
    const layout = split ? panes : [{ x: 0, y: 0, width: W, height: H }];
    const views = split ? await engine.prepareViews(scene, layout.map(rect => ({ camera, rect }))) : null;
    let time = 0, errors = 0;
    const draw = () => {
      time += 17;
      if (views) engine.frameViews(scene, views, time);
      else engine.frame(scene, camera, time);
      errors += engine.stats.gpuErrors + engine.stats.lateCompiles;
      return readCanvas(canvas);
    };
    draw(); draw();
    const image = draw();
    for (let i = 0; i < 2; i++) { await new Promise(r => setTimeout(r, 100)); draw(); }
    const mode = split ? 'canvas views' : 'single view';
    const { opaqueColor, renderWidth, renderHeight } = engine.stats;
    check(`glass ${roughnessFactor} at ${renderScale} in ${mode}: opaque capture at requested size`, opaqueColor === 1
      && renderWidth === Math.round(W * renderScale) && renderHeight === Math.round(H * renderScale) && errors === 0,
    { errors, renderWidth, renderHeight });
    const hashes: string[] = [];
    const keepSamples = renderScale === 1 && params.has('raw');
    const samples: string[] = [];
    const means = layout.map(rect => {
      const mean = [0, 0, 0];
      let n = 0, hash = 2166136261, bytes = '';
      for (let y = 84; y < 97; y++) for (let x = 66; x < 83; x++, n++) {
        const p = ((y + rect.y) * canvas.width + x + rect.x) * 4;
        for (let c = 0; c < 3; c++) {
          mean[c] += image[p + c];
          hash = Math.imul(hash ^ image[p + c], 16777619);
          if (keepSamples) bytes += String.fromCharCode(image[p + c]);
        }
      }
      hashes.push((hash >>> 0).toString(16));
      if (keepSamples) samples.push(btoa(bytes));
      return mean.map(v => Math.round(v / n));
    });
    if (renderScale === 1) captures.push({ roughnessFactor, mode, hashes, ...(keepSamples ? { samples } : {}) });
    views?.release();
    return means;
  } finally { engine.destroy(); canvas.remove(); }
}

const captures: { roughnessFactor: number; mode: string; hashes: string[]; samples?: string[] }[] = [];

async function main(): Promise<void> {
  harness.stats.backend = backend;
  harness.stats.checks = checks;
  const step = (a: number[], b: number[]) => Math.max(...a.map((v, i) => Math.abs(v - b[i])));
  // At 321 px and IOR 1.5, 0.0625 yields an LOD between zero and one.
  for (const roughness of [0, 0.0625, 0.5, 1]) {
    const [full] = await pane(roughness, 1);
    const fullViews = await pane(roughness, 1, true);
    check(`glass of roughness ${roughness} agrees in both full-scale canvas views`, fullViews.every(view => step(full, view) <= 3),
      { full: full.join(','), views: fullViews.map(view => view.join(',')).join(' / ') });
    if (params.get('raw') === 'full') continue;
    for (const scale of [0.85, 0.75, 0.5]) {
      const [scaled] = await pane(roughness, scale);
      check(`glass of roughness ${roughness} keeps its colour from render scale 1 to ${scale}`, step(full, scaled) <= 3,
        { full: full.join(','), scaled: scaled.join(',') });
      const scaledViews = await pane(roughness, scale, true);
      check(`glass of roughness ${roughness} keeps its colour at scale ${scale} in both canvas views`,
        scaledViews.every((view, i) => step(fullViews[i], view) <= 3),
        { full: fullViews.map(view => view.join(',')).join(' / '), scaled: scaledViews.map(view => view.join(',')).join(' / ') });
    }
  }
  harness.stats.fullScaleGlass = captures;
  finishChecks();
  const tick = () => { harness.frame++; requestAnimationFrame(tick); };
  tick();
}
main().catch(e => fail(String((e as Error)?.stack ?? e)));
