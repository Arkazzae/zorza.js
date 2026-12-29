// GPU check of statics whose meshes hold world coordinates (a baked level), on both backends. WebGL 2 places each at
// its mesh's centre (src/render/gl/static-centre.ts), so the level must draw as the same level does with its meshes
// centred by hand and placed there: the same picture to within rounding on edges, and the same counts, in the view and
// in the six shadow views of a lamp, with a turned, a stretched and a mirrored piece among them. Then two parallel panes
// of blended glass over a blended sheet, seen from both sides: far to near by their middles, as the hand-centred ones.
//   node tools/build.ts && node tools/shot.ts --page examples/static-centre-check/index.html --frames 3
// ?backend=webgl2 runs it on WebGL 2.

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { box } from '../../src/asset/primitives.ts';
import { createEngine, type MeshDesc, type SceneContent, type StaticInstanceDesc as StaticDesc } from '../../src/engine.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { check, diffImages, fail, finishChecks, harness, readCanvas, rng } from '../lifecycle/harness.ts';

const W = 320, H = 192;
const BACKEND = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';

type Vec = [number, number, number];

/** A level of 400 boxes over 120 × 120 m, baked into their vertices; three pieces more that a static's pose shapes. */
function level(): { meshes: MeshDesc[]; poses: Omit<StaticDesc, 'mesh'>[] } {
  const random = rng(11);
  const piece = (name: string, at: Vec, size: Vec, material: number): MeshDesc => {
    const shape = box(...size);
    const positions = shape.positions.map((v, i) => v + at[i % 3]);
    return buildMesh({ name, positions, indices: shape.indices, normals: shape.normals, uvs: shape.uvs, material });
  };
  const meshes: MeshDesc[] = [], poses: Omit<StaticDesc, 'mesh'>[] = [];
  for (let i = 0; i < 400; i++) {
    const at: Vec = [(i % 20) * 6 - 57, 0.5 + random(), Math.floor(i / 20) * 6 - 57];
    meshes.push(piece(`p${i}`, at, [1 + random(), 1 + random() * 2, 1 + random()], i % 2));
    poses.push({});
  }
  meshes.push(piece('turned', [20, 2, -8], [2, 1, 0.5], 1), piece('stretched', [-6, 2, 3], [1, 1, 1], 0), piece('mirrored', [8, 2, 2], [1.5, 1, 1], 1));
  poses.push({ position: [-18, 0, -2], rotation: [0, Math.sin(0.3), 0, Math.cos(0.3)] }, { scale: [1, 1.5, 2], position: [0, -1, -4] }, { scale: [-1, 1, 1] });
  return { meshes, poses };
}

/** `mesh` with its origin at its box's middle, and the static that draws it where `pose` drew it. */
function byHand(mesh: MeshDesc, pose: Omit<StaticDesc, 'mesh'>): { mesh: MeshDesc; pose: Omit<StaticDesc, 'mesh'> } {
  const c = [0, 1, 2].map((k) => (mesh.aabbMin[k] + mesh.aabbMax[k]) / 2);
  const from = (corner: ArrayLike<number>): Vec => [corner[0] - c[0], corner[1] - c[1], corner[2] - c[2]];
  const s = pose.scale ?? 1, scale = typeof s === 'number' ? [s, s, s] : s, [x, y, z, w] = Array.from(pose.rotation ?? [0, 0, 0, 1]);
  const v = c.map((value, k) => value * scale[k]);
  const a = [2 * (y * v[2] - z * v[1]), 2 * (z * v[0] - x * v[2]), 2 * (x * v[1] - y * v[0])];
  const turned = [v[0] + w * a[0] + y * a[2] - z * a[1], v[1] + w * a[1] + z * a[0] - x * a[2], v[2] + w * a[2] + x * a[1] - y * a[0]];
  const p = pose.position ?? [0, 0, 0];
  return { mesh: { ...mesh, aabbMin: from(mesh.aabbMin), aabbMax: from(mesh.aabbMax) }, pose: { ...pose, position: [p[0] + turned[0], p[1] + turned[1], p[2] + turned[2]] } };
}

const content = (meshes: readonly MeshDesc[], poses: readonly Omit<StaticDesc, 'mesh'>[]): SceneContent => ({
  meshes: [...meshes], materials: [{ name: 'grey', color: [0.7, 0.7, 0.7] }, { name: 'red', color: [0.8, 0.3, 0.2] }],
  statics: poses.map((pose, mesh) => ({ mesh, ...pose })),
  lights: [
    { kind: 'point', position: [0, 6, 0], range: 30, intensity: 60, castShadows: true },
    { kind: 'directional', direction: [0.4, -1, -0.3], intensity: 0.6 },
  ],
});

