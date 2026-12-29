// Decals (zorzajs/decals) on a GPU, read back. The expected pixels are twins: a surface under a decal must show what the
// same surface built with the decal's values shows, lit the same way. An orthographic camera looks down -Z at a wall:
// one metre is 50 pixels, and the world's origin is the middle of the canvas.
// node tools/build.ts && node tools/gpu-pass.ts --only decals-check
// With ?cost=1 the page times 0, 8 and 256 decals instead (cost.ts).
import { createEngine, lookAt, type Camera, type Engine, type MaterialDesc, type SceneContent, type TextureDesc, type TexturePixels } from '../../src/index.ts';
import { createDecals, type DecalMaterialDesc, type DecalPixels } from '../../src/decals/index.ts';
import { buildMesh } from '../../src/asset/geometry.ts';
import { check, diffImages, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';
import { measureCost } from './cost.ts';
import { checkOthers } from './others.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const SIZE = 200;
const canvas = document.createElement('canvas');

const quad = (name: string, corners: readonly number[], material = 0) =>
  buildMesh({ name, positions: [...corners], uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3], material });
const facing = (name: string, x0: number, y0: number, x1: number, y1: number, z: number) =>
  quad(name, [x0, y0, z, x1, y0, z, x1, y1, z, x0, y1, z]);
const WALL = facing('wall', -2, -2, 2, 2, 0);

const solid = (rgba: readonly number[], size = 16): DecalPixels => ({
  width: size, height: size, data: Uint8Array.from({ length: size * size * 4 }, (_, i) => rgba[i & 3]),
});
const sun = { kind: 'directional' as const, direction: [-0.4, -0.5, -0.75] as const, intensity: 2.5 };

/** One wall of one material, lit by the sun. */
const room = (material: Omit<MaterialDesc, 'name'>, textures: TextureDesc[] = []): SceneContent =>
  ({ meshes: [WALL], materials: [{ name: 'wall', ...material }], textures, statics: [{ mesh: 0 }], lights: [sun] });

const TILT = [176, 150, 240, 255];
const MARKS: readonly DecalMaterialDesc[] = [
  { name: 'red', color: [1, 0, 0, 1] },
  { name: 'metal', color: [1, 0.5, 0, 1], roughness: 0.35, metallic: 1 },
  { name: 'flat', normalMap: solid([128, 128, 255, 255]) },
  { name: 'tilt', normalMap: solid(TILT) },
  { name: 'gloss', ormMap: solid([255, Math.round(0.05 * 255), 0, 255]) },
  { name: 'glow', color: [0, 0, 0, 1], emissive: [0, 0.5, 0] },
  // A green square with a clear rim, a quarter of the side each.
  { name: 'square', map: { width: 16, height: 16, data: Uint8Array.from({ length: 1024 }, (_, i) => {
    const x = (i >> 2) % 16, y = i >> 6, inside = x >= 4 && x < 12 && y >= 4 && y < 12;
    return [0, 255, 0, inside ? 255 : 0][i & 3];
  }) } },
];

const at = (p: Uint8ClampedArray, x: number, y: number): number[] => {
  const px = Math.round(SIZE / 2 + x * 50), py = Math.round(SIZE / 2 - y * 50), o = (py * SIZE + px) * 4;
  return [p[o], p[o + 1], p[o + 2]];
};
const near = (a: readonly number[], b: readonly number[], tolerance = 2): boolean => a.every((v, i) => Math.abs(v - b[i]) <= tolerance);
const srgb = (x: number): number => Math.round(255 * (x < 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055));
const show = (...pixels: number[][]): string => pixels.map((p) => p.join()).join(' | ');

