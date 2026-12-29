// A sun travels one metre right for each metre down. Seen from above, two red folds of a skinned sheet at
// (x, y) = (−2, 3) and (−1, 2) lie apart. Seen from the sun, they line up over the green floor at x = 1.
// node tools/build.ts && node tools/gpu-pass.ts --only thin-shadow-check
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { box } from '../../src/asset/primitives.ts';
import { createEngine } from '../../src/engine.ts';
import { check, checks, cpuContext, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const width = 512, height = 256;
const wgsl = 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { return s; }';

/** Two flat folds, each moved independently in z by one joint. */
function sheet() {
  const positions: number[] = [], indices: number[] = [], joints: number[] = [], weights: number[] = [];
  for (let i = 0; i < 2; i++) {
    const x = -1 - i, y = 2 + i, a = i * 4;
    for (const [dx, z] of [[-0.4, -0.6], [-0.4, 0.6], [0.4, 0.6], [0.4, -0.6]]) {
      positions.push(x + dx, y, z);
      joints.push(i, 0, 0, 0);
      weights.push(1, 0, 0, 0);
    }
    indices.push(a, a + 1, a + 2, a, a + 2, a + 3);
  }
  return { ...buildMesh({ name: 'sheet', positions, indices, joints, weights, material: 1 }),
    boundsMin: [-2.4, 2, -1.6], boundsMax: [-0.6, 3, 1.6] };
}

/** Mean linear light over the middle of a patch, away from the border of the filtered shadow. */
function light(pixels: Uint8ClampedArray, x: number, z: number, channel: number): number {
  const cx = width / 2 + x * 64, cy = height / 2 + z * 64;
  let sum = 0;
  for (let y = cy - 10; y < cy + 10; y++) for (let u = cx - 10; u < cx + 10; u++) {
    const s = pixels[(y * width + u) * 4 + channel] / 255;
    sum += s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  }
  return sum / 400;
}

async function main(): Promise<void> {
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'high', backend, fixedDt: 1 / 60, onError: fail });
  if (engine.backend !== backend) throw new Error(`asked for ${backend}, got ${engine.backend}`);
  Object.assign(engine.post, { directOutput: false, toneMapper: 'none', dither: 0, grain: 0, bloom: 0, vignette: 0, sharpen: 0, autoExposure: false, taa: false });
  const camera = engine.createCamera({ projection: 'orthographic', height: 4, near: 0.1, far: 30, position: [0, 10, 0.001], target: [0, 0, 0] });
  const plate = box(0.8, 0.06, 1.2);
  const hooks = [
    { name: 'thin', wgsl, shadowOpacity: 0.5 },
    { name: 'quarter', wgsl, shadowOpacity: 0.25 },
    { name: 'threeQuarters', wgsl, shadowOpacity: 0.75 },
    { name: 'plain', wgsl },
  ] as const;
  const fabric = { alphaMode: 'blend', alpha: 0.7, color: [0.8, 0.01, 0.01], doubleSided: true } as const;
  const scene = await engine.createScene({
    meshes: [
      buildMesh({ name: 'floor', positions: [-5, 0, -3, -5, 0, 3, 5, 0, 3, 5, 0, -3], indices: [0, 1, 2, 0, 2, 3] }),
      sheet(),
      buildMesh({ name: 'plate', positions: plate.positions, normals: plate.normals, indices: plate.indices }),
    ],
    materials: [
      { name: 'floor', color: [0.03, 0.8, 0.03] },
      ...hooks.map(({ name }) => ({ name, ...fabric, hook: name })),
    ],
    // A separate thin static plate casts onto (3, 0), clear of both moving folds.
    statics: [{ mesh: 0 }, { mesh: 2, position: [1, 2, 0], materials: [1] }],
    lights: [{ kind: 'directional', direction: [1, -1, 0], intensity: 3, castShadows: true, shadow: { cascades: 1, distance: 18 } }],
  }, { ambient: { intensity: 0.03 }, hooks });
  scene.envIntensity = 0;
  let time = 0;
  const shot = () => {
    for (let i = 0; i < 3; i++) engine.frame(scene, camera, time += 1000 / 60);
    return readCanvas(canvas);
  };
  const floor = (pixels: Uint8ClampedArray, z = -1) => light(pixels, 1, z, 1);
  const fold = (pixels: Uint8ClampedArray) => light(pixels, -1, -1, 0);
  const first = scene.allocateJoints(2);
  const move = (lower: number, upper: number) => {
    scene.joints[first * 12 + 11] = lower;
    scene.joints[(first + 1) * 12 + 11] = upper;
    scene.markJoints(first, 2);
    return shot();
  };

  const clear = shot(), open = floor(clear);
  const control = scene.add('sheet', { material: 'plain', jointOffset: first });
  const plain = move(-1, 1);
  check('a blended sheet without shadowOpacity leaves the floor lit', open > 0.1 && Math.abs(floor(plain) - open) < 0.01, { open, plain: floor(plain) });
  control.remove();

  const caster = scene.add('sheet', { jointOffset: first });
  const single = move(-1, 1);
  caster.castShadows = false;
  const off = shot();
  check('turning casting off keeps the sheet and removes its shadow', Math.abs(floor(off) - open) < 0.01 && Math.abs(fold(single) - fold(off)) < 0.01,
    { open, off: floor(off), fold: fold(off) });
  caster.castShadows = true;
  const both = move(-1, -1);
  check('a fold in front of another casts no shadow on it', fold(single) > 0.1 && Math.abs(fold(single) - fold(both)) < 0.01,
    { single: fold(single), both: fold(both) });
  const moved = move(1, 1);
  const plateObject = scene.add('plate', { position: [-2, 3, -1] });
  const blocked = move(-1, 1), dark = floor(blocked);
  check('the sheet receives a solid shadow', fold(blocked) < fold(single) * 0.5, { open: fold(single), blocked: fold(blocked) });
  const loss = (value: number) => (open - value) / (open - dark);
  const fixed = loss(light(clear, 3, 0, 1));
  check('a static plate shades half the floor light', Math.abs(fixed - 0.5) < 0.07, { loss: fixed });
  check('one fold shades half the floor light', open - dark > 0.1 && Math.abs(loss(floor(single)) - 0.5) < 0.07, { open, dark, single: floor(single) });
  check('overlapping folds keep one shadow pattern', Math.abs(loss(floor(both)) - 0.5) < 0.07, { loss: loss(floor(both)) });
  check('the shadow follows the joints and leaves the previous spot clear',
    Math.abs(floor(moved) - open) < 0.01 && Math.abs(loss(floor(moved, 1)) - 0.5) < 0.07,
    { old: floor(moved), moved: floor(moved, 1), open });
  plateObject.remove();
  for (const { name, shadowOpacity } of [hooks[1], hooks[2]]) {
    caster.material = name;
    const image = shot(), shade = loss(floor(image));
    check(`material change to ${name} changes the shadow`, Math.abs(shade - shadowOpacity) < 0.07, { shade, shadowOpacity });
  }
  const second = scene.add('plate', { position: [-2, 3, -1], material: 'thin' });
  for (const { name, shadowOpacity } of [hooks[1], hooks[2]]) {
    caster.material = name;
    const mixed = shot(), combined = loss(floor(mixed));
    check(`half over ${name} casts the stronger shadow and leaves the fold lit`,
      Math.abs(combined - Math.max(0.5, shadowOpacity)) < 0.07 && Math.abs(fold(mixed) - fold(single)) < 0.01,
      { combined, fold: fold(mixed) });
  }
  second.remove();
  caster.remove();
  scene.freeJoints(first, 2);
  check('no GPU errors or late compiles', engine.stats.gpuErrors === 0 && engine.stats.lateCompiles === 0,
    { errors: engine.stats.gpuErrors, late: engine.stats.lateCompiles });
  scene.destroy();
  engine.destroy();
  // Destroying the WebGPU context clears the canvas. Keep the actual readbacks for the screenshot.
  const preview = document.createElement('canvas');
  preview.width = 2 * width; preview.height = 2 * height;
  const ctx = cpuContext(preview);
  ctx.font = '14px sans-serif';
  for (const [i, pixels] of [off, single, both, blocked].entries()) {
    const x = (i % 2) * width, y = Math.floor(i / 2) * height;
    ctx.putImageData(new ImageData(new Uint8ClampedArray(pixels), width, height), x, y);
    ctx.fillText(['Casting off', 'Separate folds', 'Overlapping folds', 'Solid blocker'][i], x + 8, y + 18);
  }
  canvas.replaceWith(preview);
  harness.stats.measured = checks.map(c => [c.name, c.measured]);
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  tick();
}
main().catch(e => fail(e instanceof Error ? e.stack ?? e.message : String(e)));
