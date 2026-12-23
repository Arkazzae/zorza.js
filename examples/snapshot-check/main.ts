// GPU check of zorzajs/snapshot (src/snapshot/): a scene is built, edited at run time, saved to text and restored in a
// second engine on a canvas of its own. The cases:
//   edits       the edited picture differs from the picture of the content as loaded, so the comparison means something;
//   restored    the second engine draws the same picture, to the bit;
//   again       saving the restored scene gives the same text, byte for byte;
//   subtree     a group saved alone, removed from the running scene and added again draws the same picture;
//   changed     a snapshot whose asset bytes changed is refused and names the asset;
//   carried     a packed door and its lamp, moved by the group that holds them, are restored where they are;
//   released    the same after the node let go of the door, which linked again in the restored scene does not jump and
//               moves as the saved one does.
// ?backend=webgl2 runs every case on WebGL 2. Run with
//   node tools/build.ts && node tools/shot.ts --page examples/snapshot-check/index.html --frames 3 [--url-params backend=webgl2]

import { box } from '../../src/asset/primitives.ts';
import { addAuthoredModel } from '../../src/asset/authored-visibility.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Engine, type Scene, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import { buildPack, glbFromGltf } from '../../src/pack/index.ts';
import { lookAt, type Camera } from '../../src/scene-contract/camera.ts';
import { addSubtree, restoreScene, saveScene, snapshotToJson } from '../../src/snapshot/index.ts';
import { check, diffImages, finishChecks, readCanvas } from '../lifecycle/harness.ts';

const BACKEND = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const W = 400, H = 260;

const g = box(1, 1, 1);
const content = (): SceneContent => ({
  meshes: [
    buildMesh({ name: 'ground', positions: [-7, 0, -7, 7, 0, -7, 7, 0, 7, -7, 0, 7], indices: [0, 2, 1, 0, 3, 2] }),
    { ...buildMesh({ name: 'cube', positions: g.positions, normals: g.normals, uvs: g.uvs, indices: g.indices, material: 1 }), stretch: true },
  ],
  textures: [],
  materials: [
    { name: 'ground', color: [0.5, 0.5, 0.5], roughness: 0.9 },
    { name: 'paint', color: [0.8, 0.8, 0.8], roughness: 0.6 },
    { name: 'glow', color: [0.6, 0.6, 0.6], hook: 'glow', hookParams: { tint: [1, 1, 1] } },
    { name: 'glass', color: [0.6, 0.8, 1], alpha: 0.45, alphaMode: 'blend', roughness: 0.1 },
  ],
  statics: [{ mesh: 0 }],
  lights: [
    { name: 'sun', kind: 'directional', direction: [-0.3, -1, -0.5], color: [1, 0.95, 0.9], intensity: 2.5, castShadows: true },
    { name: 'spare', kind: 'point', position: [3, 2, 2], color: [1, 0, 0], intensity: 20, range: 8 },
  ],
});

const options = (): SceneOptions => ({
  fog: { density: 0.015, color: [0.4, 0.5, 0.6] },
  hooks: [{
    name: 'glow',
    wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.base * s.params.tint; return o; }',
    params: { tint: 'vec3f' },
  }],
  screen: { name: 'fade', wgsl: 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return hdr * c.params.gain; }', params: { gain: 'f32' } },
  screenParams: { gain: 1 },
});

const ASSET = new TextEncoder().encode('snapshot-check content');

interface Rig { engine: Engine; canvas: HTMLCanvasElement }

async function rig(): Promise<Rig> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'medium', fixedDt: 1 / 60, maxDpr: 1, backend: BACKEND } as Parameters<typeof createEngine>[1]);
  return { engine, canvas };
}

/** The pixels of the third frame, after the shadows and the hooks' pipelines are in. */
function draw({ engine, canvas }: Rig, scene: Scene, camera: Camera): Uint8ClampedArray {
  let pixels!: Uint8ClampedArray;
  for (let i = 0; i < 3; i++) { engine.frame(scene, camera, 16 * (i + 1)); pixels = readCanvas(canvas); }
  return pixels;
}

