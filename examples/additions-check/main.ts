// The five PlayCanvas additions together (plan 0.9.0, integrate and qualify): geometry shared on GLB import, tags,
// blending locomotion from two input axes, menus that lay themselves out and localised text. The tagged door is found and
// walked to diagonally, the language changes while the menu is open and the new layout is checked, and the same
// imported copy is picked before and after a reload. ?backend=webgl2 runs WebGL 2.

import { compileGraph, createAnimWorld, createClip, createSkeleton, type AnimClip } from '../../src/anim/index.ts';
import { buildMesh } from '../../src/asset/geometry.ts';
import { openPack, type PackContent } from '../../src/asset/pack-reader.ts';
import {
  addAuthoredModel, createEngine, createMeshHit, lookAt, type Camera, type Scene, type SceneContent,
} from '../../src/index.ts';
import { createActionMap, createInput } from '../../src/input/index.ts';
import { restoreScene, saveScene, snapshotToJson } from '../../src/snapshot/index.ts';
import { createLocale, type LayoutBox } from '../../src/ui/index.ts';
import { check, checks, fail, finishChecks, frames, harness, readCanvas } from '../lifecycle/harness.ts';
import { boxQuads } from '../support/door/glb.ts';
import { createOverlay } from '../support/door/menu.ts';
import { doorContent, doorPack, HINGE, NODE, POSTS } from '../support/door/scene.ts';
import { pixel, project, text } from '../support/door/view.ts';

const BACKEND = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const W = 640, H = 360;
const START = [-1.5, 1.5] as const;

const skeleton = createSkeleton({
  names: ['root'], parents: [-1], restTranslation: [0, 0, 0], restRotation: [0, 0, 0, 1], restScale: [1, 1, 1],
});

/** A one second clip whose root travels (vx, 0, vz) metres. */
function travel(name: string, vx: number, vz: number): AnimClip {
  return createClip(skeleton, {
    name, skeleton: 0, duration: 1,
    trackKeyCount: Uint32Array.of(2), trackFirstTime: Uint32Array.of(0),
    channelJoint: Uint16Array.of(0), channelPath: Uint8Array.of(0), channelInterpolation: Uint8Array.of(1),
    channelTrack: Uint32Array.of(0), channelFirstValue: Uint32Array.of(2),
    data: Float32Array.of(0, 1, 0, 0, 0, vx, 0, vz),
  });
}

/** The door scene's content and a walker: a box skinned to the one joint its clips move. */
function content(pack: PackContent): SceneContent {
  const { content } = doorContent(pack, false);
  const q = boxQuads([-0.15, 0, -0.15], [0.15, 1.5, 0.15]), count = q.positions.length / 3;
  const materials = [...content.materials!, { name: 'walker', color: [0.1, 0.2, 0.9], roughness: 0.8 }];
  const walker = buildMesh({
    name: 'walker', ...q, material: materials.length - 1,
    joints: new Uint8Array(count * 4), weights: Float32Array.from({ length: count * 4 }, (_, i) => i % 4 === 0 ? 1 : 0),
  });
  return { ...content, materials, meshes: [...content.meshes, walker] };
}

