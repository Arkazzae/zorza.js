// Three overlapping blended quads 5, 6 and 7 km from the camera, listed nearest first, must still blend far to near:
// red over green over blue, so the overlap is mostly red. Spawned instances and statics, a perspective and an
// orthographic camera, one view and two canvas views.
import { createEngine, lookAt } from '../../src/index.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { check, checks, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const params = new URLSearchParams(location.search);
const backend = params.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const W = 64, H = 64;
const quad = buildMesh({ name: 'quad', material: 0, positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], uvs: [0, 1, 1, 1, 1, 0, 0, 0],
  indices: [0, 1, 2, 0, 2, 3] });
const DISTANCES = [5000, 6000, 7000];
const panes = [{ x: 0, y: 0, width: W, height: H }, { x: W + 8, y: 0, width: W, height: H }];

type Placement = 'spawned' | 'static';

async function overlap(placement: Placement, ortho: boolean, split: boolean): Promise<number[][]> {
  const canvas = document.createElement('canvas');
  canvas.width = split ? 2 * W + 8 : W;
  canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'medium', backend, fixedDt: 1 / 60 });
  try {
    Object.assign(engine.post, { toneMapper: 'none', directOutput: false, dither: 0, sharpen: 0, renderScale: 1 });
    // A perspective quad covers the same part of the view at each distance; orthographic ones are all one size.
    const scale = (d: number): number => (ortho ? 3 : d * 0.25);
    const statics = placement === 'static'
      ? DISTANCES.map((d, i) => ({ mesh: 0, position: [0, 0, -d] as [number, number, number], scale: scale(d), materials: [i] }))
      : [];
    const scene = await engine.createScene({
      textures: [],
      materials: [[1, 0, 0], [0, 1, 0], [0, 0, 1]].map(([r, g, b]) => ({ unlit: true, alphaMode: 'blend' as const, baseColorFactor: [r, g, b, 0.5] })),
      meshes: [quad],
      statics,
    });
    scene.clearColor.fill(0);
    if (placement === 'spawned') DISTANCES.forEach((d, i) => scene.spawn(0, { position: [0, 0, -d], scale: scale(d), materials: [i] }));
    const camera = engine.createCamera(ortho ? { projection: 'orthographic', height: 10, near: 0.05, far: 10_000 } : { near: 0.05, fovY: Math.PI / 3 });
    lookAt(camera, 0, 0, 0, 0, 0, -1);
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
    let image = draw();
    // GPU errors arrive asynchronously: wait, draw again and count them before judging.
    for (let i = 0; i < 2; i++) { await new Promise(r => setTimeout(r, 100)); image = draw(); }
    const what = `${placement} quads, ${ortho ? 'orthographic' : 'perspective'}, ${split ? 'two canvas views' : 'one view'}`;
    check(`${what}: drawn without GPU errors`, errors === 0, { errors });
    const means = layout.map(rect => {
      const mean = [0, 0, 0];
      let n = 0;
      for (let y = H / 2 - 4; y < H / 2 + 4; y++) for (let x = W / 2 - 4; x < W / 2 + 4; x++, n++) {
        const p = ((y + rect.y) * canvas.width + x + rect.x) * 4;
        for (let c = 0; c < 3; c++) mean[c] += image[p + c];
      }
      return mean.map(v => Math.round(v / n));
    });
    for (const [i, [r, g, b]] of means.entries()) {
      // Far to near the overlap holds 0.5 red, 0.25 green and 0.125 blue in linear terms; near to far the reverse.
      check(`${what}${split ? `, view ${i}` : ''}: the nearest quad's red over green over the farthest quad's blue`,
        r > g && g > b && r - b > 40, { r, g, b });
    }
    views?.release();
    return means;
  } finally { engine.destroy(); canvas.remove(); }
}

async function main(): Promise<void> {
  harness.stats.backend = backend;
  harness.stats.checks = checks;
  const colours: Record<string, number[][]> = {};
  for (const placement of ['spawned', 'static'] as const) {
    for (const ortho of [false, true]) {
      for (const split of [false, true]) colours[`${placement} ${ortho ? 'ortho' : 'persp'} ${split ? 'views' : 'single'}`] = await overlap(placement, ortho, split);
    }
  }
  harness.stats.overlap = colours;
  finishChecks();
  const tick = () => { harness.frame++; requestAnimationFrame(tick); };
  tick();
}
main().catch(e => fail(String((e as Error)?.stack ?? e)));
