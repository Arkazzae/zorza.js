// A curtain wider than a single joint palette, with its own moving shadow. The checks read the finished frame.
import { createEngine } from '../../src/index.ts';
import { buildMesh } from '../../src/asset/geometry.ts';
import { clothGridPatches, createClothWorld, fabrics } from '../../src/cloth/index.ts';
import { check, checks, diffImages, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const width = 640, height = 512;
const canvas = document.createElement('canvas');
canvas.width = width;
canvas.height = height;
document.body.append(canvas);

async function main(): Promise<void> {
  const shape = { columns: 25, rows: 33, width: 2.4, height: 2.56 };
  const patches = clothGridPatches(shape, { name: 'curtain', subdivide: 2, material: 1 });
  const engine = await createEngine(canvas, { tier: 'high', backend, fixedDt: 1 / 60, onError: fail });
  if (engine.backend !== backend) throw new Error(`asked for ${backend}, got ${engine.backend}`);
  Object.assign(engine.post, { autoExposure: false, dither: 0, grain: 0, vignette: 0, bloom: 0, sharpen: 0, taa: false, toneMapper: 'none' });
  const floor = buildMesh({ name: 'floor', positions: [-12, 0, -12, -12, 0, 12, 12, 0, 12, 12, 0, -12], indices: [0, 1, 2, 0, 2, 3] });
  const scene = await engine.createScene({
    meshes: [floor, ...patches.map(p => buildMesh(p.mesh))],
    materials: [
      { name: 'slate', color: [0.22, 0.41, 0.45] },
      { name: 'voile', color: [0.9, 0.31, 0.07], emissive: [0.58, 0.13, 0.035], doubleSided: true, alphaMode: 'blend', alpha: 0.8, hook: 'voile' },
    ],
    lights: [{ kind: 'directional', direction: [0, -1, 1], intensity: 3, castShadows: true, shadow: { cascades: 1, distance: 18 } }],
    statics: [{ mesh: 0 }],
  }, {
    ambient: { intensity: 0.04 },
    hooks: [{ name: 'voile', wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { return s; }', shadowOpacity: 0.5 }],
  });
  scene.envIntensity = 0;
  const camera = engine.createCamera({ projection: 'orthographic', height: 5.12, near: 0.1, far: 30, position: [0, 7.4, 9.3], target: [0, 1.4, 1.3] });
  const world = createClothWorld();
  const cloth = world.add({ ...shape, fabric: fabrics.voile, position: [0, 2.85, 0] });
  const objects = cloth.draw(scene, patches);
  let frame = 0;
  const read = () => {
    world.write();
    for (let i = 0; i < 3; i++) engine.frame(scene, camera, ++frame * 1000 / 60);
    return readCanvas(canvas);
  };
  // The orthographic view gives 100 pixels per metre horizontally. Each metre of floor depth adds 60 rows.
  const row = (z: number) => Math.round(height / 2 + 34 + z * 60);
  const green = (picture: Uint8ClampedArray, x: number, z: number) => picture[(row(z) * width + x) * 4 + 1];
  const rest = read(), open = green(rest, 120, 1), shade = green(rest, 320, 1);
  let gaps = 0;
  for (let x = 206; x < 434; x++) if (Math.abs(green(rest, x, 1) - shade) > 3) gaps++;
  check('four patches shade one continuous strip of floor', objects.length === 4 && gaps === 0 && open - shade > 15, { patches: objects.length, gaps, open, shade });
  cloth.wind.set([0, 0, 3]);
  cloth.gust = 0;
  for (let i = 0; i < 31; i++) world.step(1 / 60);
  const blown = read(), changed = diffImages(blown, rest, width, 3).pixels;
  let lit = 0;
  for (let x = 206; x < 434; x++) if (Math.abs(green(blown, x, 1) - open) <= 3) lit++;
  check('the wind lifts the hem and uncovers the old shadow on every patch', lit === 228 && changed > 5000, { lit, changed });
  cloth.setDetail('coarse');
  world.step(1 / 60);
  const switchDown = diffImages(blown, read(), width, 1);
  check('changing to the coarse net preserves the picture', cloth.detail === 'coarse' && switchDown.pixels === 0, switchDown);
  for (let i = 0; i < 35; i++) world.step(1 / 60);
  const coarse = read();
  const relaxed = diffImages(blown, coarse, width, 3).pixels;
  check('the coarse net keeps moving the curtain', relaxed > 5000, { relaxed });
  cloth.setDetail('fine');
  world.step(1 / 60);
  const switchUp = diffImages(coarse, read(), width, 1);
  check('returning to the fine net preserves the picture', cloth.detail === 'fine' && switchUp.pixels === 0, switchUp);
  cloth.remove();
  const empty = read();
  let leftover = 0;
  for (let y = row(0.5); y < row(3.4); y++) for (let x = 206; x < 434; x++) if (Math.abs(empty[(y * width + x) * 4 + 1] - open) > 4) leftover++;
  check('removing the curtain clears its shadow and all its objects', leftover === 0 && objects.every(o => !o.alive), { leftover });
  const moving = world.add({ ...shape, fabric: fabrics.voile, position: [0, 2.85, 0] });
  moving.draw(scene, patches);
  const restored = diffImages(rest, read(), width, 1);
  check('a new curtain can use the scene again', restored.pixels === 0, restored);
  const { gpuErrors, lateCompiles } = engine.stats;
  check('no GPU errors or late compiles', gpuErrors === 0 && lateCompiles === 0, { gpuErrors, lateCompiles });
  harness.stats.checks = checks;
  harness.stats.backend = backend;
  finishChecks();
  let t = 0;
  engine.start(scene, camera, dt => {
    t += dt;
    moving.wind[0] = 0.8 * Math.cos(t);
    moving.wind[2] = 1.4 * Math.sin(t * 1.5);
    world.step(dt);
    world.write();
    harness.frame++;
  });
}

main().catch(e => fail(e instanceof Error ? e.stack ?? e.message : String(e)));
