// GPU check of MaterialDesc.depthBias: a stamp lying just inside a plate shows with a bias and hides without it, a
// negative one pushes a stamp just outside back in, the shadow a biased caster casts does not move, and a moving biased
// stamp under temporal antialiasing matches one that stands clear of the plate. ?backend=webgl2 runs on WebGL 2.
//   node tools/build.ts && node tools/shot.ts --page examples/depth-bias-check/index.html --frames 3

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Engine, type MaterialDesc, type SceneContent } from '../../src/engine.ts';
import type { Instance } from '../../src/scene/instance.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { check, diffImages, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const W = 320, H = 240;
const PARAMS = new URLSearchParams(location.search);
const BACKEND = PARAMS.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
/** How deep inside the plate the stamp lies, and how far the camera stands. */
const DEPTH = 0.0007, EYE = 4;

const quad = buildMesh({
  name: 'quad', positions: [-1, 1, 0, 1, 1, 0, 1, -1, 0, -1, -1, 0], uvs: [0, 0, 1, 0, 1, 1, 0, 1], indices: [0, 2, 1, 0, 3, 2],
  normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
});

interface World {
  /** The stamp's z (the plate is at 0). */
  readonly z?: number;
  readonly stamp?: Partial<MaterialDesc>;
  /** The stamp is added as an instance, which the test moves. */
  readonly moving?: boolean;
  /** A floor seen from above under the stamp, lit from over it. */
  readonly shadowed?: boolean;
}

/** A red plate and a smaller green stamp; `shadowed`: a floor the camera looks at, the stamp above the view. */
function content(o: World): SceneContent {
  const half = Math.SQRT1_2, flat = [-half, 0, 0, half];
  return {
    textures: [], meshes: [quad],
    materials: [
      { name: 'plate', unlit: !o.shadowed, color: o.shadowed ? [0.8, 0.8, 0.8] : [0.6, 0, 0] },
      { name: 'stamp', unlit: true, doubleSided: true, color: [0, 0.6, 0], ...o.stamp },
    ],
    statics: o.shadowed
      ? [
        { mesh: 0, materials: [0], position: [0, -1, 0], rotation: flat, scale: [3, 3, 1] },
        { mesh: 0, materials: [1], position: [0, 6, 0], rotation: flat, scale: [1.5, 1.5, 1] },
      ]
      : [
        { mesh: 0, materials: [0], scale: [1.5, 1.2, 1] },
        ...(o.moving ? [] : [{ mesh: 0, materials: [1], position: [0, 0, o.z ?? -DEPTH], scale: [0.6, 0.6, 1] }]),
      ],
    lights: o.shadowed ? [{ kind: 'directional', direction: [0.05, -1, 0.05], color: [1, 1, 1], intensity: 3, castShadows: true }] : [],
  } as unknown as SceneContent;
}

interface Shot { pixels: Uint8ClampedArray; late: number; errors: number }

async function shot(world: World): Promise<Shot> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const engine: Engine = await createEngine(canvas, { tier: 'medium', fixedDt: 0.25, maxDpr: 1, backend: BACKEND } as Parameters<typeof createEngine>[1]);
  try {
    engine.post.dither = 0;
    engine.post.bloom = 0;
    engine.post.taa = world.moving === true;
    engine.post.vignette = 0;
    const scene = await engine.createScene(content(world), world.moving ? { keepMergedSources: true } : {});
    const stamp: Instance | null = world.moving ? scene.add(0, { materials: [1], position: [-0.8, 0, world.z ?? -DEPTH], scale: 0.6 }) : null;
    const camera = engine.createCamera();
    if (world.shadowed) lookAt(camera, 0, 2, EYE, 0, -1, 0);
    else lookAt(camera, 0, 0, EYE, 0, 0, 0);
    let time = 0;
    const frame = (): void => engine.frame(scene, camera, time += 250);
    frame();
    await new Promise(resolve => setTimeout(resolve, 100));
    for (let i = 0; i < 16; i++) {
      stamp?.position.set(-0.8 + i * 0.1, 0, world.z ?? -DEPTH);
      frame();
    }
    const pixels = readCanvas(canvas);
    await new Promise(resolve => setTimeout(resolve, 100));
    const late = engine.stats.lateCompiles, errors = engine.stats.gpuErrors;
    scene.destroy();
    return { pixels, late, errors };
  } finally {
    engine.destroy();
    canvas.remove();
  }
}

/** Pixels in which green leads. */
function green(a: Shot): number {
  let n = 0;
  for (let i = 0; i < a.pixels.length; i += 4) if (a.pixels[i + 1] > a.pixels[i] + 40) n++;
  return n;
}

async function main(): Promise<void> {
  const shots: Shot[] = [];
  const take = async (world: World): Promise<Shot> => {
    const s = await shot(world);
    shots.push(s);
    return s;
  };
  // 4000 steps of 1.2e-7 of the distance are 1.9 mm at 4 m: more than the 0.7 mm between the two.
  const inside = await take({}), lifted = await take({ stamp: { depthBias: 4000 } }), clear = await take({ z: DEPTH });
  check('a stamp inside the plate is hidden without a bias', green(inside) === 0, { green: green(inside) });
  const same = diffImages(lifted.pixels, clear.pixels, W, 8);
  check('with one it shows as a stamp that lies clear of the plate', green(lifted) > 1000 && same.pixels < 50, { green: green(lifted), ...same });
  const pushed = await take({ z: DEPTH, stamp: { depthBias: { constant: -4000 } } });
  check('a negative bias pushes a stamp back under the plate', green(pushed) === 0 && green(clear) > 1000, { green: green(pushed), clear: green(clear) });
  const small = await take({ stamp: { depthBias: 100 } });
  check('a bias smaller than the gap changes nothing', green(small) === 0, { green: green(small) });
  const blended = await take({ stamp: { alphaMode: 'blend', alpha: 0.9, depthBias: 4000 } });
  check('a blended stamp takes it too', green(blended) > 1000, { green: green(blended) });

  const cast = await take({ shadowed: true }), biasedCast = await take({ shadowed: true, stamp: { depthBias: 4000 } });
  const none = await take({ shadowed: true, stamp: { alphaMode: 'blend', alpha: 0 } });
  const moved = diffImages(cast.pixels, biasedCast.pixels, W, 0), visible = diffImages(cast.pixels, none.pixels, W, 8);
  check('its shadow does not move', moved.pixels === 0 && visible.pixels > 500, { ...moved, visible: visible.pixels });

  const run = await take({ moving: true, stamp: { depthBias: 4000 } }), free = await take({ moving: true, z: DEPTH });
  const trail = diffImages(run.pixels, free.pixels, W, 12);
  check('moving under temporal antialiasing it keeps its motion', green(run) > 1000 && trail.pixels < 100, { green: green(run), ...trail });

  check('no late compiles or GPU errors', shots.every(s => s.late === 0 && s.errors === 0), { errors: shots.map(s => s.errors).join(''), late: shots.map(s => s.late).join('') });
  finishChecks();
  // tools/shot.ts waits for frames to pass.
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => {
  harness.error = e instanceof Error ? e.stack ?? e.message : String(e);
  harness.ready = true;
});
