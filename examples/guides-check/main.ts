// GPU check of visual guides (Scene.createGuides) in a split screen: a perspective view on the left (mask 1) and an
// orthographic one on the right (mask 2). Green guides masked to one view must show pixels there and none in the other;
// behind a wall they are hidden unless onTop; removed, they leave the picture as it was. The last frame shows every
// guide. ?backend=webgl2 runs it on WebGL 2. Run with
//   node tools/build.ts && node tools/shot.ts --page examples/guides-check/index.html --frames 3

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Guides } from '../../src/engine.ts';
import { lookAt, updateCamera } from '../../src/scene-contract/camera.ts';
import { check, finishChecks, readCanvas } from '../lifecycle/harness.ts';

const W = 640, H = 320, HALF = W / 2;
const BACKEND = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';

const quad = (name: string, material: number) => buildMesh({
  name, positions: [-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0], indices: [0, 1, 2, 0, 2, 3], material,
});

const GREEN = [0, 1, 0, 1];

/** Pixels of each half that are clearly green. */
function green(pixels: Uint8ClampedArray): [number, number] {
  const n: [number, number] = [0, 0];
  for (let i = 0; i < pixels.length; i += 4) {
    if (pixels[i + 1] - Math.max(pixels[i], pixels[i + 2]) > 80) n[(i / 4) % W < HALF ? 0 : 1]++;
  }
  return n;
}

async function main(): Promise<void> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { backend: BACKEND, fixedDt: 1 / 60 });
  engine.post.dither = 0;
  const scene = await engine.createScene({
    meshes: [{ ...quad('card', 0), pick: true }, quad('wall', 1)],
    materials: [{ unlit: true, color: [0.25, 0.25, 0.3] }, { unlit: true, color: [0.15, 0.1, 0.1] }],
    lights: [{ kind: 'spot', position: [1.2, 1.6, 0], direction: [0, -1, 0], color: [1, 1, 1], intensity: 1, range: 1.2, innerAngle: 0.2, outerAngle: 0.45 }],
  }, { lines: true });
  const card = scene.add('card', { position: [0, 0, 0], visibility: 3 });
  const left = engine.createCamera(), right = engine.createCamera({ projection: 'orthographic', height: 5 });
  lookAt(left, 2, 1.5, 4, 0, 0, 0);
  lookAt(right, 0, 0, 5, 0, 0, 0);
  const views = await engine.prepareViews(scene, [
    { camera: left, mask: 1, rect: { x: 0, y: 0, width: HALF, height: H } },
    { camera: right, mask: 2, rect: { x: HALF, y: 0, width: HALF, height: H } },
  ]);
  let now = 0;
  const shot = (): Uint8ClampedArray => {
    for (let i = 0; i < 2; i++) engine.frameViews(scene, views, now += 16);
    return readCanvas(canvas);
  };
  const bare = shot();
  check('no green without guides', green(bare).join() === '0,0', { n: green(bare).join() });

  const guides: Guides = await scene.createGuides({ mask: 2 });
  const box = guides.bounds(card, { oriented: true, color: GREEN, width: 3 });
  for (const [mask, name, expected] of [[2, 'orthographic view', 1], [1, 'perspective view', 0]] as const) {
    guides.mask = mask;
    const n = green(shot());
    check(`masked to the ${name}: drawn there only`, n[expected] > 200 && n[1 - expected] === 0, { n: n.join() });
  }
  guides.mask = undefined;
  const both = green(shot());
  check('no mask: both views', both[0] > 200 && both[1] > 200, { both: both.join() });

  // A wall between the cameras and the card.
  const wall = scene.add('wall', { position: [0.4, 0.3, 1], scale: 4, visibility: 3 });
  const hidden = green(shot());
  check('behind a wall: hidden', hidden[0] + hidden[1] === 0, { hidden: hidden.join() });
  box.remove();
  const onTop = await scene.createGuides({ onTop: true, mask: 1 });
  onTop.bounds(card, { color: GREEN, width: 3 });
  const through = green(shot());
  check('on top: shows through the wall, in its view only', through[0] > 200 && through[1] === 0, { through: through.join() });
  onTop.remove();
  wall.remove();
  const after = shot();
  let differing = 0;
  for (let i = 0; i < after.length; i++) if (after[i] !== bare[i]) differing++;
  check('removed: the picture is as before', differing === 0, { differing });
  check('nothing compiled late', engine.stats.lateCompiles === 0, { late: engine.stats.lateCompiles });

  // Every guide, to look at.
  const all = await scene.createGuides();
  updateCamera(left, HALF / H);
  const film = engine.createCamera({ fovY: 0.6 });
  lookAt(film, -1.8, 0.8, 1.2, -0.8, 0.3, 0);
  updateCamera(film, 1.6);
  all.grid({ extent: 3, spacing: 0.5, major: 4, position: [0, -0.8, 0] });
  all.axes({ object: card, size: 0.8 });
  all.bounds(card);
  all.frustum(film, { length: 0.8, color: [1, 1, 1, 1] });
  all.light(scene.lights[0]);
  all.normals(card, { length: 0.4 });
  shot();
  check('nothing compiled late with every guide', engine.stats.lateCompiles === 0, { late: engine.stats.lateCompiles });
  finishChecks();
  const h = (globalThis as unknown as { __zorza: { frame: number } }).__zorza;
  const tick = (): void => { engine.frameViews(scene, views, now += 16); h.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => { const h = (globalThis as unknown as { __zorza: { error: string | null } }).__zorza; h.error = e instanceof Error ? `${e.message}\n${e.stack}` : String(e); });
