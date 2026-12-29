// GPU check of CameraView.clip (src/render/view-clip.ts). A mirror camera below a floor looks up into a texture. The
// floor's slab, pipes under it and boxes under those stand in the way. Above it: forty lamps (light clusters), a sun
// with cascades, depth fog, glass, particles. The reference is the same mirror camera, unclipped, in a scene in which
// nothing stands below the floor, so what the clipped view gets wrong about view depth shows as a difference. At the
// camera heights 1.5 m and 5 cm, with 4 samples (tier high) and 1 (low).
// ?backend=webgl2 runs it on WebGL 2. Run with
//   node tools/build.ts && node tools/shot.ts --page examples/view-clip-check/index.html [--url-params backend=webgl2]

import { box } from '../../src/asset/primitives.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type CameraView, type Engine, type Scene, type SceneContent, type Tier } from '../../src/engine.ts';
import { reflectCamera } from '../../src/materials/reflection.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { check, diffImages, fail, finishChecks, harness, checks, readCanvas } from '../lifecycle/harness.ts';

const BACKEND = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const W = 480, H = 270, MIRROR = 1, PANEL = 2, FRAMES = 40;
type Vec = [number, number, number];

const cube = box(1, 1, 1);
const PALETTE: readonly Vec[] = [[0.9, 0.2, 0.2], [0.2, 0.8, 0.3], [0.2, 0.35, 0.9], [0.85, 0.75, 0.2], [0.7, 0.7, 0.7]];
const GLASS = PALETTE.length, BELOW = GLASS + 1, SCREEN = BELOW + 1;

/** `below`: the floor's slab and what hangs under it, which the clipped view must leave out. */
function content(below: boolean): SceneContent {
  const statics: object[] = [];
  const put = (position: Vec, scale: Vec, material: number) => statics.push({ mesh: 0, position, scale, materials: [material] });
  // Stacked boxes over the floor, near and far, none touching the plane.
  for (let i = 0; i < 60; i++) {
    const x = (i % 10) * 1.3 - 6, z = -Math.floor(i / 10) * 3.5;
    put([x, 0.45 + (i % 3) * 0.2, z], [0.6, 0.6, 0.6], i % PALETTE.length);
    put([x + 0.25, 1.7 + (i % 4) * 0.3, z - 0.3], [0.9, 0.12, 0.9], (i + 2) % PALETTE.length);
  }
  put([0, 3.4, -12], [16, 0.2, 5], 4);
  put([-1.2, 1, 1], [1.2, 1.2, 0.05], GLASS);
  if (below) {
    put([0, -0.1, -8], [30, 0.2, 40], BELOW);
    for (let i = 0; i < 8; i++) put([0, -0.4 - (i % 2) * 0.3, 3 - i * 2.5], [20, 0.18, 0.18], BELOW);
    for (let i = 0; i < 40; i++) put([(i % 8) * 1.6 - 5.6, -1.2 - (i % 3) * 0.5, 2 - Math.floor(i / 8) * 2], [0.9, 0.5, 0.9], BELOW);
  }
  // The panel that shows the mirror's texture to the canvas view, far from everything.
  statics.push({ mesh: 1, position: [0, -200, 0], visibility: PANEL });
  return {
    meshes: [
      buildMesh({ name: 'box', positions: cube.positions, normals: cube.normals, uvs: cube.uvs, indices: cube.indices }),
      buildMesh({
        name: 'panel', positions: [-W / H, -1, 0, W / H, -1, 0, W / H, 1, 0, -W / H, 1, 0], normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
        uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3], material: SCREEN,
      }),
    ],
    textures: [{ name: 'mirror', usage: 'color', target: { width: W, height: H } }],
    materials: [
      ...PALETTE.map(color => ({ color, roughness: 0.6 })),
      { color: [0.8, 0.9, 1], roughness: 0, glass: { transmission: 1 } },
      { color: [1, 0, 1], roughness: 0.5 },
      { unlit: true, fog: false, colorTexture: 0 },
    ],
    statics,
    lights: [
      { kind: 'directional', direction: [-0.45, -1, -0.35], color: [1, 0.95, 0.9], intensity: 2.5, castShadows: true, shadow: { cascades: 3, distance: 30 } },
      ...Array.from({ length: 40 }, (_, i) => ({
        kind: 'point', position: [(i % 5) * 2.6 - 5.2, 1.15, 1 - Math.floor(i / 5) * 2.6], range: 2.2, color: PALETTE[i % 4], intensity: 4,
      })),
    ],
  } as unknown as SceneContent;
}