async function run(): Promise<void> {
  harness.stats.checks = checks;
  const bytes = await doorPack(true), baked = await doorPack(false);
  const pack = await (await openPack(bytes)).content();
  const posts = (p: PackContent): number => p.meshes.reduce((sum, m) => sum + m.vertices.length, 0);
  const expanded = await (await openPack(baked)).content();
  check('the imported copies share their geometry', posts(pack) < posts(expanded), { shared: posts(pack), expanded: posts(expanded) });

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
  const camera = engine.createCamera();
  lookAt(camera, 0, 3.2, 5, 0, 0.6, 0);
  const scene = await engine.createScene(content(pack), { groups: true, maxLights: 4 });
  const model = addAuthoredModel(scene, pack, 'door');
  // The tag the file gives the hinge becomes the tag the game searches for.
  const tag = pack.models.get('door')!.authored!.nodes.find(n => n.source === NODE.hinge)!.extras!.tag as string;
  const hinge = scene.createGroup({ name: 'hinge', position: HINGE });
  hinge.add(model.node(NODE.hinge)).tags.add(tag);

  const input = createInput({ element: canvas, focusOnPointerDown: false });
  const actions = createActionMap(input);
  const gameplay = actions.context('gameplay');
  const forward = actions.action('forward', { context: gameplay, bindings: ['KeyW'] });
  const right = actions.action('right', { context: gameplay, bindings: ['KeyD'] });
  const locale = createLocale({
    catalogues: {
      en: { resume: 'Play and carry on from the last save', language: 'Language', doors: { one: '{count} door', other: '{count} doors' } },
      pl: { resume: 'Graj', language: 'Język', doors: { one: '{count} drzwi', few: '{count} drzwi', many: '{count} drzwi', other: '{count} drzwi' } },
    },
    locale: 'pl',
  });
  const tags = ['pl', 'en'];
  const overlay = await createOverlay(game, BACKEND, actions, [
    { kind: 'button', id: 'resume', label: { key: 'resume' }, onPress: () => overlay.menu.close() },
    { kind: 'choice', id: 'language', label: { key: 'language' }, options: ['Polski', 'English'], onChange: i => locale.set(tags[i]) },
  ], locale, W, H);
  const menu = overlay.menu;

  // The walker: clips on the plane of the two input axes, its travel taken from them.
  const graph = compileGraph({
    params: { x: 'float', y: 'float' },
    rootMotion: { joint: 'root' },
    layers: [{ states: { move: { motion: { blend2d: ['x', 'y'], points: [
      { at: [0, 0], motion: 'idle' }, { at: [0, 1], motion: 'forward' }, { at: [1, 0], motion: 'right' },
      { at: [0, -1], motion: 'back' }, { at: [-1, 0], motion: 'left' },
    ] } } } }],
  }, skeleton, [travel('idle', 0, 0), travel('forward', 0, -1), travel('right', 1, 0), travel('back', 0, 1), travel('left', -1, 0)]);
  const world = createAnimWorld();
  const actor = world.add(skeleton, { graph, sink: scene });
  const body = scene.add('walker', { position: [START[0], 0, START[1]], jointOffset: actor.jointOffset });
  const x = graph.param('x'), y = graph.param('y'), step = new Float32Array(3);
  const at = [START[0], START[1]];

  let now = 0, errors = 0;
  const draw = (target: Scene, eye: Camera, update?: () => void): Uint8ClampedArray => {
    input.beginFrame(now += 1000 / 60);
    menu.update();
    update?.();
    engine.frame(target, eye, now);
    const shot = readCanvas(canvas);
    overlay.render();
    errors = Math.max(errors, engine.stats.gpuErrors);
    return shot;
  };
  const move = (): void => {
    const h = right.held ? 1 : 0, v = forward.held ? 1 : 0, length = Math.hypot(h, v) || 1;
    world.setParam(actor, x, h / length);
    world.setParam(actor, y, v / length);
    world.update(1 / 60);
    world.rootMotionWorld(actor, step);
    at[0] += step[0];
    at[1] += step[2];
    body.position.set(at[0], 0, at[1]);
  };
  const press = (code: string, down: boolean): void => {
    window.dispatchEvent(new KeyboardEvent(down ? 'keydown' : 'keyup', { code, key: code, bubbles: true }));
  };
  for (let i = 0; i < 20; i++) await frames(() => (draw(scene, camera, move), false));

  const found = scene.findByTag({ any: ['door'] });
  check('the tagged door is found by its tag', found.length === 1 && found[0] === hinge.children[0], { found: found.length, tag });

  press('KeyW', true);
  press('KeyD', true);
  // Until the walker reaches the doorway, three seconds at most.
  let walked = 0;
  for (; walked < 300 && at[1] > 0.35; walked++) draw(scene, camera, move);
  const weights: Record<string, number> = {};
  const layer = actor.graph!.layers[0];
  for (let i = 0; i < layer.count; i++) {
    const name = graph.leaves[layer.leaf[i]].clip.name;
    weights[name] = (weights[name] ?? 0) + layer.w[i];
  }
  press('KeyW', false);
  press('KeyD', false);
  draw(scene, camera, move);
  check('a unit diagonal weighs forward and right the same',
    Math.abs((weights.forward ?? 0) - 0.5) < 1e-3 && Math.abs((weights.right ?? 0) - 0.5) < 1e-3, weights);
  // 1 m/s forward and 1 m/s right at half weight each: the walker covers 0.5 m on each axis in a second.
  const expected = START[0] + walked / 120;
  check('the walker goes diagonally to the door', walked < 300 && Math.abs(at[0] - expected) < 0.02 && Math.abs(at[0] + at[1]) < 0.02 &&
    Math.hypot(at[0], at[1]) < 0.6, { x: +at[0].toFixed(3), z: +at[1].toFixed(3), expectedX: +expected.toFixed(3), frames: walked });
  const shot = draw(scene, camera, move), drawn = pixel(shot, W, project(camera, [at[0], 0.8, at[1] + 0.15], W, H));
  check('the walker is drawn where it walked', drawn[2] > 60 && drawn[2] > 2 * drawn[0], { pixel: text(drawn) });

  const separate = (a: LayoutBox, b: LayoutBox): boolean => a.y + a.height <= b.y || b.y + b.height <= a.y;
  const centred = (): boolean => ['resume', 'language'].every(id => Math.abs(menu.box(id).x * 2 + menu.box(id).width - W) < 1);
  menu.open();
  draw(scene, camera, move);
  press('ArrowDown', true);
  draw(scene, camera, move);
  press('ArrowDown', false);
  draw(scene, camera, move);
  const narrow = menu.box('resume').width, polish = menu.text('resume');
  press('ArrowRight', true);
  draw(scene, camera, move);
  press('ArrowRight', false);
  draw(scene, camera, move);
  const wide = menu.box('resume').width;
  check('the language changes while the menu is open', locale.locale === 'en' && menu.isOpen && menu.focused === 'language' &&
    polish === 'Graj' && menu.text('resume') === 'Play and carry on from the last save', { locale: locale.locale, text: menu.text('resume') });
  check('the new layout holds the longer label: wider, centred, rows apart, same focus',
    wide > narrow && centred() && separate(menu.box('resume'), menu.box('language')), { narrow, wide });
  check('English and Polish plural forms', locale.t('doors', { count: 1 }) === '1 door' && locale.t('doors', { count: 2 }) === '2 doors',
    { one: locale.t('doors', { count: 1 }), two: locale.t('doors', { count: 2 }) });
  menu.close();

  const hit = createMeshHit(), post = POSTS[3];
  const pickPost = (of: Scene): string => of.pick([post[0], 3, post[2], 0, -1, 0], hit) ? `${hit.sourceNode}:${hit.sourceInstance}` : 'miss';
  const before = pickPost(scene);
  world.remove(actor);
  body.remove();
  const saved = snapshotToJson(saveScene(scene, { assets: { door: bytes }, placements: { door: model }, cameras: { main: camera } }));
  scene.destroy();
  const restored = await restoreScene(engine, saved, { resolve: () => ({ content: content(pack), pack, assets: { door: bytes } }) });
  const eye = restored.cameras.main;
  draw(restored.scene, eye);
  const after = pickPost(restored.scene);
  check('the same imported copy is picked before and after a reload', before === `${NODE.posts}:3` && after === before, { before, after });
  check('the tagged door is still found after the reload', restored.scene.findByTag({ any: ['door'] }).length === 1, {});
  check('no GPU error and no late compile', errors === 0 && engine.stats.lateCompiles === 0,
    { gpuErrors: errors, lateCompiles: engine.stats.lateCompiles });

  menu.open();
  draw(restored.scene, eye);
  finishChecks();
  await frames(() => (draw(restored.scene, eye), harness.frame++, true));
}

run().catch(error => fail(String(error?.stack ?? error)));
