// Run node tools/build.ts && node tools/gpu-pass.ts --only water-check --frames 3
import { createEngine, lookAt } from '../../src/index.ts';
import { createWaters } from '../../src/water/index.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { check, checks, cpuContext, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';
import { timer } from '../lifecycle/gpu-timer.ts';
import { march } from './march.ts';
import { W, H, panel, ppm } from '../weather-check/shared.ts';
import { refraction, waves } from './optics.ts';
import { waterTaa } from './taa.ts';
import { pools } from './pools.ts';
import { surfaces } from './surfaces.ts';
import { bench } from './bench.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const cosine = Math.sqrt(3) / 2;
const bed = buildMesh({ name: 'slope', material: 1,
  positions: [-4, 0.06, -1, 4, -1.14, -1, 4, -1.14, 8, -4, 0.06, 8],
  uvs: [0, 0, 1, 0, 1, 1, 0, 1], indices: [0, 2, 1, 0, 3, 2] });

// A red square 1 cm above the bed (y = -0.54 - 0.15x), centred at (1.5, -0.755, 1.3).
const tile = buildMesh({ name: 'tile', material: 2,
  positions: [1, -0.68, 0.8, 2, -0.83, 0.8, 2, -0.83, 1.8, 1, -0.68, 1.8],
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
    const pool = { bounds: [-4, -1, 4, 8] as const, waves: 0, refraction: 0, foam: 0, reflectance: 1, reach: 10 };
    const scene = await engine.createScene({
      textures: [], materials: [
        { unlit: true, color: [0.018, 0.202, 0.093] }, { unlit: true, color: [0.45, 0.45, 0.45] },
        { unlit: true, color: [1, 0, 0] }, { unlit: true, color: [0, 0, 1] },
      ],
      meshes: [panel('wall', 4, 3), bed, panel('red', 0.23, 0.23, 2), panel('blue', 0.32, 0.32, 3), tile],
      statics: [{ mesh: 0, position: [0, 0, -1] }, { mesh: 1 }, { mesh: 3, position: [0, 0.65, 2.5] }],
    });
    const water = (await createWaters(scene, [pool])).list[0];
    const marker = scene.add(2);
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
      marker.position.set(px, py, -0.99);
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
    water.refraction = 0; water.reflectance = 0;
    const bare = frame();
    water.absorption = [0.58, 0.16, 0.09]; water.foam = 0.32;
    const foam = frame();
    const red = (image: Uint8ClampedArray, x: number) => image[(140 * W + x) * 4];
    const shallow = red(bare, 35), deep = red(bare, 245), white = red(foam, 35);
    check(tier + ' absorption with path length', shallow > deep + 35, { shallow, deep });
    check(tier + ' contact foam only', white > shallow + 35 && red(foam, 245) === deep, { white, shallow, deep });
    water.refraction = 0.85; water.reflectance = 0.0204;
    water.sky = [0.32, 0.51, 0.74]; water.waves = 0.08;
    const bent = frame();
    const front = (108 * W + 160) * 4;
    check(tier + ' foreground through waves', bent[front + 2] > 245 && bent[front] < 5,
      { blue: bent[front + 2], red: bent[front] });

    // A flat surface with no foam or absorption. Only the refraction strength changes between captures.
    const square = scene.add(4);
    water.sky = [0.32, 0.51, 0.74]; water.waves = 0;
    water.absorption = [0, 0, 0]; water.foam = 0;
    water.refraction = 0; water.reflectance = 0;
    const straight = frame();
    water.refraction = 0.85; water.reflectance = 0;
    const shift = refraction(straight, frame());
    check(tier + ' submerged tile refraction', shift.pass, shift.measured);
    square.remove();

    // A red panel straddles the waterline. Its top is above water, so no refraction
    // can put red pixels above it. A tap displaced by the bed depth can copy the
    // submerged half there, including a thin fringe from bilinear colour sampling.
    marker.position.set(1.5, 0, 1.3);
    const centre = W / 2 + 1.5 * ppm, halfWidth = Math.ceil(0.23 * ppm);
    const top = Math.floor(H / 2 + ((1.3 - 0.5) / 2 - 0.23 * cosine) * ppm);
    water.refraction = 0; water.reflectance = 0;
    const reference = frame(); // Keep the coverage of the original antialiased edge.
    for (const strength of [0.38, 0.65, 0.85]) {
      water.refraction = strength; water.reflectance = 0;
      const floating = frame();
      let fringe = 0;
      for (let row = H / 3 + 4; row < top; row++) for (let col = centre - halfWidth; col < centre + halfWidth; col++) {
        const i = (row * W + col) * 4;
        const excess = floating[i] - floating[i + 1] - Math.max(0, reference[i] - reference[i + 1]);
        if (excess > 8) fringe++;
      }
      const face = ((top + 4) * W + centre) * 4;
      check(tier + ' floating marker at refraction ' + strength,
        fringe === 0 && floating[face] > 245 && floating[face + 1] < 5, { fringe, red: floating[face] });
    }

    // Mirror only, no refraction. Repeat the flat reference, then compare the reflection at two wave
    // phases a quarter second apart. A stationary distortion must fail just like a missing ripple.
    marker.position.set(1.5, 0.91, -0.99);
    water.refraction = 0; water.reflectance = 1;
    water.absorption = [0.58, 0.16, 0.09]; water.foam = 0;
    const flat = frame(), repeat = frame();
    water.sky = [0.32, 0.51, 0.74]; water.waves = 0.08;
    const first = frame();
    for (let i = 1; i < 15; i++) {
      engine.frame(scene, camera, time += 17);
      errors += engine.stats.gpuErrors; late += engine.stats.lateCompiles;
    }
    const ripple = waves(flat, repeat, first, frame());
    check(tier + ' waves move reflected marker', ripple.pass, ripple.measured);

    // Restore the mirror and repeat it in two different output rectangles. This crosses
    // a real resize and allocates two independent sets of depth attachments.
    water.sky = [0.32, 0.51, 0.74]; water.waves = 0;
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
    // A horizontal ray starts inside the pool and exits at the end wall. Crossing back must clear the tint immediately.
    marker.position.set(0, -0.15, -0.99);
    const mid = 4 * ((H >> 1) * W + (W >> 1));
    lookAt(camera, 0, -0.15, 3, 0, -0.15, -1);
    water.absorption = [0,0,0];
    const clear = frame()[mid];
    water.absorption = [0.58,0.16,0.09];
    const submerged = frame()[mid];
    marker.position.set(0, 0.15, -0.99);
    lookAt(camera, 0, 0.15, 3, 0, 0.15, -1);
    const emerged = frame()[mid];
    check(tier + ' underwater path and first frame above the surface', clear > 180 &&
      submerged < clear - 60 && Math.abs(emerged - clear) <= 1, { clear, submerged, emerged });
    marker.position.set(1.5, 0.91, -0.99);
    lookAt(camera, 0, 3 * cosine, 5, 0, 0, 0.5);
    // Present readbacks even after engine.destroy releases the GPU canvas.
    const group = document.createElement('section');
    group.textContent = tier;
    document.body.append(group);
    for (const image of [single, bent, angled]) {
      const result = document.createElement('canvas');
      result.width = W; result.height = H;
      cpuContext(result).putImageData(new ImageData(new Uint8ClampedArray(image), W, H), 0, 0);
      group.append(result);
    }
    if (tier === 'medium' && new URLSearchParams(location.search).has('profile')) {
      // Both controls pay for depth resolution. Only the wet case enters the ray marcher.
      const clock = timer(canvas, engine);
      const results = [];
      try {
        water.refraction = 0.65; water.reflectance = 0.0204;
        water.sky = [0.32, 0.51, 0.74]; water.waves = 0.035;
        water.absorption = [0.58, 0.16, 0.09]; water.foam = 0.12;
        for (const width of [1920, 3840]) {
          const height = width * 9 / 16;
          engine.resize(width, height, 1);
          for (const wet of [false, true]) {
            water.bounds = [wet ? -4 : 40, -1, wet ? 4 : 48, 8];
            const first = engine.stats.frame + 1;
            for (let i = 0; i < 36; i++) {
              await new Promise(requestAnimationFrame);
              clock.begin(first + i);
              engine.frame(scene, perspective, time += 17);
              clock.end();
              errors += engine.stats.gpuErrors; late += engine.stats.lateCompiles;
            }
            const values = clock.result.samples.filter(s => s.frame >= first + 8 && s.frame < first + 32)
              .map(s => s.ms).sort((a, b) => a - b);
            const pixels = readCanvas(canvas);
            const s = engine.stats;
            const bottom = pixels[4 * ((height - 10) * width + width / 2)];
            results.push({ width, height, wet, samples: values.length, gpuMedianMs: values[Math.floor(values.length / 2)] ?? null,
              targets: s.targetBytes, bottom });
            check('profile ' + width + (wet ? ' wet' : ' dry'),
              s.renderWidth === width && s.renderHeight === height && bottom > 0,
              { renderWidth: s.renderWidth, renderHeight: s.renderHeight, bottom });
          }
          const wet = results[results.length - 1].bottom, dry = results[results.length - 2].bottom;
          check('water visible at ' + width, Math.abs(wet - dry) > 10, { dry, wet });
        }
        harness.stats.profiles = results;
      } finally { clock.close(); }
    }
    check(tier + ' backend and pipelines', engine.backend === backend && errors === 0 && late === 0, { errors, late, backend });
    scene.destroy();
  } finally { engine.destroy(); canvas.remove(); }
}

async function main(): Promise<void> {
  if (new URLSearchParams(location.search).get('only') === 'bench') {
    await bench(backend);
    finishChecks();
    const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
    tick();
    return;
  }
  const only = new URLSearchParams(location.search).get('only');
  if (only === 'pools' || only === 'surfaces') {
    harness.stats.backend = backend; harness.stats.checks = checks;
    for (const tier of ['medium', 'low'] as const) await (only === 'pools' ? pools : surfaces)(backend, tier);
    finishChecks();
    const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
    tick();
    return;
  }
  await run('medium');
  await run('low');
  await waterTaa(backend);
  await march();
  for (const tier of ['medium', 'low'] as const) await pools(backend, tier);
  for (const tier of ['medium', 'low'] as const) await surfaces(backend, tier);
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  tick();
}
main().catch(e => fail(String(e?.stack ?? e)));