async function sceneFor(engine: Engine, below: boolean): Promise<Scene> {
  const scene = await engine.createScene(content(below), {
    mergeStatics: false, fog: { color: [0.25, 0.3, 0.4], density: 0.06 },
    particles: [{
      name: 'sparks', capacity: 300, rate: 200, life: [0.8, 1.4], shape: { kind: 'sphere', radius: 0.3 }, speed: [0.5, 1.5], spread: 1,
      size: 0.12, color: [2, 1.2, 0.4, 1], blend: 'additive',
    }],
  });
  scene.clearColor.set([0.03, 0.04, 0.06]);
  scene.addEmitter('sparks', { position: [1, 1.3, 0.5] });
  scene.addEmitter('sparks', { position: [-2, 1, -5] });
  return scene;
}

/** What the mirror view of `below` or bare scene draws with the camera `height` above the floor, clipped or not. */
async function picture(engine: Engine, canvas: HTMLCanvasElement, below: boolean, clipped: boolean, height: number): Promise<Uint8ClampedArray> {
  const scene = await sceneFor(engine, below);
  const source = engine.createCamera(), mirror = engine.createCamera();
  const flat = engine.createCamera({ projection: 'orthographic', height: 2, near: 0.1, far: 10 });
  lookAt(source, 0, height, 4, 0, height < 0.5 ? 0.6 : 0.4, -3);
  reflectCamera(source, mirror, [0, 1, 0, 0]);
  lookAt(flat, 0, -200, 2, 0, -200, 0);
  const view: CameraView = { camera: mirror, destination: 0, mask: MIRROR, ...(clipped ? { clip: [0, 1, 0, -0.005] } : {}) };
  const list = await engine.prepareViews(scene, [view, { camera: flat, mask: PANEL }]);
  for (let i = 0; i < FRAMES; i++) {
    engine.frameViews(scene, list, i * 16);
    await new Promise(requestAnimationFrame);
  }
  engine.frameViews(scene, list, FRAMES * 16);
  const image = readCanvas(canvas);
  list.release();
  scene.destroy();
  return image;
}

async function run(tier: Tier): Promise<void> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier, backend: BACKEND, fixedDt: 1 / 60, maxDpr: 1 } as Parameters<typeof createEngine>[1]);
  Object.assign(engine.post, { toneMapper: 'none', dither: 0, sharpen: 0, renderScale: 1, bloom: 0, dynamicResolution: false, autoExposure: false, depthOfField: false, taa: false, directOutput: false });
  for (const height of [1.5, 0.05]) {
    const label = `${tier}, camera ${height} m above the floor`;
    const bare = await picture(engine, canvas, false, false, height);
    const again = await picture(engine, canvas, false, false, height);
    const unclipped = await picture(engine, canvas, true, false, height);
    const clippedBare = await picture(engine, canvas, false, true, height);
    const clipped = await picture(engine, canvas, true, true, height);
    const control = diffImages(bare, again, W), hidden = diffImages(bare, unclipped, W);
    const own = diffImages(bare, clippedBare, W), all = diffImages(bare, clipped, W), left = diffImages(clippedBare, clipped, W);
    check(`${label}: the reference repeats`, control.pixels === 0, { ...control });
    check(`${label}: without clip the floor hides the mirror's view`, hidden.pixels > W * H / 4, { ...hidden });
    // Rounding of the tilted projection: see the numbers.
    check(`${label}: clipped, nothing below: as unclipped`, own.maxDiff <= 2 || own.pixels < W * H / 500, { ...own });
    check(`${label}: clipped, with the floor: as unclipped without`, all.maxDiff <= 2 || all.pixels < W * H / 500, { ...all });
    check(`${label}: clipped: what stands below changes nothing`, left.maxDiff <= 2 || left.pixels < W * H / 500, { ...left });
  }
  const errors = engine.stats.gpuErrors + engine.stats.lateCompiles;
  check(`${tier}: no GPU errors or late compiles`, errors === 0, { errors });
  engine.destroy();
  canvas.remove();
}

async function main(): Promise<void> {
  harness.stats.backend = BACKEND;
  harness.stats.checks = checks;
  await run('high');
  await run('low');
  finishChecks();
  const tick = () => { harness.frame++; requestAnimationFrame(tick); };
  tick();
}
main().catch(e => fail(String((e as Error)?.stack ?? e)));
