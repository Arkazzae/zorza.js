// The exported GLB read back by three loaders: Zorza's packer, and the pinned three.js and Babylon.js of bench/.vendor
// (tools/bench/vendor.ts installs them; without them those two tests are skipped). Expected numbers are the fixture's,
// worked out by hand. Recorded tolerances: 1e-6 for transforms and factors (float32), 2e-4 m for packed bounds (the
// packer quantises positions again, over at most 12 m: 12 / 131070 ≈ 1e-4).

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { openPack, placeModel } from '../../src/asset/pack-reader.ts';
import { affineOfTransform } from '../../src/asset/texture-transform.ts';
import { exportGltf, gltfInputFromContent } from '../../src/exchange/index.ts';
import { buildPack } from '../../src/pack/index.ts';
import { DOOR_BOUNDS, FRAME_BOUNDS, LAMP_BOUNDS, SPARE_BOUNDS, cube, fixture, pixels } from './gltf-fixture.ts';
import { readGlb, validate } from './gltf-validate.ts';

const glb = (): Uint8Array => exportGltf(fixture()).files[0].bytes;

const near = (actual: ArrayLike<number>, expected: ArrayLike<number>, tolerance: number, what: string): void => {
  assert.equal(actual.length, expected.length, what);
  for (let i = 0; i < expected.length; i++) assert.ok(Math.abs(actual[i] - expected[i]) <= tolerance, `${what}[${i}]: ${actual[i]} is not ${expected[i]}`);
};
const scalar = (actual: number, expected: number, what: string): void => near([actual], [expected], 1e-6, what);

// The union of the four placements above.
const SCENE_BOUNDS = [[-0.5, -3.5, -3], [11, 5.5, 1]];
const YFOV = 0.9, HALF = Math.SQRT1_2;

test('Zorza\'s packer reads back bounds, transforms, visibility, cameras, lights and material factors', () => {
  const pack = buildPack([{ file: 'out.glb', bytes: glb(), authored: true }]);
  assert.deepEqual(pack.warnings.filter((w) => /ignores|omits|unsupported/i.test(w)), []);
  const model = pack.toc.models[0];
  near(model.boundsMin, SCENE_BOUNDS[0], 2e-4, 'min');
  near(model.boundsMax, SCENE_BOUNDS[1], 2e-4, 'max');
  const scene = model.authored!;
  const byName = (name: string) => scene.nodes.find((n) => n.name === name)!;
  const frame = byName('frame'), door = byName('door');
  assert.equal(door.parent, frame.source);
  assert.equal(frame.visible, true);
  assert.equal(byName('spare').visible, false);
  // Column-major local matrices: the frame turns +X to −Z and doubles; the door scales y by 2 and sits 1 along x.
  near(frame.local, [0, 0, -2, 0, 0, 2, 0, 0, 2, 0, 0, 0, 10, 0, 0, 1], 1e-6, 'frame');
  near(door.local, [1, 0, 0, 0, 0, 2, 0, 0, 0, 0, 1, 0, 1, 0, 0, 1], 1e-6, 'door');
  assert.deepEqual(scene.cameras.map((c) => c.type === 'perspective' ? c.perspective : c.orthographic), [{ yfov: YFOV, znear: 0.1 }, { xmag: 4.5, ymag: 3, znear: 1, zfar: 50 }]);
  near(byName('eye').local.slice(12, 15), [0, 1, 5], 1e-6, 'eye');
  // The plan camera looks straight down: its −Z is the world's −Y.
  near(byName('plan').local.slice(8, 11), [0, 1, 0], 1e-6, 'plan back');
  assert.deepEqual(scene.lights.map(({ name, type, color, intensity, range, spot }) => ({ name, type, color, intensity, range, spot })), [
    { name: 'bulb', type: 'point', color: [1, 0.5, 0.25], intensity: 25, range: 12, spot: undefined },
    { name: 'torch', type: 'spot', color: [1, 1, 1], intensity: 100, range: 8, spot: { innerConeAngle: 0.25, outerConeAngle: 0.5 } },
    { name: 'sun', type: 'directional', color: [1, 0.875, 0.75], intensity: 3, range: undefined, spot: undefined },
  ]);
  near(byName('torch').local.slice(8, 11), [-1, 0, 0], 1e-6, 'torch back');
  near(byName('sun').local.slice(8, 11), [0, 1, 0], 1e-6, 'sun back');

  const oak = pack.toc.materials.find((m) => m.name === 'oak')!, shade = pack.toc.materials.find((m) => m.name === 'shade')!;
  assert.deepEqual(oak.baseColorFactor, [0.5, 0.25, 0.125, 1]);
  assert.deepEqual([oak.metallicFactor, oak.roughnessFactor, oak.normalScale, oak.occlusionStrength, oak.doubleSided, oak.ormPacked], [0.25, 0.75, 0.5, 0.5, true, true]);
  // The fixture's uvScaleOffset [2, 3, 0.25, 0.5] on every slot, and its sampler.
  for (const ref of [oak.baseColorTexture!, oak.normalTexture!, oak.roughness!, oak.occlusion!]) {
    near(affineOfTransform(ref.transform), [2, 0, 0, 3, 0.25, 0.5], 1e-6, 'placement');
    assert.deepEqual([ref.texCoord, ref.sampler.addressModeU, ref.sampler.addressModeV, ref.sampler.magFilter, ref.sampler.minFilter], [0, 'clamp-to-edge', 'repeat', 'nearest', 'linear']);
  }
  assert.deepEqual([shade.alphaMode, shade.alphaCutoff, shade.emissiveStrength, shade.ior], ['mask', 0.25, 4, 1.4]);
  assert.deepEqual(shade.emissiveFactor, [1, 0.5, 0.25]);
  assert.deepEqual([shade.specular!.factor, shade.specular!.colorFactor], [0.5, [1, 0.5, 0.25]]);
  assert.deepEqual([shade.clearcoat!.factor, shade.clearcoat!.roughnessFactor], [0.75, 0.125]);
  assert.deepEqual([shade.glass!.transmissionFactor, shade.glass!.thicknessFactor, shade.glass!.attenuationDistance], [0.5, 0.25, 2]);
});

