// GPU check of Material's live setters (src/scene/material-object.ts): a scene whose values are changed after it has
// drawn gives, to the bit, the picture of a scene built with those values. The cases:
//   finish      a finish two boxes share, tinted apart, takes a new colour, emissive, metallic and roughness; two views
//               show it, a third box with its own material stays as it was, and each box keeps its tint;
//   idle        the frame after the edit uploads as many bytes as a frame before it (no material bytes);
//   coverage    a masked card that the views' masks leave out, so only its shadow shows, gets an alpha below its
//               cutoff: the cached shadow goes;
//   and back    the alpha returns: the shadow is there again;
//   lobes       a scene edit adds a lobe material with more maps than a shader stage samples, and it draws;
//   families    a coat, a sheen, an iridescence, an anisotropy and a specular colour that an edit brings to a scene built
//               without any give, to the bit, the picture of a scene built with the material, which is not the plain one.
// ?backend=webgl2 runs every case on WebGL 2. Run with
//   node tools/build.ts && node tools/shot.ts --page examples/material-edit-check/index.html --frames 3 [--url-params backend=webgl2]

import { box, sphere } from '../../src/asset/primitives.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Engine, type SceneContent } from '../../src/engine.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { check, diffImages, finishChecks, readCanvas } from '../lifecycle/harness.ts';

const BACKEND = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const W = 320, H = 200;

interface Values { color: number[]; emissive: number[]; metallic: number; roughness: number; alpha: number }
const BEFORE: Values = { color: [0.6, 0.6, 0.6], emissive: [0, 0, 0], metallic: 0, roughness: 0.9, alpha: 1 };
const AFTER: Values = { color: [0.1, 0.5, 0.9], emissive: [0.05, 0.02, 0], metallic: 0.8, roughness: 0.3, alpha: 1 };

const g = box(1, 1, 1);
const meshOf = (name: string, material: number): ReturnType<typeof buildMesh> =>
  buildMesh({ name, positions: g.positions, normals: g.normals, uvs: g.uvs, indices: g.indices, material });

function content(finish: Values, cardAlpha: number): SceneContent {
  return {
    meshes: [
      buildMesh({ name: 'ground', positions: [-6, 0, -6, 6, 0, -6, 6, 0, 6, -6, 0, 6], indices: [0, 2, 1, 0, 3, 2] }),
      meshOf('shared', 1), meshOf('own', 2),
      buildMesh({ name: 'card', positions: [-0.8, 0, 0, 0.8, 0, 0, 0.8, 1.6, 0, -0.8, 1.6, 0], normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], indices: [0, 1, 2, 0, 2, 3], material: 3 }),
    ],
    materials: [
      { name: 'ground', color: [0.5, 0.5, 0.5] },
      { name: 'finish', color: finish.color, emissive: finish.emissive, metallic: finish.metallic, roughness: finish.roughness },
      { name: 'own', color: [0.7, 0.2, 0.1], roughness: 0.6 },
      { name: 'card', color: [0.9, 0.8, 0.2], alphaMode: 'mask', alphaCutoff: 0.5, alpha: cardAlpha, doubleSided: true },
    ],
    statics: [{ mesh: 0 }, { mesh: 2, position: [2.2, 0.5, 0] }, { mesh: 3, position: [-2.2, 0, 0], visibility: 2 }],
    lights: [{ kind: 'directional', direction: [-0.2, -1, 0.9], color: [1, 0.95, 0.9], intensity: 3, castShadows: true }],
  };
}

interface Rig {
  engine: Engine;
  materials: Awaited<ReturnType<Engine['createScene']>>['materials'];
  /** Draws a frame of both views and returns its pixels and the bytes it uploaded. */
  draw(): { pixels: Uint8ClampedArray; bytes: number };
  close(): void;
}

