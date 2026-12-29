// zorzajs/shadow-slots on both backends: a point light's shadow views handed to another. The receiver sits inside a
// fixture and declares its own shadow.near, so a move that kept the giver's near plane would put the floor in the
// fixture's shadow. Every picture after a move is compared, byte for byte, with a scene that loaded the receiver as the
// caster: nothing of the giver's depth may show. Also the strength, on surfaces, in a light hook and in a volume, an
// editable scene, and a prepared list of two views, one looking from the far side.
//   node tools/build.ts && node tools/shot.ts --page examples/shadow-slots-check/index.html [--url-params backend=webgl2]
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { box } from '../../src/asset/primitives.ts';
import { createEngine, type LightDesc, type Scene, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import { hasShadow, moveShadow, setShadowStrength } from '../../src/scene/shadow-slots.ts';
import { check, checks, diffImages, fail, finishChecks, harness, meanLuma, readCanvas } from '../lifecycle/harness.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const W = 320, H = 200;
type Pixels = Uint8ClampedArray;

const geometry = (name: string, g: ReturnType<typeof box>) => buildMesh({ name, positions: g.positions, indices: g.indices, normals: g.normals });

/** Which of the two lamps is declared to cast; 'none': neither. */
type Caster = 'a' | 'b' | 'none';

function content(caster: Caster, { nearB = 0.45, hook = false } = {}): SceneContent {
  const lamp = (name: 'a' | 'b', x: number, near?: number): LightDesc => ({
    kind: 'point', name, position: [x, 2.5, 0], range: 9, intensity: 14, castShadows: caster === name,
    ...(near === undefined ? {} : { shadow: { near } }),
  });
  // The fixture: four thin slats 0.3 m around lamp b, inside its near plane and in view of nothing else.
  const slats = [[0.3, 0, 0], [-0.3, 0, 0], [0, 0, 0.3], [0, 0, -0.3]].map(([x, y, z]) => ({
    mesh: 2, materials: [0], position: [3 + x, 2.3 + y, z], scale: x !== 0 ? [0.05, 1, 6] : [6, 1, 0.05],
  }));
  return {
    meshes: [geometry('floor', box(20, 0.2, 14)), geometry('post', box(0.4, 1.4, 0.4)), geometry('slat', box(0.1, 0.1, 0.1))],
    materials: [{ name: 'm', color: [0.8, 0.8, 0.8], roughness: 1 }, { name: 'floor', color: [0.8, 0.8, 0.8], roughness: 1, ...(hook ? { hook: 'term' } : {}) }],
    lights: [lamp('a', -3), lamp('b', 3, nearB)],
    statics: [
      { mesh: 0, materials: [1], position: [0, -0.1, 0] },
      ...[-4.2, -1.8, 1.8, 4.2].map(x => ({ mesh: 1, materials: [0], position: [x, 0.7, 0.6] })),
      ...slats,
    ],
  };
}

const HOOK = { name: 'term', castShadows: true, wgsl: 'fn light(s: SurfaceHookIn, l: LightHookIn) -> vec3f { return vec3f(0.3 * l.shadow); }' };
const VOLUME = {
  size: { width: 4, height: 4, depth: 4 }, density: new Uint8Array(64).fill(255), position: [0, 1.4, 0], halfSize: [7, 1.4, 4],
  medium: { scattering: [1, 1, 1], extinction: 0.08 }, localLights: true, localLightSteps: 48, localLightShadows: true,
} as const;

async function main(): Promise<void> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'high', backend, fixedDt: 1 / 60 });
  if (engine.backend !== backend) throw new Error(`asked for ${backend}, got ${engine.backend}`);
  Object.assign(engine.post, { dither: 0, grain: 0, bloom: 0, vignette: 0, sharpen: 0, autoExposure: false, taa: false });
  const camera = engine.createCamera({ position: [0, 9, 9], target: [0, 0, 0], fovY: 0.8 });
  const other = engine.createCamera({ position: [0, 6, -10], target: [0, 0, 0], fovY: 0.8 });
  let now = 0, errors = 0;
  const draw = (scene: Scene): Pixels => {
    engine.frame(scene, camera, now += 1000 / 60);
    errors += engine.stats.gpuErrors;
    return readCanvas(canvas);
  };
  const open = async (c: SceneContent, options: SceneOptions = {}): Promise<Scene> => {
    const scene = await engine.createScene(c, { ambient: { intensity: 0.05 }, ...options });
    scene.envIntensity = 0;
    return scene;
  };
  /** The second frame of a fresh scene, after `change`. */
  const picture = async (c: SceneContent, options: SceneOptions = {}, change: (scene: Scene) => void = () => {}): Promise<Pixels> => {
    const scene = await open(c, options);
    change(scene);
    draw(scene);
    const pixels = draw(scene);
    scene.destroy();
    return pixels;
  };
  const same = (a: Pixels, b: Pixels): number => diffImages(a, b, W).pixels;
  const luma = (p: Pixels): number => meanLuma(p, W, 0, 0, W, H);

  const heldByA = await picture(content('a')), heldByB = await picture(content('b')), none = await picture(content('none'));
  const wrongNear = await picture(content('b', { nearB: 0.05 }));
  check('each lamp casts its own shadows', same(heldByA, none) > 200 && same(heldByB, none) > 200, { a: same(heldByA, none), b: same(heldByB, none) });
  check('the fixture would shadow the floor with the giver\'s near plane', same(wrongNear, heldByB) > 2000, { pixels: same(wrongNear, heldByB) });

  // The move, against the scene that loaded b as the caster.
  const scene = await open(content('a'));
  const { a, b } = scene.lights;
  draw(scene);
  const before = draw(scene);
  const asked = [hasShadow(scene, a), hasShadow(scene, b)];
  moveShadow(scene, a, b);
  check('hasShadow follows the move', asked[0] && !asked[1] && !hasShadow(scene, a) && hasShadow(scene, b), { asked: asked.join() });
  const first = draw(scene), views = engine.stats.shadowViewsUpdated;
  check('the first frame after the move is the scene that loaded b as the caster', same(first, heldByB) === 0, { pixels: same(first, heldByB), views });
  check('the moved views are drawn in that frame', views === 6, { views });
  check('and the next frame stays so, with nothing left to draw', same(draw(scene), heldByB) === 0 && engine.stats.shadowViewsUpdated === 0, { views: engine.stats.shadowViewsUpdated });
  moveShadow(scene, b, a);
  const back = draw(scene);
  check('moving back gives the first picture', same(back, before) === 0, { pixels: same(back, before) });

  // Strength.
  setShadowStrength(scene, a, 1);
  check('strength 1 is the picture without it', same(draw(scene), before) === 0, {});
  setShadowStrength(scene, a, 0);
  const faded = draw(scene);
  check('strength 0 is the picture with no caster', same(faded, none) === 0, { pixels: same(faded, none) });
  setShadowStrength(scene, a, 0.5);
  const half = draw(scene);
  check('strength 0.5 lies between', luma(half) > luma(before) && luma(half) < luma(faded), { full: +luma(before).toFixed(3), half: +luma(half).toFixed(3), none: +luma(faded).toFixed(3) });
  setShadowStrength(scene, a, 0);
  moveShadow(scene, a, b);
  const arrived = draw(scene);
  check('a move at strength 0 shows no shadow', same(arrived, none) === 0, { pixels: same(arrived, none) });
  a.set({ intensity: a.intensity });
  b.set({ intensity: b.intensity });
  check('light.set keeps the strength', same(draw(scene), none) === 0, {});
  setShadowStrength(scene, b, 1);
  check('raised, the new holder has its shadow', same(draw(scene), heldByB) === 0, {});
  b.remove();
  draw(scene);
  const waiting = !hasShadow(scene, a) && !hasShadow(scene, b);
  moveShadow(scene, b, a);
  const handed = draw(scene);
  scene.destroy();
  const alone = await picture(content('a'), {}, (fresh) => { fresh.lights.b.remove(); });
  check('a removed holder keeps its views until they are moved to another lamp', waiting && same(handed, alone) === 0, { waiting, pixels: same(handed, alone) });

  // Light.set on the holder, against a scene that had the value from the start.
  const set = async (nearB: number, shadow: { near?: number; normalBias?: number; depthBias?: number }): Promise<Pixels> => {
    const scene = await open(content('b', { nearB }));
    draw(scene);
    draw(scene);
    scene.lights.b.set({ shadow });
    const pixels = draw(scene);
    scene.destroy();
    return pixels;
  };
  const neared = await set(0.05, { near: 0.45 });
  check('a new near plane set on the holder is there in the next frame', same(neared, heldByB) === 0, { pixels: same(neared, heldByB) });
  const biased = content('b');
  const lamps = biased.lights as LightDesc[];
  lamps[1] = { ...lamps[1], shadow: { near: 0.45, depthBias: 12, normalBias: 12 } } as LightDesc;
  const fromStart = await picture(biased), after = await set(0.45, { depthBias: 12, normalBias: 12 });
  check('and new biases too', same(after, fromStart) === 0 && same(fromStart, heldByB) > 0, { pixels: same(after, fromStart), changedByTheBiases: same(fromStart, heldByB) });
  const sunlit = (shadow: { depthBias?: number; normalBias?: number }): SceneContent => ({
    ...content('none'),
    lights: [{ kind: 'directional', name: 'sun', direction: [-0.5, -1, -0.3], intensity: 2, castShadows: true, shadow }],
  });
  const sunFrom = await picture(sunlit({ depthBias: 40, normalBias: 40 })), sunPlain = await picture(sunlit({}));
  const sunScene = await open(sunlit({}));
  draw(sunScene);
  draw(sunScene);
  sunScene.lights.sun.set({ shadow: { depthBias: 40, normalBias: 40 } });
  const sunAfter = draw(sunScene);
  sunScene.destroy();
  check('a sun takes new biases in the next frame', same(sunAfter, sunFrom) === 0 && same(sunFrom, sunPlain) > 0, { pixels: same(sunAfter, sunFrom), changedByTheBiases: same(sunFrom, sunPlain) });

  // A light hook's l.shadow.
  const hooked: SceneOptions = { hooks: [HOOK] };
  const shadow = await picture(content('a', { hook: true }), hooked), lit = await picture(content('none', { hook: true }), hooked);
  const soft = await picture(content('a', { hook: true }), hooked, s => setShadowStrength(s, s.lights.a, 0));
  const movedHook = await picture(content('a', { hook: true }), hooked, s => moveShadow(s, s.lights.a, s.lights.b));
  const heldHook = await picture(content('b', { hook: true }), hooked);
  check('a light hook sees the strength in l.shadow', same(shadow, lit) > 200 && same(soft, lit) === 0, { shadowed: same(shadow, lit), faded: same(soft, lit) });
  check('a light hook sees the moved shadow', same(movedHook, heldHook) === 0, { pixels: same(movedHook, heldHook) });

  // A volume.
  const haze: SceneOptions = { volumes: [VOLUME] };
  const cut = await picture(content('a'), haze), open0 = await picture(content('none'), haze);
  const clear = await picture(content('a'), haze, s => setShadowStrength(s, s.lights.a, 0));
  const movedHaze = await picture(content('a'), haze, s => moveShadow(s, s.lights.a, s.lights.b));
  const heldHaze = await picture(content('b'), haze);
  check('the volume follows the strength', same(cut, open0) > 500 && same(clear, open0) === 0, { shadowed: same(cut, open0), faded: same(clear, open0) });
  check('the volume follows a move', same(movedHaze, heldHaze) === 0, { pixels: same(movedHaze, heldHaze) });

  // An editable scene: an edit committed after a move.
  const edited = async (caster: Caster, move: boolean): Promise<{ pixels: Pixels; holder: boolean }> => {
    const scene = await open(content(caster), { editable: true });
    draw(scene);
    if (move) moveShadow(scene, scene.lights.a, scene.lights.b);
    draw(scene);
    const edit = scene.edit();
    edit.addStatics([{ mesh: 1, materials: [0], position: [3, 0.7, -1.5] }]);
    const done = edit.commit();
    let settled = false;
    void done.then(() => { settled = true; });
    for (let f = 0; f < 600 && !settled; f++) { draw(scene); await new Promise(requestAnimationFrame); }
    await done;
    draw(scene);
    const result = { pixels: draw(scene), holder: hasShadow(scene, scene.lights.b) };
    scene.destroy();
    return result;
  };
  const afterEdit = await edited('a', true), loaded = await edited('b', false);
  check('an edit committed after a move keeps the moved slot', afterEdit.holder && same(afterEdit.pixels, loaded.pixels) === 0 && same(loaded.pixels, heldByB) > 50,
    { pixels: same(afterEdit.pixels, loaded.pixels), changedByTheEdit: same(loaded.pixels, heldByB) });

  // A prepared list of two views.
  const views2 = async (caster: Caster, move: boolean): Promise<Pixels> => {
    const scene = await open(content(caster));
    const list = await engine.prepareViews(scene, [{ camera, rect: { x: 0, y: 0, width: W / 2, height: H } }, { camera: other, rect: { x: W / 2, y: 0, width: W / 2, height: H } }]);
    engine.frameViews(scene, list, now += 1000 / 60);
    if (move) moveShadow(scene, scene.lights.a, scene.lights.b);
    engine.frameViews(scene, list, now += 1000 / 60);
    errors += engine.stats.gpuErrors;
    const pixels = readCanvas(canvas);
    list.release();
    scene.destroy();
    return pixels;
  };
  const movedViews = await views2('a', true), heldViews = await views2('b', false), bareViews = await views2('none', false);
  const half2 = (p: Pixels, q: Pixels, x0: number): number => {
    let n = 0;
    for (let y = 0; y < H; y++) for (let x = x0; x < x0 + W / 2; x++) if (p[(y * W + x) * 4] !== q[(y * W + x) * 4]) n++;
    return n;
  };
  check('both views of a list show the moved shadow in the first frame', same(movedViews, heldViews) === 0 && half2(heldViews, bareViews, 0) > 100 && half2(heldViews, bareViews, W / 2) > 100,
    { pixels: same(movedViews, heldViews), shadowLeft: half2(heldViews, bareViews, 0), shadowRight: half2(heldViews, bareViews, W / 2) });

  check('no GPU errors', errors === 0, { errors });
  engine.destroy();

  harness.stats.measured = checks.map(c => [c.name, c.measured]);
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  tick();
}

main().catch(error => { fail(error instanceof Error ? `${error.message}\n${error.stack}` : String(error)); });