test('a rotated placement reaches the packer as the same map of texture coordinates', () => {
  // u' = 0·u + 3·v + 0.1, v' = −2·u + 0·v + 0.2: a quarter turn with scales 2 and 3.
  const placement = [0, 3, -2, 0, 0.1, 0.2];
  const bytes = exportGltf({
    nodes: [{ id: 0, mesh: 0 }], meshes: [cube('c')], textures: [{ usage: 'color', image: pixels([1, 2, 3, 255]) }, { usage: 'emissive', image: pixels([4, 5, 6, 255]) }],
    materials: [{ colorTexture: 0, emissive: [1, 1, 1], emissiveTexture: 1, emissiveUv: placement }],
  }).files[0].bytes;
  const material = buildPack([{ file: 'turn.glb', bytes }]).toc.materials[0];
  near(affineOfTransform(material.emissiveTexture!.transform), placement, 1e-6, 'rotated');
});

test('a pack loaded as content exports and packs again with the same bounds and factors', async () => {
  const first = buildPack([{ file: 'out.glb', bytes: glb() }]);
  const pack = await openPack(first.bytes.slice().buffer);
  const loaded = await pack.content();
  const name = first.toc.models[0].name;
  const out = exportGltf(gltfInputFromContent({ ...loaded, statics: placeModel(loaded, name, [0, 0, 0]) }));
  assert.deepEqual(out.omitted, []);
  validate(readGlb(out.files[0].bytes));
  const second = buildPack([{ file: 'again.glb', bytes: out.files[0].bytes }]);
  near(second.toc.models[0].boundsMin, first.toc.models[0].boundsMin, 2e-4, 'min');
  near(second.toc.models[0].boundsMax, first.toc.models[0].boundsMax, 2e-4, 'max');
  // What content() holds: the materials the model draws, their factors and their placement folded into uvScaleOffset.
  const factors = (toc: typeof first.toc) => toc.materials.map((m) => [m.name, m.baseColorFactor, m.metallicFactor, m.roughnessFactor,
    m.emissiveFactor, m.emissiveStrength, m.alphaMode, m.normalScale, m.occlusionStrength, m.baseColorTexture?.transform ?? null])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  assert.deepEqual(factors(second.toc), factors(first.toc));
});