async function rig(finish: Values, cardAlpha: number): Promise<Rig> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'medium', fixedDt: 1 / 60, maxDpr: 1, backend: BACKEND } as Parameters<typeof createEngine>[1]);
  engine.post.directOutput = false;
  engine.post.dither = 0;
  const scene = await engine.createScene(content(finish, cardAlpha), { mergeStatics: false });
  scene.add('shared', { position: [-0.6, 0.5, 0], tint: [1, 0.5, 0.5, 1] });
  scene.add('shared', { position: [0.8, 0.5, 0], tint: [0.5, 1, 0.5, 1] });
  const front = engine.createCamera(), side = engine.createCamera();
  lookAt(front, 0, 2.5, 6.5, 0, 0.5, 0);
  lookAt(side, 4.5, 3, 4.5, 0, 0.5, 0);
  const views = await engine.prepareViews(scene, [
    { camera: front, rect: { x: 0, y: 0, width: W / 2, height: H }, mask: 1 },
    { camera: side, rect: { x: W / 2, y: 0, width: W / 2, height: H }, mask: 1 },
  ]);
  let t = 0;
  return {
    engine, materials: scene.materials,
    draw() {
      engine.frameViews(scene, views, t += 16);
      return { pixels: readCanvas(canvas), bytes: engine.stats.uploadBytes };
    },
    close() { views.release(); scene.destroy(); engine.destroy(); canvas.remove(); },
  };
}

/** The settled picture of a scene built with these values. */
async function built(finish: Values, cardAlpha: number): Promise<Uint8ClampedArray> {
  const r = await rig(finish, cardAlpha);
  r.draw(); r.draw();
  const { pixels } = r.draw();
  r.close();
  return pixels;
}

/** Differing pixels of the left and right view. */
function halves(a: Uint8ClampedArray, b: Uint8ClampedArray): [number, number] {
  let left = 0, right = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 4;
    if (a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2]) { if (x < W / 2) left++; else right++; }
  }
  return [left, right];
}

/**
 * An edit adds a lobe material with more maps than a shader stage samples: it commits and draws, fitted as at
 * createScene (fake devices check which maps go; only a real device refuses the oversized pipeline).
 */
async function oversizedLobe(): Promise<void> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const errors: string[] = [];
  const engine = await createEngine(canvas, { tier: 'medium', backend: BACKEND, onError: (m: string) => errors.push(m) } as Parameters<typeof createEngine>[1]);
  const image = { width: 1, height: 1, data: new Uint8Array([200, 200, 255, 255]) };
  const usages = ['color', 'orm', 'orm', 'orm', 'orm', 'orm', 'color', 'normal', 'orm', 'emissive'] as const;
  const textures = usages.map((usage, i) => ({ name: `t${i}`, usage, image }));
  const panel = buildMesh({ name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3] });
  const scene = await engine.createScene({
    meshes: [panel], textures, statics: [{ mesh: 0 }],
    materials: [{ name: 'cloth', sheen: { color: [1, 1, 1], roughness: 0.5 }, clearcoat: { strength: 1 } }],
  }, { editable: true });
  const camera = engine.createCamera();
  lookAt(camera, 0, 0, 4, 0, 0, 0);
  const edit = scene.edit();
  edit.addMaterials([{
    name: 'full', colorTexture: 6, normalTexture: 7, ormTexture: 8, emissiveTexture: 9, emissive: [1, 1, 1],
    sheen: { color: [1, 1, 1], roughness: 0.5, colorTexture: 0, roughnessTexture: 1 }, diffuseRoughness: { roughness: 1, texture: 2 },
    iridescence: { strength: 1, strengthTexture: 3, thicknessTexture: 4 }, anisotropy: { strength: 0.5, texture: 5 },
    clearcoat: { strength: 1, strengthTexture: 1, roughnessTexture: 1 },
  }]);
  let end = 'pending';
  edit.commit().then(() => { end = 'committed'; }, (e: unknown) => { end = String(e); });
  for (let k = 0; k < 300 && end === 'pending'; k++) {
    engine.frame(scene, camera, k * 16);
    await new Promise((done) => setTimeout(done, 5));
  }
  engine.frame(scene, camera, 5000);
  await new Promise((done) => setTimeout(done, 100));
  check('an edit adds a lobe material with more maps than a stage samples',
    end === 'committed' && errors.length === 0 && engine.stats.gpuErrors === 0, { end, errors: errors.join(' | '), gpu: engine.stats.gpuErrors });
  engine.destroy();
  canvas.remove();
}