/** What a game would do at run time to the scene it loaded. */
function edit(scene: Scene, camera: Camera): void {
  const house = scene.createGroup({ name: 'house', position: [0.4, 0, -0.3], rotation: [0, 0.3, 0] });
  const door = scene.add('cube', { position: [-1.6, 0.8, 0], scale: [0.4, 1.6, 0.9], tint: [1, 0.55, 0.3, 1] });
  door.tags.add('door');
  const glowing = scene.add('cube', { position: [0.2, 0.5, 0.4], rotation: [0, 0.7, 0] });
  glowing.material = 'glow';
  const glazed = scene.add('cube', { position: [1.7, 0.6, 0.6], scale: 1.2 });
  glazed.material = 'glass';
  for (const o of [door, glowing, glazed]) house.add(o);
  scene.add('cube', { position: [0, 0.5, -2], tint: [0.3, 1, 0.4, 1] });
  scene.add('cube', { position: [-3, 0.5, 1], visible: false });
  scene.lights.sun.intensity = 1.8;
  scene.lights.spare.remove();
  house.add(scene.addLight({ name: 'lamp', kind: 'spot', position: [0, 3, 1.5], direction: [0, -1, -0.4], color: [1, 0.8, 0.4], intensity: 40, range: 9, innerAngle: 0.3, outerAngle: 0.6 }));
  scene.addLight({ name: 'bulb', kind: 'point', position: [2.5, 1.2, 1.5], color: [0.2, 0.4, 1], intensity: 8, range: 6 });
  scene.materials.paint.color = [0.7, 0.75, 0.9];
  scene.materials.paint.metallic = 0.4;
  scene.materials.glow.params.tint = [1, 0.4, 0.8];
  scene.screen!.params.gain = 1.2;
  scene.exposure = 1.15;
  scene.fog!.density = 0.03;
  scene.ambient.intensity = 0.7;
  lookAt(camera, 3.5, 3.5, 6, 0, 0.6, 0);
}

/** A leaf on a hinge, and a lamp the hinge carries (source 0), packed as an authored model. */
async function packDoor(): Promise<Uint8Array> {
  const leaf = new Float32Array([
    0, 0, 0, 1.2, 0, 0, 1.2, 2, 0, 0, 0, 0, 1.2, 2, 0, 0, 2, 0,
    0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1,
  ]);
  const source = {
    asset: { version: '2.0' },
    buffers: [{ uri: 'leaf.bin', byteLength: leaf.byteLength }],
    bufferViews: [{ buffer: 0, byteLength: 72 }, { buffer: 0, byteOffset: 72, byteLength: 72 }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 6, type: 'VEC3', min: [0, 0, 0], max: [1.2, 2, 0] },
      { bufferView: 1, componentType: 5126, count: 6, type: 'VEC3' },
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, material: 0 }] }],
    materials: [{ name: 'leaf', doubleSided: true, pbrMetallicRoughness: { baseColorFactor: [0.8, 0.5, 0.2, 1], metallicFactor: 0 } }],
    extensionsUsed: ['KHR_lights_punctual'],
    extensions: { KHR_lights_punctual: { lights: [{ type: 'point', color: [0.3, 1, 0.5], intensity: 14, range: 6 }] } },
    nodes: [
      { name: 'Hinge', translation: [-1.5, 0, 0], children: [1, 2] },
      { name: 'Leaf', mesh: 0 },
      { name: 'Lamp', translation: [0.6, 1.5, 0.8], extensions: { KHR_lights_punctual: { light: 0 } } },
    ],
    scene: 0,
    scenes: [{ nodes: [0] }],
  };
  const glb = await glbFromGltf(JSON.stringify(source), { resolve: () => new Uint8Array(leaf.buffer) });
  return buildPack([{ file: 'door.glb', bytes: glb, authored: true }]).bytes;
}

