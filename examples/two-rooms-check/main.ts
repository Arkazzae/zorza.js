// The two-room game example (plan 0.9.0, integrate and qualify). A room with a door, a lamp and a camera is made into a
// prefab and spawned twice. The game's menu changes the finish of one door, the game is saved and loaded again, and the
// other room is removed. The surviving door, camera, lamp and the input focus are checked. ?backend=webgl2 runs WebGL 2.

import { buildMesh } from '../../src/asset/geometry.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import { createEngine, type Camera, type Engine, type ModelInstance, type Scene } from '../../src/index.ts';
import { createActionMap, createInput } from '../../src/input/index.ts';
import { buildPack } from '../../src/pack/index.ts';
import { createPrefab, type PrefabCopy } from '../../src/scene/prefabs.ts';
import { activeVariant, selectVariant, withVariants } from '../../src/scene/variants.ts';
import { restoreScene, saveScene, snapshotToJson } from '../../src/snapshot/index.ts';
import { check, checks, diffImages, fail, finishChecks, frames, harness, readCanvas } from '../lifecycle/harness.ts';
import { boxQuads, type Vec3 } from '../support/door/glb.ts';
import { createOverlay } from '../support/door/menu.ts';
import { pixel, project, text, type Rgb } from '../support/door/view.ts';
import { doorGlb } from '../variants-check/fixture.ts';

const BACKEND = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const W = 640, H = 360;
const FINISHES = [null, 'red', 'holes'] as const;
const WEST = -5, EAST = 5;