type Material = NonNullable<SceneContent['materials']>[number];
const FAMILIES: Record<string, Omit<Material, 'name'>> = {
  coat: { clearcoat: { strength: 1, roughness: 0.05, strengthTexture: 0 } },
  sheen: { sheen: { color: [0.2, 0.9, 1], roughness: 0.4, colorTexture: 1 } },
  iridescence: { iridescence: { strength: 1, thicknessMinimum: 200, thicknessMaximum: 500, strengthTexture: 0 } },
  anisotropy: { anisotropy: { strength: 0.9, rotation: 0.6 } },
  specular: { specular: { strength: 1, color: [3, 0.3, 0.3], colorTexture: 1 } },
};
const PLAIN: Material = { name: 'ball', color: [0.5, 0.25, 0.1], metallic: 0.3, roughness: 0.35 };
const ball = sphere(1, 48, 32);
const ballMesh = (name: string, material: number): ReturnType<typeof buildMesh> =>
  buildMesh({ name, positions: ball.positions, normals: ball.normals, uvs: ball.uvs, indices: ball.indices, material });

/** A picture of 4 × 4 texels in two tones, so that a map that is not sampled shows. */
const tones = (name: string, usage: 'orm' | 'color'): NonNullable<SceneContent['textures']>[number] => ({
  name, usage, image: { width: 4, height: 4, data: Uint8Array.from({ length: 64 }, (_, i) => (i % 4 === 3 ? 255 : (i >> 3) % 2 === 0 ? 255 : 90)) },
});

/**
 * The picture of a floor and a ball, and beside it a second ball with `material`: in the content, or with `byEdit`
 * brought by an edit to a scene whose content has plain materials only.
 */
async function balls(material: Material, byEdit: boolean): Promise<{ pixels: Uint8ClampedArray; errors: number; late: number }> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier: 'medium', fixedDt: 1 / 60, maxDpr: 1, backend: BACKEND } as Parameters<typeof createEngine>[1]);
  engine.post.directOutput = false;
  engine.post.dither = 0;
  const floor = buildMesh({ name: 'floor', positions: [-6, -1, -6, 6, -1, -6, 6, -1, 6, -6, -1, 6], indices: [0, 2, 1, 0, 3, 2] });
  const scene = await engine.createScene({
    meshes: [floor, ballMesh('first', 0), ...(byEdit ? [] : [ballMesh('second', 1)])],
    textures: [tones('mask', 'orm'), tones('tint', 'color')],
    materials: [PLAIN, ...(byEdit ? [] : [material])],
    statics: [{ mesh: 0 }, { mesh: 1, position: [-1.2, 0, 0] }, ...(byEdit ? [] : [{ mesh: 2, position: [1.2, 0, 0] }])],
    lights: [{ kind: 'directional', direction: [-0.3, -0.7, -0.6], color: [1, 0.95, 0.9], intensity: 3, castShadows: true }],
  }, { editable: true, mergeStatics: false });
  const camera = engine.createCamera();
  lookAt(camera, 0, 0.6, 4.5, 0, 0, 0);
  let t = 0;
  if (byEdit) {
    engine.frame(scene, camera, t += 16);
    const edit = scene.edit();
    const added = edit.addMaterials([material]);
    edit.addStatics([{ mesh: edit.addMeshes([ballMesh('second', added)]), position: [1.2, 0, 0] }]);
    let end = 'pending';
    edit.commit().then(() => { end = 'committed'; }, (e: unknown) => { end = String(e); });
    for (let k = 0; k < 600 && end === 'pending'; k++) {
      engine.frame(scene, camera, t += 16);
      await new Promise((done) => setTimeout(done, 5));
    }
    if (end !== 'committed') throw new Error(`${material.name}: the edit is ${end}`);
  }
  engine.frame(scene, camera, t += 16);
  engine.frame(scene, camera, t += 16);
  engine.frame(scene, camera, t += 16);
  const out = { pixels: readCanvas(canvas), errors: engine.stats.gpuErrors, late: engine.stats.lateCompiles };
  scene.destroy();
  engine.destroy();
  canvas.remove();
  return out;
}