async function run(engine: Engine): Promise<void> {
  const camera: Camera = engine.createCamera({ projection: 'orthographic', height: 4 });
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  let time = 0;
  const draw = (scene: Parameters<Engine['frame']>[0]): Uint8ClampedArray => {
    engine.frame(scene, camera, time += 16);
    return readCanvas(canvas);
  };
  const clean = (): boolean => engine.stats.gpuErrors === 0 && engine.stats.lateCompiles === 0;
  const front = { position: [0, 0, 0], normal: [0, 0, 1], size: [1, 1, 0.5] };

  // An unlit wall shows the decal's colour exactly, inside the box and nowhere else.
  const plain = await engine.createScene(room({ unlit: true, color: [0, 0, 1] }));
  const bare = draw(plain);
  const marks = await createDecals(plain, { materials: MARKS, textureSize: 16, max: 8 });
  let p = draw(plain);
  check('an empty pool changes nothing', diffImages(bare, p, SIZE).pixels === 0 && clean(), { ...diffImages(bare, p, SIZE) });
  const red = marks.add({ material: 'red', ...front });
  p = draw(plain);
  const d = diffImages(bare, p, SIZE);
  check('the box paints its 50 × 50 pixels', d.pixels === 2500 && near(at(p, 0, 0), [255, 0, 0]) && near(at(p, 0.48, 0.48), [255, 0, 0])
    && near(at(p, 0.54, 0), [0, 0, 255]) && near(at(p, 0, -0.54), [0, 0, 255]) && clean(), { pixels: d.pixels, got: show(at(p, 0, 0), at(p, 0.54, 0)) });
  const square = marks.add({ material: 'square', ...front });
  p = draw(plain);
  check('a later decal lies over an earlier one, by its map\'s coverage', near(at(p, 0, 0), [0, 255, 0]) && near(at(p, 0.4, 0), [255, 0, 0]) && clean(),
    { got: show(at(p, 0, 0), at(p, 0.4, 0)) });
  square.remove();
  red.set({ opacity: 0.5 });
  p = draw(plain);
  check('half opacity mixes in linear light', near(at(p, 0, 0), [srgb(0.5), 0, srgb(0.5)]) && clean(), { got: show(at(p, 0, 0)) });
  red.set({ opacity: 1, position: [1, 1, 0] });
  p = draw(plain);
  check('a moved decal', near(at(p, 1, 1), [255, 0, 0]) && near(at(p, 0, 0), [0, 0, 255]) && clean(), { got: show(at(p, 1, 1), at(p, 0, 0)) });
  red.set({ position: [0, 0, 0], angleFade: [0.1, 0.2], normal: [1, 0, 1] });
  p = draw(plain);
  check('a box 45° off the surface fades out past its angle', diffImages(bare, p, SIZE).pixels === 0 && clean(), { ...diffImages(bare, p, SIZE) });
  red.set({ normal: [0, 0, 1], angleFade: [0.9, 1.3] });
  // Four frames of the fixed step: half way after two.
  red.fadeOut(4 / 60);
  draw(plain);
  p = draw(plain);
  p = draw(plain);
  const half = at(p, 0, 0);
  for (let i = 0; i < 4; i++) p = draw(plain);
  check('fadeOut', near(half, [srgb(0.5), 0, srgb(0.5)], 3) && !red.alive && diffImages(bare, p, SIZE).pixels === 0 && clean(),
    { half: half.join(), alive: red.alive });
  for (let i = 0; i < 12; i++) marks.add({ material: 'red', position: [-1.75 + (i % 8) * 0.5, i < 8 ? 1 : 0, 0], normal: [0, 0, 1], size: [0.25, 0.25, 0.5] });
  p = draw(plain);
  check('a full pool drops its oldest', marks.count === 8 && near(at(p, -1.75, 1), [0, 0, 255]) && near(at(p, 1.75, 1), [255, 0, 0])
    && near(at(p, -0.25, 0), [255, 0, 0]) && clean(), { count: marks.count, got: show(at(p, -1.75, 1), at(p, 1.75, 1)) });
  plain.destroy();

  // Lit like the surface under it: the decal's factors on a grey wall against a wall of those factors.
  const twin = async (material: Omit<MaterialDesc, 'name'>, textures: TextureDesc[] = []): Promise<number[]> => {
    const scene = await engine.createScene(room(material, textures));
    const out = at(draw(scene), 0, 0);
    scene.destroy();
    return out;
  };
  const grey = { color: [0.5, 0.5, 0.5] as const, roughness: 0.6 };
  const lit = await engine.createScene(room(grey));
  const without = draw(lit);
  const on = await createDecals(lit, { materials: MARKS, textureSize: 16, max: 8 });
  const one = (material: string): number[] => {
    on.clear();
    on.add({ material, ...front });
    return at(draw(lit), 0, 0);
  };
  const metal = one('metal'), metalTwin = await twin({ color: [1, 0.5, 0], roughness: 0.35, metallic: 1 });
  check('colour, roughness and metallic are lit as the wall\'s own', near(metal, metalTwin) && !near(metal, at(without, 0, 0), 8) && clean(),
    { got: metal.join(), twin: metalTwin.join() });
  one('flat');
  p = draw(lit);
  check('a flat normal map leaves the surface flat', diffImages(without, p, SIZE, 1).pixels === 0 && clean(), { ...diffImages(without, p, SIZE) });
  const tilted = one('tilt');
  const tiltTwin = await twin({ ...grey, normalTexture: 0 }, [{ name: 'n', usage: 'normal', image: solid(TILT, 4) as TexturePixels }]);
  check('a tilted normal map turns the light as the wall\'s own', near(tilted, tiltTwin, 3) && !near(tilted, at(without, 0, 0), 6) && clean(),
    { got: tilted.join(), twin: tiltTwin.join(), bare: at(without, 0, 0).join() });
  const gloss = one('gloss'), glossTwin = await twin({ ...grey, roughness: Math.round(0.05 * 255) / 255 });
  check('a low roughness survives the texture', near(gloss, glossTwin) && clean(), { got: gloss.join(), twin: glossTwin.join() });
  const glow = one('glow'), glowTwin = await twin({ color: [0, 0, 0], roughness: 0.6, emissive: [0, 0.5, 0] });
  check('emission is its own light', near(glow, glowTwin) && glow[1] > 180 && clean(), { got: glow.join(), twin: glowTwin.join() });
  lit.destroy();

  // Across an edge, over things that move and only where the light mask says. A step: a floor strip and a wall.
  const stepped = await engine.createScene({
    meshes: [facing('back', -2, 0, 2, 2, -0.5), quad('floor', [-2, 0, 0.5, 2, 0, 0.5, 2, 0, -0.5, -2, 0, -0.5]), facing('door', -0.4, -1.4, 0.4, -0.6, 0),
      facing('pane', -0.4, -0.4, 0.4, 0.4, 0.4)],
    materials: [{ name: 'blue', unlit: true, color: [0, 0, 1], doubleSided: true }], textures: [], statics: [{ mesh: 0 }, { mesh: 1 }], lights: [],
  }, { keepMergedSources: true });
  const stick = await createDecals(stepped, { materials: MARKS, textureSize: 16, max: 8 });
  // Seen a little from above, so the floor shows.
  lookAt(camera, 0, 3, 4, 0, 0, 0);
  const unmarked = draw(stepped);
  stick.add({ material: 'red', position: [0, 0, -0.5], normal: [0, 1, 1], size: [1, 1, 1] });
  p = draw(stepped);
  const project = (x: number, y: number, z: number): number[] => [x, y * 0.8 - z * 0.6];
  const onWall = project(0, 0.2, -0.5), onFloor = project(0, 0, -0.3);
  check('one box marks the floor and the wall across their edge', near(at(p, onWall[0], onWall[1]), [255, 0, 0])
    && near(at(p, onFloor[0], onFloor[1]), [255, 0, 0]) && diffImages(unmarked, p, SIZE).pixels > 500 && clean(),
    { got: show(at(p, onWall[0], onWall[1]), at(p, onFloor[0], onFloor[1])) });
  lookAt(camera, 0, 0, 5, 0, 0, 0);
  stick.clear();
  const door = stepped.add('door'), other = stepped.add('door', { lightMask: 2, position: [1.2, 0, 0] });
  draw(stepped);
  const hole = stick.add({ material: 'red', position: [0, -1, 0], normal: [0, 0, 1], size: [0.4, 0.4, 0.2], parent: door });
  stick.add({ material: 'red', position: [1.2, -1, 0], normal: [0, 0, 1], size: [0.4, 0.4, 0.2], lightMask: 1 });
  p = draw(stepped);
  check('a moving thing takes a decal, and lightMask keeps one off', near(at(p, 0, -1), [255, 0, 0]) && near(at(p, 1.2, -1), [0, 0, 255]) && clean(),
    { got: show(at(p, 0, -1), at(p, 1.2, -1)) });
  door.position.set(-1.2, 0, 0);
  p = draw(stepped);
  check('the decal rides its parent', near(at(p, -1.2, -1), [255, 0, 0]) && !near(at(p, 0, -1), [255, 0, 0]) && clean(),
    { got: show(at(p, -1.2, -1), at(p, 0, -1)) });
  door.visible = false;
  p = draw(stepped);
  const hidden = stick.count;
  door.visible = true;
  door.remove();
  other.remove();
  draw(stepped);
  check('hidden with its parent, gone with it', hidden === 2 && !hole.alive && stick.count === 1 && clean(), { hidden, count: stick.count });
  stepped.destroy();

  // A blended surface takes no decal: the box holds the pane and the wall behind it.
  const glazed = await engine.createScene({
    meshes: [WALL, facing('pane', -1, -1, 1, 1, 0.1)], textures: [], lights: [],
    materials: [{ name: 'wall', unlit: true, color: [0, 0, 1] }, { name: 'pane', unlit: true, color: [1, 1, 1], alpha: 0.5, alphaMode: 'blend' }],
    statics: [{ mesh: 0 }],
  }, { keepMergedSources: true });
  const behind = await createDecals(glazed, { materials: MARKS, textureSize: 16 });
  const pane = glazed.add('pane', { materials: [1] });
  behind.add({ material: 'red', position: [0, 0, 0], normal: [0, 0, 1], size: [1, 1, 1] });
  p = draw(glazed);
  check('a blended surface takes none', near(at(p, 0, 0), [255, srgb(0.5), srgb(0.5)], 6) && clean(), { got: show(at(p, 0, 0)) });
  pane.remove();
  glazed.destroy();

  await checkOthers(engine, camera, canvas, SIZE);
}

async function main(): Promise<void> {
  if (new URLSearchParams(location.search).has('cost')) {
    harness.stats.cost = JSON.stringify(await measureCost(backend));
    finishChecks();
    const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
    return;
  }
  canvas.width = SIZE; canvas.height = SIZE;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'medium', backend, fixedDt: 1 / 60, onError: fail });
  Object.assign(engine.post, { directOutput: false, autoExposure: false, toneMapper: 'none', dither: 0, vignette: 0, grain: 0, bloom: 0, sharpen: 0 });
  harness.stats.backend = engine.backend;
  await run(engine);
  engine.destroy();
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => { fail(e instanceof Error ? e.stack ?? e.message : String(e)); finishChecks(); });