const VENDOR = fileURLToPath(new URL('../../bench/.vendor/node_modules/', import.meta.url));
const skip = existsSync(VENDOR) ? false : 'bench/.vendor is not installed';
const vendor = (path: string): Promise<any> => import(pathToFileURL(VENDOR + path).href);

test('the pinned three.js loader reads the same scene', { skip }, async () => {
  const THREE = await vendor('three/build/three.module.js');
  const { GLTFLoader } = await vendor('three/examples/jsm/loaders/GLTFLoader.js');
  const globals = globalThis as { self?: unknown };
  const before = globals.self;
  // The loader reads self.URL for embedded images; Node has no pixels to give it, so textures are only referenced.
  globals.self = globalThis;
  const warn = console.warn, error = console.error;
  console.warn = console.error = () => {};
  let gltf: any;
  try {
    gltf = await new Promise((resolve, reject) => new GLTFLoader().parse(glb().slice().buffer, '', resolve, reject));
  } finally {
    console.warn = warn; console.error = error;
    globals.self = before;
  }
  const root = gltf.scene;
  root.updateMatrixWorld(true);
  const object = (name: string): any => root.getObjectByName(name);
  const meshOf = (name: string): any => { const o = object(name); return o.isMesh ? o : o.children.find((c: any) => c.isMesh); };
  const bounds = (name: string, expected: readonly (readonly number[])[]): void => {
    const mesh = meshOf(name);
    mesh.geometry.computeBoundingBox();
    const box = mesh.geometry.boundingBox.clone().applyMatrix4(mesh.matrixWorld);
    near(box.min.toArray(), expected[0], 1e-6, `${name} min`);
    near(box.max.toArray(), expected[1], 1e-6, `${name} max`);
  };
  bounds('frame', FRAME_BOUNDS);
  bounds('door', DOOR_BOUNDS);
  bounds('lamp', LAMP_BOUNDS);
  bounds('spare', SPARE_BOUNDS);
  assert.equal(object('door').parent, object('frame'));

  const [eye, plan] = gltf.cameras;
  scalar(eye.fov, YFOV * 180 / Math.PI, 'fov');
  assert.deepEqual([eye.near, plan.left, plan.right, plan.top, plan.bottom, plan.near, plan.far], [0.1, -4.5, 4.5, 3, -3, 1, 50]);
  // three.js gives a camera without zfar a far plane of its own.
  assert.equal(eye.far, 2e6);

  const light = (name: string): any => { let found: any; object(name).traverse((o: any) => { if (o.isLight) found = o; }); return found; };
  const bulb = light('bulb'), torch = light('torch'), sun = light('sun');
  near(bulb.color.toArray(), [1, 0.5, 0.25], 1e-6, 'bulb colour');
  assert.deepEqual([bulb.intensity, bulb.distance, torch.intensity, torch.distance, sun.intensity], [25, 12, 100, 8, 3]);
  scalar(torch.angle, 0.5, 'spot angle');
  scalar(torch.penumbra, 1 - 0.25 / 0.5, 'penumbra');
  const direction = (l: any): number[] => l.target.getWorldPosition(new THREE.Vector3()).sub(l.getWorldPosition(new THREE.Vector3())).normalize().toArray();
  near(direction(torch), [1, 0, 0], 1e-6, 'torch direction');
  near(direction(sun), [0, -1, 0], 1e-6, 'sun direction');

  const oak = meshOf('door').material, shade = meshOf('lamp').material;
  near(oak.color.toArray(), [0.5, 0.25, 0.125], 1e-6, 'colour');
  assert.deepEqual([oak.metalness, oak.roughness, oak.side], [0.25, 0.75, THREE.DoubleSide]);
  near(shade.color.toArray(), [0.8, 0.8, 0.8], 1e-6, 'shade colour');
  assert.deepEqual([shade.opacity, shade.alphaTest, shade.emissiveIntensity, shade.ior], [0.5, 0.25, 4, 1.4]);
  near(shade.emissive.toArray(), [1, 0.5, 0.25], 1e-6, 'emissive');
  assert.deepEqual([shade.specularIntensity, shade.clearcoat, shade.clearcoatRoughness, shade.transmission, shade.thickness, shade.attenuationDistance], [0.5, 0.75, 0.125, 0.5, 0.25, 2]);
});