/** Two parallel panes over a sheet, all blended and in world coordinates, listed with the middle one first. */
function panes(): SceneContent {
  const piece = (name: string, at: Vec, size: Vec, material: number): MeshDesc => {
    const shape = box(...size);
    return buildMesh({ name, positions: shape.positions.map((v, i) => v + at[i % 3]), indices: shape.indices, normals: shape.normals, uvs: shape.uvs, material });
  };
  const meshes = [piece('near', [30, 2, -18], [4, 3, 0.05], 0), piece('far', [31, 2, -23], [4, 3, 0.05], 1), piece('sheet', [30, 0, -21], [9, 0.05, 9], 2)];
  const glazed = (name: string, color: Vec) => ({ name, color, alphaMode: 'blend' as const, alpha: 0.5 });
  return {
    meshes, materials: [glazed('red', [0.9, 0.2, 0.2]), glazed('blue', [0.2, 0.3, 0.9]), glazed('green', [0.2, 0.8, 0.3])],
    statics: meshes.map((_, mesh) => ({ mesh })),
    lights: [{ kind: 'directional', direction: [0.4, -1, -0.3], intensity: 2 }],
  };
}

/** The views a run is compared in: over the level, along it, and from within. */
const VIEWS: readonly (readonly [Vec, Vec])[] = [[[0, 40, 50], [0, 0, 0]], [[-50, 6, 0], [0, 1, 0]], [[1, 3, 9], [6, 1, -10]]];
/** The panes from in front and from behind. */
const SIDES: readonly (readonly [Vec, Vec])[] = [[[31, 4, -9], [30, 1.5, -21]], [[29, 4, -33], [30, 1.5, -21]]];

async function run(made: SceneContent, from = VIEWS) {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'medium', fixedDt: 1 / 60, backend: BACKEND });
  engine.post.dither = 0;
  const camera = engine.createCamera();
  const scene = await engine.createScene(made, { mergeStatics: false });
  let time = 0;
  const views = from.map(([eye, target]) => {
    lookAt(camera, ...eye, ...target);
    engine.cut();
    engine.frame(scene, camera, time += 16);
    const s = engine.stats, counts = { triangles: s.triangles, dynamicVisible: s.dynamicVisible, shadowDraws: s.shadowDraws, gpuErrors: s.gpuErrors };
    engine.frame(scene, camera, time += 16);
    return { counts, pixels: readCanvas(canvas) };
  });
  engine.destroy();
  canvas.remove();
  return views;
}

async function main(): Promise<void> {
  const { meshes, poses } = level();
  const hand = meshes.map((mesh, i) => byHand(mesh, poses[i]));
  const baked = await run(content(meshes, poses)), centred = await run(content(hand.map((h) => h.mesh), hand.map((h) => h.pose)));
  for (const [i, view] of baked.entries()) {
    const other = centred[i], d = diffImages(view.pixels, other.pixels, W, 2);
    let lit = 0;
    for (let p = 0; p < view.pixels.length; p += 4) if (view.pixels[p] + view.pixels[p + 1] + view.pixels[p + 2] > 90) lit++;
    check(`view ${i}: the baked level's picture is the hand-centred one`, d.pixels < 40 && lit > 2000, { pixels: d.pixels, maxDiff: d.maxDiff, at: d.at, lit });
    check(`view ${i}: the same counts`, JSON.stringify(view.counts) === JSON.stringify(other.counts) && view.counts.gpuErrors === 0, { baked: JSON.stringify(view.counts), centred: JSON.stringify(other.counts) });
  }
  const glass = panes(), byhand = glass.meshes!.map((mesh) => byHand(mesh, {}));
  const world = await run(glass, SIDES), local = await run({ ...glass, meshes: byhand.map((h) => h.mesh), statics: byhand.map((h, mesh) => ({ mesh, ...h.pose })) }, SIDES);
  for (const [i, view] of world.entries()) {
    const d = diffImages(view.pixels, local[i].pixels, W, BACKEND === 'webgl2' ? 0 : 2);
    let tinted = 0;
    for (let p = 0; p < view.pixels.length; p += 4) if (Math.abs(view.pixels[p] - view.pixels[p + 2]) > 30) tinted++;
    check(`side ${i}: blended panes in world coordinates draw as the ones about their own origins`, (BACKEND === 'webgl2' ? d.pixels === 0 : d.pixels < 40) && tinted > 2000 && view.counts.gpuErrors === 0,
      { pixels: d.pixels, maxDiff: d.maxDiff, at: d.at, tinted });
  }
  finishChecks();
  harness.ready = true;
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  tick();
}

main().catch(error => { fail(error instanceof Error ? `${error.message}\n${error.stack}` : String(error)); });