/** The packed door moved by a group, saved while the group holds it and after it let go. */
async function movedDoor(first: Rig, second: Rig): Promise<void> {
  const bytes = await packDoor();
  const pack = await (await openPack(bytes)).content();
  // The pack's meshes and materials come first, so the placement's indices hold; the ground follows them.
  const withDoor = (): SceneContent => ({
    meshes: [...pack.meshes, buildMesh({ name: 'ground', positions: [-7, 0, -7, 7, 0, -7, 7, 0, 7, -7, 0, 7], indices: [0, 2, 1, 0, 3, 2], material: pack.materials.length })],
    materials: [...pack.materials, { name: 'ground', color: [0.5, 0.5, 0.5], roughness: 0.9 }],
    textures: pack.textures,
    statics: [{ mesh: pack.meshes.length }],
    lights: [{ name: 'sun', kind: 'directional', direction: [-0.3, -1, -0.5], intensity: 1 }],
  });
  const resolve = (): { content: SceneContent; pack: typeof pack; assets: { door: Uint8Array } } =>
    ({ content: withDoor(), pack, assets: { door: bytes } });
  const camera = first.engine.createCamera();
  lookAt(camera, 3.5, 3.5, 6, 0, 0.6, 0);

  for (const released of [false, true]) {
    const scene = await first.engine.createScene(withDoor(), { groups: true, maxLights: 4 });
    const model = addAuthoredModel(scene, pack, 'door');
    const rest = draw(first, scene, camera);
    const group = scene.createGroup();
    const node = group.add(model.node(0));
    group.position.set(1.5, 0.2, -0.5);
    group.rotation.set(0, 0.9, 0);
    if (released) { draw(first, scene, camera); node.detach(); }
    const moved = draw(first, scene, camera);
    const text = snapshotToJson(saveScene(scene, { assets: { door: bytes }, placements: { door: model }, cameras: { main: camera } }));
    const r = await restoreScene(second.engine, text, { resolve });
    const eye = r.cameras.main;
    const got = diffImages(draw(second, r.scene, eye), moved, W);
    const shift = diffImages(moved, rest, W).pixels;
    if (!released) check('carried', shift > 1000 && got.pixels === 0, { shift, ...got });
    else {
      // Linked again, then carried the same way in both scenes.
      const holds = [scene.createGroup(), r.scene.createGroup()];
      holds[0].add(model.node(0));
      holds[1].add(r.placements.door.node(0));
      const linked = diffImages(draw(second, r.scene, eye), moved, W);
      for (const hold of holds) hold.position.set(-0.8, 0, 0.6);
      const after = draw(first, scene, camera);
      const again = diffImages(draw(second, r.scene, eye), after, W);
      const step = diffImages(after, moved, W).pixels;
      check('released', shift > 1000 && got.pixels === 0 && linked.pixels === 0 && step > 1000 && again.pixels === 0,
        { shift, restored: got.pixels, linked: linked.pixels, step, again: again.pixels });
    }
  }
}

async function main(): Promise<void> {
  const first = await rig();
  check('backend', first.engine.backend === BACKEND, { backend: first.engine.backend, asked: BACKEND });
  first.engine.post.directOutput = false;
  first.engine.post.dither = 0;
  first.engine.post.bloom = 0.06;
  const scene = await first.engine.createScene(content(), { ...options(), groups: true });
  const camera = first.engine.createCamera();
  lookAt(camera, 3.5, 3.5, 6, 0, 0.6, 0);
  const loaded = draw(first, scene, camera);

  edit(scene, camera);
  const saved = draw(first, scene, camera);
  const changed = diffImages(saved, loaded, W);
  check('edits', changed.pixels > 2000, { changed: changed.pixels });

  const save = (of: Scene, eye: Camera, engine: Engine): string =>
    snapshotToJson(saveScene(of, { assets: { level: ASSET }, cameras: { main: eye }, post: engine.post }));
  const text = save(scene, camera, first.engine);

  const second = await rig();
  const resolve = (): { content: SceneContent; options: SceneOptions; assets: { level: Uint8Array } } =>
    ({ content: content(), options: options(), assets: { level: ASSET } });
  const restored = await restoreScene(second.engine, text, { resolve });
  const eye = restored.cameras.main;
  const got = draw(second, restored.scene, eye);
  const d = diffImages(got, saved, W);
  check('restored', d.pixels === 0, { ...d, bytes: text.length });

  const again = save(restored.scene, eye, second.engine);
  check('again', again === text, { first: text.length, second: again.length });

  // The house is saved on its own, taken out of the running scene and put back.
  const house = restored.scene.findByName('house')!;
  const saved2 = saveScene(restored.scene, { root: house });
  house.remove();
  const without = diffImages(draw(second, restored.scene, eye), saved, W);
  addSubtree(second.engine, restored.scene, saved2);
  const back = diffImages(draw(second, restored.scene, eye), saved, W);
  check('subtree', without.pixels > 2000 && back.pixels === 0, { gone: without.pixels, ...back });

  let refused = '';
  await restoreScene(second.engine, text, { resolve: () => ({ ...resolve(), assets: { level: ASSET.slice(1) } }) })
    .catch((e: Error) => { refused = e.message; });
  check('changed', refused.includes("the asset 'level' changed"), { refused: refused.slice(0, 90) });

  await movedDoor(first, second);

  check('clean', first.engine.stats.gpuErrors === 0 && second.engine.stats.gpuErrors === 0 && second.engine.stats.lateCompiles === 0,
    { gpu: first.engine.stats.gpuErrors + second.engine.stats.gpuErrors, late: second.engine.stats.lateCompiles });
  // Both canvases stay on the page: the saved scene on the left, the restored one on the right.
  finishChecks();
  const h = (globalThis as unknown as { __zorza: { frame: number } }).__zorza;
  const tick = (): void => {
    h.frame++;
    first.engine.frame(scene, camera, 100);
    second.engine.frame(restored.scene, eye, 100);
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => { const h = (globalThis as unknown as { __zorza: { error: string | null } }).__zorza; h.error = e instanceof Error ? `${e.message}\n${e.stack}` : String(e); });