test('the pinned Babylon.js loader reads the same scene', { skip }, async () => {
  const { NullEngine } = await vendor('@babylonjs/core/Engines/nullEngine.js');
  const { Scene } = await vendor('@babylonjs/core/scene.js');
  const { LoadAssetContainerAsync } = await vendor('@babylonjs/core/Loading/sceneLoader.js');
  const { Logger } = await vendor('@babylonjs/core/Misc/logger.js');
  await vendor('@babylonjs/loaders/glTF/2.0/index.js');
  Logger.LogLevels = Logger.NoneLogLevel;
  const engine = new NullEngine();
  const scene = new Scene(engine);
  // glTF is right-handed; without this the loader mirrors the scene under its root.
  scene.useRightHandedSystem = true;
  try {
    const loaded = await LoadAssetContainerAsync(glb(), scene, { pluginExtension: '.glb' });
    loaded.addAllToScene();
    const find = (name: string): any => [...loaded.meshes, ...loaded.transformNodes].find((n: any) => n.name === name);
    for (const m of loaded.meshes) m.computeWorldMatrix(true);
    const bounds = (name: string, expected: readonly (readonly number[])[]): void => {
      const box = find(name).getBoundingInfo().boundingBox;
      near(box.minimumWorld.asArray(), expected[0], 1e-6, `${name} min`);
      near(box.maximumWorld.asArray(), expected[1], 1e-6, `${name} max`);
    };
    bounds('frame', FRAME_BOUNDS);
    bounds('door', DOOR_BOUNDS);
    bounds('lamp', LAMP_BOUNDS);
    bounds('spare', SPARE_BOUNDS);
    assert.equal(find('door').parent, find('frame'));
    assert.equal(find('spare').isVisible, false);
    assert.equal(find('door').isVisible, true);

    const [eye, plan] = loaded.cameras;
    // maxZ 0 is Babylon's infinite far plane.
    assert.deepEqual([eye.fov, eye.minZ, eye.maxZ], [YFOV, 0.1, 0]);
    assert.deepEqual([plan.orthoLeft, plan.orthoRight, plan.orthoTop, plan.orthoBottom, plan.minZ, plan.maxZ], [-4.5, 4.5, 3, -3, 1, 50]);
    eye.parent.computeWorldMatrix(true);
    eye.computeWorldMatrix();
    near(eye.globalPosition.asArray(), [0, 1, 5], 1e-6, 'eye');

    const light = (name: string): any => loaded.lights.find((l: any) => l.name === name);
    const bulb = light('bulb'), torch = light('torch'), sun = light('sun');
    near(bulb.diffuse.asArray(), [1, 0.5, 0.25], 1e-6, 'bulb colour');
    assert.deepEqual([bulb.intensity, bulb.range, torch.intensity, torch.range, sun.intensity], [25, 12, 100, 8, 3]);
    // Babylon keeps full cone angles.
    assert.deepEqual([torch.angle, torch.innerAngle], [1, 0.5]);
    const { Vector3 } = await vendor('@babylonjs/core/Maths/math.vector.js');
    const direction = (l: any): number[] => Vector3.TransformNormal(l.direction, l.parent.computeWorldMatrix(true)).normalize().asArray();
    near(direction(torch), [1, 0, 0], 1e-6, 'torch direction');
    near(direction(sun), [0, -1, 0], 1e-6, 'sun direction');

    const oak = find('door').material, shade = find('lamp').material;
    near(oak.albedoColor.asArray(), [0.5, 0.25, 0.125], 1e-6, 'colour');
    assert.deepEqual([oak.metallic, oak.roughness, oak.backFaceCulling], [0.25, 0.75, false]);
    assert.deepEqual([shade.alpha, shade.alphaCutOff, shade.emissiveIntensity, shade.indexOfRefraction], [0.5, 0.25, 4, 1.4]);
    near(shade.emissiveColor.asArray(), [1, 0.5, 0.25], 1e-6, 'emissive');
    assert.deepEqual([shade.clearCoat.isEnabled, shade.clearCoat.intensity, shade.clearCoat.roughness], [true, 0.75, 0.125]);
    assert.deepEqual([shade.subSurface.refractionIntensity, shade.subSurface.maximumThickness, shade.subSurface.tintColorAtDistance], [0.5, 0.25, 2]);
  } finally {
    scene.dispose();
    engine.dispose();
  }
});