/** Each optional material family, brought by an edit and from the start. */
async function families(): Promise<void> {
  const material = (name: string): Material => ({ ...PLAIN, ...FAMILIES[name], name });
  // Every edit before any build with one of the materials, so that the edits load the code and texts themselves.
  const edited = new Map<string, Awaited<ReturnType<typeof balls>>>();
  for (const name of Object.keys(FAMILIES)) edited.set(name, await balls(material(name), true));
  const plain = await balls({ ...PLAIN, name: 'plain' }, false);
  for (const [name, got] of edited) {
    const want = await balls(material(name), false);
    const d = diffImages(got.pixels, want.pixels, W), shows = diffImages(want.pixels, plain.pixels, W);
    check(`families: ${name}`, d.pixels === 0 && shows.pixels > 100 && got.errors === 0 && got.late === 0,
      { ...d, differsFromPlain: shows.pixels, gpu: got.errors, late: got.late });
  }
}

async function main(): Promise<void> {
  // First: nothing has loaded the text of a lobe or a coat on the page yet.
  await families();
  await oversizedLobe();
  const wantAfter = await built(AFTER, 1), wantGone = await built(AFTER, 0.25);
  const r = await rig(BEFORE, 1);
  check('backend', r.engine.backend === BACKEND, { backend: r.engine.backend, asked: BACKEND });
  r.draw(); r.draw();
  const first = r.draw();

  const finish = r.materials.finish;
  finish.color = AFTER.color; finish.emissive = AFTER.emissive; finish.metallic = AFTER.metallic; finish.roughness = AFTER.roughness;
  const edited = r.draw();
  const [left, right] = halves(edited.pixels, first.pixels);
  const d = diffImages(edited.pixels, wantAfter, W);
  check('finish', d.pixels === 0 && left > 100 && right > 100, { ...d, changedLeft: left, changedRight: right });
  const idle = r.draw();
  // One 48-byte block.
  check('idle', idle.bytes === first.bytes && edited.bytes === first.bytes + 48, { before: first.bytes, edit: edited.bytes, idle: idle.bytes });

  r.materials.card.alpha = 0.25;
  r.draw();
  const gone = r.draw();
  const g = diffImages(gone.pixels, wantGone, W), moved = diffImages(gone.pixels, wantAfter, W);
  check('coverage', g.pixels === 0 && moved.pixels > 200, { ...g, changed: moved.pixels });
  r.materials.card.alpha = 1;
  r.draw();
  const back = r.draw();
  const b = diffImages(back.pixels, wantAfter, W);
  check('and back', b.pixels === 0, { ...b });
  check('clean', r.engine.stats.lateCompiles === 0 && r.engine.stats.gpuErrors === 0, { late: r.engine.stats.lateCompiles, gpu: r.engine.stats.gpuErrors });
  // The last rig stays on the page, so a screenshot shows both views.
  finishChecks();
  const h = (globalThis as unknown as { __zorza: { frame: number } }).__zorza;
  const tick = (): void => { h.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => { const h = (globalThis as unknown as { __zorza: { error: string | null } }).__zorza; h.error = e instanceof Error ? `${e.message}\n${e.stack}` : String(e); });
