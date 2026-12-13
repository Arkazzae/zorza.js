// Run node tools/build.ts && node tools/gpu-pass.ts --only water-check --frames 3
import { createEngine, createWaterScreen, lookAt } from '../../src/index.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { check, checks, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';
import { W, H, panel, ppm } from '../weather-check/shared.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const cosine = Math.sqrt(3) / 2;
const bed = buildMesh({ name: 'slope', material: 1,
  positions: [-4, 0.06, -1, 4, -1.14, -1, 4, -1.14, 8, -4, 0.06, 8],
  uvs: [0, 0, 1, 0, 1, 1, 0, 1], indices: [0, 2, 1, 0, 3, 2] });

async function run(tier: 'low' | 'medium'): Promise<void> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H; document.body.append(canvas);
  const engine = await createEngine(canvas, { tier, backend, fixedDt: 1 / 60 });
  harness.stats.backend = engine.backend;
  harness.stats.checks = checks;
  try {
    engine.post.toneMapper = 'none';
    engine.post.directOutput = false;
    engine.post.dither = 0;
    const scene = await engine.createScene({
      textures: [], materials: [
        { unlit: true, baseColorFactor: [0.018, 0.202, 0.093, 1] }, { unlit: true, baseColorFactor: [0.45, 0.45, 0.45, 1] },
        { unlit: true, baseColorFactor: [1, 0, 0, 1] }, { unlit: true, baseColorFactor: [0, 0, 1, 1] },
      ],
      meshes: [panel('wall', 4, 3), bed, panel('red', 0.23, 0.23, 2), panel('blue', 0.32, 0.32, 3)],
      statics: [{ mesh: 0, position: [0, 0, -1] }, { mesh: 1 }, { mesh: 3, position: [0, 0.65, 2.5] }],
    }, await createWaterScreen({ bounds: [-4, -1, 4, 8], slope: 0, refraction: 0, foam: 0, reflectance: 1, reach: 10 }));
    const marker = scene.spawn(2);
    const camera = engine.createCamera({ projection: 'orthographic', height: H / ppm, near: 0.1, far: 20 });
    lookAt(camera, 0, 3 * cosine, 5, 0, 0, 0.5);
    let time = 0, errors = 0, late = 0;
    function frame() {
      engine.frame(scene, camera, time += 17);
      const pixels = readCanvas(canvas);
      errors += engine.stats.gpuErrors; late += engine.stats.lateCompiles;
      return pixels;
    }
    // Orthographic reference from geometry only. The mirror image sits below the bank
    // by the original marker height projected onto the camera's up axis.
    for (const [px, py] of [[-2, 0.72], [1.5, 0.91], [-1, 2.45]]) {
      scene.setPosition(marker, px, py, -0.99);
      const image = frame();
      let count = 0, x = 0, y = 0;
      for (let row = H / 3 + 2; row < H; row++) for (let col = 0; col < W; col++) {
        const i = (row * W + col) * 4;
        if (image[i] > 170 && image[i + 1] < 60) { x += col + 0.5; y += row + 0.5; count++; }
      }
      const dx = count ? x / count - (W / 2 + px * ppm) : 0;
      const dy = count ? y / count - (H / 3 + (py * cosine + 0.005) * ppm) : 0;
      check(tier + ' projected marker ' + px, py > 2 ? count === 0 : count > 110 && Math.hypot(dx, dy) < 2, { count, dx, dy });
      const front = (108 * W + 160) * 4;
      check(tier + ' foreground ' + px, image[front + 2] > 245 && image[front] < 5, { blue: image[front + 2], red: image[front] });
    }
    scene.setScreenParam('waterPlane', 0, 10, 0, 0);
    const bare = frame();
    scene.setScreenParam('extinction', 0.58, 0.16, 0.09, 0.32);
    const foam = frame();
    const red = (image: Uint8ClampedArray, x: number) => image[(140 * W + x) * 4];
    const shallow = red(bare, 35), deep = red(bare, 245), white = red(foam, 35);
    check(tier + ' absorption with path length', shallow > deep + 35, { shallow, deep });
    check(tier + ' contact foam only', white > shallow + 35 && red(foam, 245) === deep, { white, shallow, deep });
    scene.setScreenParam('waterPlane', 0, 10, 0.85, 0.0204);
    scene.setScreenParam('environment', 0.32, 0.51, 0.74, 0.08);
    const bent = frame();
    const front = (108 * W + 160) * 4;
    check(tier + ' refraction and waves', bent[front + 2] > 245 && bent.some((v, i) => Math.abs(v - foam[i]) > 10),
      { blue: bent[front + 2] });
    // Restore the mirror and repeat it in two different output rectangles. This crosses
    // a real resize and allocates two independent sets of depth attachments.
    scene.setPosition(marker, 1.5, 0.91, -0.99);
    scene.setScreenParam('waterPlane', 0, 10, 0, 1);
    scene.setScreenParam('environment', 0.32, 0.51, 0.74, 0);
    scene.setScreenParam('extinction', 0.58, 0.16, 0.09, 0);
    const single = frame();
    engine.resize(W * 2, H, 1);
    const views = await engine.prepareViews(scene, [0, W].map(x => ({
      camera, rect: { x, y: 0, width: W, height: H },
    })));
    engine.frameViews(scene, views, time += 17);
    const pair = readCanvas(canvas);
    errors += engine.stats.gpuErrors; late += engine.stats.lateCompiles;
    let difference = 0;
    for (let i = 0; i < single.length; i++) {
      const offset = i + Math.floor(i / (4 * W)) * (4 * W);
      difference = Math.max(difference, Math.abs(pair[offset] - single[i]), Math.abs(pair[offset + 4 * W] - single[i]));
    }
    check(tier + ' independent canvas depth and resize', difference <= 1, { difference });
    views.release();
    engine.resize(W, H, 1);
    const perspective = engine.createCamera({ near: 0.05, fovY: Math.PI / 3 });
    lookAt(perspective, 0, 2.5, 5, 0, 0, 0.5);
    engine.frame(scene, perspective, time += 17);
    const angled = readCanvas(canvas);
    errors += engine.stats.gpuErrors; late += engine.stats.lateCompiles;
    // Project the mirrored centre independently of the shader and the engine's matrices.
    const distance = Math.hypot(2.5, 4.5);
    const z = (4.5 * 5.99 + 2.5 * 3.41) / distance;
    const pixels = H * Math.sqrt(3) / (2 * z);
    const col = Math.floor(W / 2 + 1.5 * pixels);
    const row = Math.floor(H / 2 + (4.5 * 3.41 - 2.5 * 5.99) / distance * pixels);
    const mirror = (row * W + col) * 4;
    check(tier + ' perspective reflected centre', angled[mirror] > 170 && angled[mirror + 1] < 60,
      { red: angled[mirror], green: angled[mirror + 1], col, row });
    // Present readbacks even after engine.destroy releases the GPU canvas.
    const group = document.createElement('section');
    group.textContent = tier;
    document.body.append(group);
    for (const image of [single, bent, angled]) {
      const result = document.createElement('canvas');
      result.width = W; result.height = H;
      result.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(image), W, H), 0, 0);
      group.append(result);
    }
    check(tier + ' backend and pipelines', engine.backend === backend && errors === 0 && late === 0, { errors, late, backend });
    scene.destroy();
  } finally { engine.destroy(); canvas.remove(); }
}

async function main(): Promise<void> {
  await run('medium');
  await run('low');
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  tick();
}
main().catch(e => fail(String(e?.stack ?? e)));