async function run(): Promise<void> {
  harness.stats.checks = checks;
  const bytes = buildPack([{ file: 'door.glb', bytes: await doorGlb() }]).bytes;
  const door = withVariants({ name: 'door', pack: await openPack(bytes), warnings: [], events: [] });
  const content = (): Parameters<Engine['createScene']>[0] => ({
    models: { door },
    meshes: [
      buildMesh({ name: 'floor', ...boxQuads([-2, -1.4, -2], [2, -1.2, 2]), material: 0 }),
      buildMesh({ name: 'wall', ...boxQuads([-2, -1.2, -1.2], [2, 1.6, -1]), material: 1 }),
    ],
    materials: [{ name: 'floor', color: [0.5, 0.5, 0.5], roughness: 1 }, { name: 'wall', color: [0.35, 0.4, 0.55], roughness: 1 }],
  });

  const game = document.getElementById('game')!;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  canvas.tabIndex = 0;
  game.append(canvas);
  const engine = await createEngine(canvas, { backend: BACKEND, tier: 'medium', fixedDt: 1 / 60 });
  Object.assign(engine.post, { directOutput: false, toneMapper: 'none', autoExposure: false, dither: 0, bloom: 0, vignette: 0, taa: false, renderScale: 1 });
  harness.stats.backend = engine.backend;
  check('backend', engine.backend === BACKEND, { backend: engine.backend });

  // The game's input: a walk action for the gameplay, and the menu's own context on top of it.
  const input = createInput({ element: canvas, focusOnPointerDown: false });
  const actions = createActionMap(input);
  const walk = actions.action('walk', { context: actions.context('gameplay'), bindings: ['KeyE'] });
  let doorOfMenu: ModelInstance | null = null;
  const overlay = await createOverlay(game, BACKEND, actions, [
    { kind: 'choice', id: 'finish', label: 'Door finish', options: ['Default', 'Red', 'Holes'], onChange: i => selectVariant(doorOfMenu!, FINISHES[i]) },
    { kind: 'button', id: 'resume', label: 'Resume', onPress: () => overlay.menu.close() },
  ], undefined, W, H);
  const menu = overlay.menu;

  // A room, made once and spawned twice.
  const first: Scene = await engine.createScene(content(), { groups: true, maxLights: 4, maxInstances: 16 });
  const source = first.createGroup({ name: 'room' });
  source.add(first.add('floor'), { name: 'floor' });
  source.add(first.add('wall'), { name: 'wall' });
  source.add(first.add('door'), { name: 'door' }).tags.add('door');
  source.add(first.addLight({ kind: 'point', position: [1.2, 1.2, 1], color: [1, 0.9, 0.7], intensity: 5, range: 6 }), { name: 'lamp' });
  source.add(engine.createCamera({ position: [0, 0.3, 4.5], target: [0, 0, 0] }), { name: 'eye' });
  const prefab = createPrefab(source);
  source.remove();
  const west = prefab.spawn({ position: [WEST, 0, 0], name: 'west' });
  const east = prefab.spawn({ position: [EAST, 0, 0], name: 'east' });
  const cameraOf = (copy: PrefabCopy): Camera => copy.find('eye')!.object as Camera;
  doorOfMenu = west.find('door')!.object as ModelInstance;

  let now = 0, errors = 0;
  const draw = (scene: Scene, camera: Camera, count = 3): Uint8ClampedArray => {
    let shot!: Uint8ClampedArray;
    for (let i = 0; i < count; i++) {
      input.beginFrame(now += 1000 / 60);
      menu.update();
      engine.frame(scene, camera, now);
      shot = readCanvas(canvas);
      overlay.render();
    }
    errors = Math.max(errors, engine.stats.gpuErrors);
    return shot;
  };
  // The panels of a door at the middle of its room, in the picture of that room's camera.
  const at = (shot: Uint8ClampedArray, camera: Camera, point: Vec3): Rgb => pixel(shot, W, project(camera, point, W, H));
  const top = (x: number): Vec3 => [x, 0.8, 0], floorAt = (x: number): Vec3 => [x + 1.4, -1.2, 0.8];
  const red = ([r, g, b]: Rgb): boolean => r > 200 && g < 60 && b < 60, white = (c: Rgb): boolean => c.every(v => v > 200);
  const key = (scene: Scene, camera: Camera, code: string): void => {
    window.dispatchEvent(new KeyboardEvent('keydown', { code, key: code, bubbles: true }));
    draw(scene, camera, 1);
    window.dispatchEvent(new KeyboardEvent('keyup', { code, key: code, bubbles: true }));
    draw(scene, camera, 1);
  };

  for (let i = 0; i < 20; i++) await frames(() => (draw(first, cameraOf(west), 1), false));
  check('both copies start with the default finish',
    white(at(draw(first, cameraOf(west)), cameraOf(west), top(WEST))) && white(at(draw(first, cameraOf(east)), cameraOf(east), top(EAST))), {});

  // Needs a page of its own (mode 'plain'): a sandboxed frame gives no DOM focus without a user's gesture.
  canvas.focus();
  menu.open();
  draw(first, cameraOf(west));
  key(first, cameraOf(west), 'ArrowRight');
  const picked = at(draw(first, cameraOf(west)), cameraOf(west), top(WEST));
  const other = at(draw(first, cameraOf(east)), cameraOf(east), top(EAST));
  check('the menu changes the finish of one door only', menu.value('finish') === 1 && red(picked) && white(other),
    { west: text(picked), east: text(other) });

  const beforeSave = draw(first, cameraOf(west));
  const saved = snapshotToJson(saveScene(first, { cameras: { west: cameraOf(west), east: cameraOf(east) }, assets: { door: bytes } }));
  first.destroy();
  const restored = await restoreScene(engine, saved, { resolve: () => ({ content: content(), assets: { door: bytes } }) });
  const scene = restored.scene, eye = restored.cameras.west;
  const westDoor = scene.findByName('west')!.children.find(n => n.name === 'door')!.object as ModelInstance;
  doorOfMenu = westDoor;
  const reloaded = draw(scene, eye);
  const changed = diffImages(beforeSave, reloaded, W, 2);
  check('save and load give the same picture and finish', changed.pixels === 0 && activeVariant(westDoor) === 'red',
    { pixels: changed.pixels, variant: String(activeVariant(westDoor)) });

  const lamps = (): number => scene.findByName('west')!.children.filter(n => n.name === 'lamp' && n.alive).length;
  const lit = at(reloaded, eye, floorAt(WEST));
  scene.findByName('east')!.remove();
  const after = draw(scene, eye);
  const gone = at(draw(scene, restored.cameras.east ?? eye), restored.cameras.east ?? eye, top(EAST));
  draw(scene, eye);
  check('the other room is gone', scene.findByName('east') === null && scene.findByTag({ any: ['door'] }).length === 1 && !white(gone),
    { doors: scene.findByTag({ any: ['door'] }).length, pixel: text(gone) });
  const kept = at(after, eye, top(WEST)), floor = at(after, eye, floorAt(WEST));
  check('the surviving door keeps its finish', red(kept) && activeVariant(westDoor) === 'red', { pixel: text(kept) });
  check('the surviving camera draws the same picture', diffImages(reloaded, after, W, 2).pixels === 0, diffImages(reloaded, after, W, 2));
  // Without its lamp the floor under it is darker: the lamp that is left is the one that lights it.
  const lamp = scene.findByName('west')!.children.find(n => n.name === 'lamp')!;
  lamp.visible = false;
  const dark = at(draw(scene, eye), eye, floorAt(WEST));
  lamp.visible = true;
  check('the surviving lamp still lights its room', lamps() === 1 && floor[0] === lit[0] && floor[0] - dark[0] > 15,
    { lit: text(floor), without: text(dark) });

  // Focus: the menu was open through the save, the load and the removal.
  window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyE', key: 'e', bubbles: true }));
  draw(scene, eye, 1);
  check('the menu keeps the input focus on its item', menu.isOpen && menu.focused === 'finish' && !walk.held && document.activeElement === canvas,
    { focused: menu.focused, walk: walk.held, element: document.activeElement?.tagName ?? '' });
  key(scene, eye, 'ArrowRight');
  check('the menu still drives the surviving door', activeVariant(westDoor) === 'holes', { variant: String(activeVariant(westDoor)) });
  menu.close();
  window.dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyE', key: 'e', bubbles: true }));
  draw(scene, eye, 1);
  window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyE', key: 'e', bubbles: true }));
  draw(scene, eye, 1);
  check('gameplay has the input back after the menu closes', walk.held, {});
  window.dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyE', key: 'e', bubbles: true }));
  check('no GPU error and no late compile', errors === 0 && engine.stats.lateCompiles === 0,
    { gpuErrors: errors, lateCompiles: engine.stats.lateCompiles });

  menu.open();
  draw(scene, eye);
  finishChecks();
  await frames(() => (draw(scene, eye, 1), harness.frame++, true));
}

run().catch(error => fail(String(error?.stack ?? error)));
