// Page case (move to examples/<page>/ unchanged; run with node tools/build.ts && node tools/shot.ts --page
// examples/<page>/index.html --url-params "backend=webgl2"). Fully rough glass reads the deepest levels of the opaque
// capture's mip chain. At a render scale below the targets' allocation those levels also average the texels outside
// the rendered rectangle, which the chain fills by extending the last rendered row and column: the image's bottom
// row on WebGPU and its top row on WebGL 2. The pane's colour then moves with the render scale, in opposite
// directions on the two backends. Measured on 8a092763: WebGPU 125,137,131 -> 133,139,135; WebGL 2 127,140,135 ->
// 104,121,113. Smooth glass in the same place holds its colour.
import { createEngine, lookAt } from '../../src/index.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { check, checks, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const W = 321, H = 181;
const panel = (name: string, x: number, y: number, material: number) => buildMesh({ name, material,
  positions: [-x, -y, 0, x, -y, 0, x, y, 0, -x, y, 0], uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3] });
const bed = buildMesh({ name: 'slope', material: 1, positions: [-4, 0.06, -1, 4, -1.14, -1, 4, -1.14, 8, -4, 0.06, 8],
  uvs: [0, 0, 1, 0, 1, 1, 0, 1], indices: [0, 2, 1, 0, 3, 2] });

async function pane(roughnessFactor: number, renderScale: number): Promise<number[]> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H; document.body.append(canvas);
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
    let time = 0, errors = 0;
    const draw = () => { engine.frame(scene, camera, time += 17); errors += engine.stats.gpuErrors + engine.stats.lateCompiles; return readCanvas(canvas); };
    draw(); draw();
    const image = draw();
    for (let i = 0; i < 2; i++) { await new Promise(r => setTimeout(r, 100)); draw(); }
    check(`glass ${roughnessFactor} at ${renderScale}: split, no errors`, engine.stats.opaqueColor === 1 && errors === 0, { errors });
    const mean = [0, 0, 0];
    let n = 0;
    for (let y = 84; y < 97; y++) for (let x = 66; x < 83; x++, n++) for (let c = 0; c < 3; c++) mean[c] += image[(y * W + x) * 4 + c];
    return mean.map(v => Math.round(v / n));
  } finally { engine.destroy(); canvas.remove(); }
}

async function main(): Promise<void> {
  harness.stats.backend = backend;
  harness.stats.checks = checks;
  const step = (a: number[], b: number[]) => Math.max(...a.map((v, i) => Math.abs(v - b[i])));
  for (const roughness of [0, 0.5, 1]) {
    const full = await pane(roughness, 1);
    for (const scale of [0.85, 0.75, 0.5]) {
      const scaled = await pane(roughness, scale);
      check(`glass of roughness ${roughness} keeps its colour from render scale 1 to ${scale}`, step(full, scaled) <= 3,
        { full: full.join(','), scaled: scaled.join(',') });
    }
  }
  finishChecks();
  const tick = () => { harness.frame++; requestAnimationFrame(tick); };
  tick();
}
main().catch(e => fail(String((e as Error)?.stack ?? e)));
