// Material's live setters (src/scene/material-object.ts) on the fake WebGPU device and the call-recording WebGL 2
// context: which bytes of the material parameters a frame uploads, what shadows redraw, what is refused. Block offsets
// are written out from MaterialStruct's layout (12 floats, 48 bytes: baseColor.rgba, emissive.rgb + cutoff,
// roughness, metallic, normal scale, occlusion). examples/material-edit-check holds the pixels on a GPU.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt, type Engine, type Scene, type SceneContent } from '../../src/engine.ts';
import type { MaterialDesc, TextureDesc } from '../../src/scene-contract/content-types.ts';
import { INSTANCE_FLOATS, I_TINT } from '../../src/render/instance-layout.ts';
import { buildMaterialTables, type MaterialSet } from '../../src/render/materials.ts';
import { uploadMaterialParams } from '../../src/render/materials-webgpu.ts';
import type { SceneCore } from '../../src/render/backend.ts';
import { MaterialEntry } from '../../src/scene/material-object.ts';
import { createFakeGl, FakeCanvas, type FakeGl } from '../gpu/fake-gl.ts';
import { checkFrameAllocations } from '../support/frame-allocations.ts';
import { installFakeWebGpu } from './fakes.ts';

const quad = (name: string, material: number) => buildMesh({
  name, positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3], uvs: [0, 1, 1, 1, 1, 0, 0, 0], material,
});
const pixels: TextureDesc = { name: 'base', usage: 'color', image: { width: 2, height: 2, data: new Uint8Array(16).fill(200) } };

// Twelve materials, so that the first and the last are far enough apart for a single span to show.
const MATERIALS: MaterialDesc[] = [
  { name: 'finish', color: [0.5, 0.25, 0.125], roughness: 0.5 },
  { name: 'other', color: [0.75, 0.75, 0.75] },
  { name: 'leaves', alphaMode: 'mask', colorTexture: 0 },
  { name: 'pane', alphaMode: 'blend', alpha: 0.5 },
  { name: 'flat', unlit: true },
  { name: 'card', alphaMode: 'mask', colorTexture: 0, ormTexture: 1, impostor: { grid: 4 } },
  { name: 'glass', glass: { transmission: 1 } },
  { name: 'lacquer', clearcoat: { strength: 1 } },
  { name: 'f8' }, { name: 'f9' }, { name: 'f10' }, { name: 'last' },
];
const content = (): SceneContent => ({
  meshes: [quad('a', 0), quad('b', 1), quad('c', 2)],
  textures: [pixels, { ...pixels, name: 'normals', usage: 'orm' }],
  materials: MATERIALS,
  statics: [{ mesh: 0, position: [-2, 0, 0] }, { mesh: 1, position: [0, 0, 0] }, { mesh: 2, position: [2, 0, 0] }],
  lights: [{ kind: 'spot', position: [0, 3, 6], direction: [0, -0.4, -1], color: [1, 1, 1], intensity: 50, range: 30, innerAngle: 0.8, outerAngle: 1, castShadows: true }],
});

type Upload = [offset: number, bytes: number];
interface Started {
  engine: Engine;
  scene: Scene;
  set: MaterialSet;
  /** Draws a frame and returns the material parameter writes it made, as byte offsets and sizes in the table. */
  frame(): Upload[];
  stop(): void;
}

async function startWebGpu(options: { editable?: boolean } = {}): Promise<Started> {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { tier: 'high', fixedDt: 1 / 60 });
  const queue = (fake.device() as unknown as { queue: { writeBuffer: (...a: unknown[]) => void } }).queue;
  let writes: Upload[] = [];
  const write = queue.writeBuffer.bind(queue);
  queue.writeBuffer = (...a: unknown[]): void => {
    if ((a[0] as { label: string }).label === 'material params') writes.push([a[1] as number, a[4] as number]);
    write(...a);
  };
  const scene = await engine.createScene(content(), { mergeStatics: false, ...options });
  const camera = engine.createCamera();
  lookAt(camera, [0, 0, 8], [0, 0, 0]);
  let t = 0;
  return {
    engine, scene, set: (scene.internal as unknown as { materials: MaterialSet }).materials,
    frame() { writes = []; engine.frame(scene, camera, t += 16); return writes; },
    stop() { engine.destroy(); fake.restore(); },
  };
}

/** The texels of one table written, as byte ranges: a table is RGBA32F, 16 bytes a texel. */
function tableWrites(fake: FakeGl, from: number, texture: unknown): Upload[] {
  const out: Upload[] = [];
  let bound: unknown;
  for (const [name, ...args] of fake.calls.slice(from)) {
    if (name === 'bindTexture') bound = args[1];
    if (name === 'texSubImage2D' && bound === texture) {
      const [, , x, y, width, height] = args as number[];
      out.push([(y * 1024 + x) * 16, width * height * 16]);
    }
  }
  return out;
}

async function startWebGl(options: { editable?: boolean } = {}): Promise<Started> {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60 });
  const scene = await engine.createScene(content(), { mergeStatics: false, ...options });
  const camera = engine.createCamera();
  lookAt(camera, [0, 0, 8], [0, 0, 0]);
  const set = (scene.internal as unknown as { materials: MaterialSet<{ texture: { handle: unknown } }> }).materials;
  let t = 0;
  return {
    engine, scene, set,
    frame() {
      const from = fake.calls.length;
      engine.frame(scene, camera, t += 16);
      return tableWrites(fake, from, set.params.texture.handle);
    },
    stop() { engine.destroy(); },
  };
}

const BLOCK = 48;
const f32 = (...a: number[]): number[] => a.map(Math.fround);
/** Material i's parameter block in the scene's copy. */
const block = (set: MaterialSet, i: number): number[] => Array.from(set.data.subarray(i * 12, i * 12 + 12));

for (const [backend, start] of [['webgpu', startWebGpu], ['webgl2', startWebGl]] as const) {
  test(`${backend}: live values change their own floats, upload only the changed blocks, then nothing`, async () => {
    const s = await start();
    try {
      s.frame();
      const { materials } = s.scene;
      const before = MATERIALS.map((_, i) => block(s.set, i));
      const version = s.set.version;

      materials.finish.color = [0.1, 0.2, 0.3];
      materials.finish.emissive = '#ff0000';
      materials.finish.metallic = 1;
      materials.finish.roughness = 0.25;
      materials.finish.normalScale = 2;
      materials.finish.occlusionStrength = 0.5;
      assert.deepEqual(block(s.set, 0), f32(0.1, 0.2, 0.3, 1, 1, 0, 0, 0, 0.25, 1, 2, 0.5));
      assert.deepEqual(materials.finish.color, f32(0.1, 0.2, 0.3));
      assert.deepEqual(materials.finish.emissive, [1, 0, 0]);
      assert.equal(materials.finish.roughness, 0.25);
      assert.ok(s.set.version > version, 'the version goes up');
      assert.deepEqual(block(s.set, 1), before[1], 'an unrelated material keeps its block');
      assert.deepEqual(s.frame(), [[0, BLOCK]], 'one block');
      assert.deepEqual(s.frame(), [], 'an idle frame uploads nothing');

      // The same values again are no change.
      const seen = s.set.version;
      materials.finish.color = [0.1, 0.2, 0.3];
      materials.finish.roughness = 0.25;
      assert.equal(s.set.version, seen);
      assert.deepEqual(s.frame(), []);

      // Two distant materials upload two blocks, not what lies between them.
      materials.finish.roughness = 1;
      materials.last.roughness = 0.5;
      assert.deepEqual(s.frame(), [[0, BLOCK], [11 * BLOCK, BLOCK]]);
      // Neighbours go as one write.
      materials.finish.roughness = 0;
      materials.other.roughness = 0;
      materials.last.roughness = 0;
      assert.deepEqual(s.frame(), [[0, 2 * BLOCK], [11 * BLOCK, BLOCK]]);
      assert.deepEqual(s.frame(), []);
    } finally {
      s.stop();
    }
  });

  test(`${backend}: a shared finish changes for two views and two instances, and each tint stays`, async () => {
    const s = await start();
    try {
      // The tint is in the instance record; the finish is one block both instances index.
      const a = s.scene.add('a', { tint: [1, 0, 0, 1] }), b = s.scene.add('a', { tint: [0, 1, 0, 1] });
      const camera = s.engine.createCamera(), side = s.engine.createCamera();
      lookAt(camera, [0, 0, 8], [0, 0, 0]);
      lookAt(side, [4, 0, 8], [0, 0, 0]);
      const views = await s.engine.prepareViews(s.scene, [{ camera }, { camera: side }]);
      s.engine.frameViews(s.scene, views, 16);
      // Each instance's record holds its own tint; the finish is not in it.
      const { records, firstItem } = (s.scene.internal as unknown as { dynamic: { records: Float32Array; firstItem: Uint32Array } }).dynamic;
      const tints = (): number[][] => [a, b].map((h) => {
        const at = firstItem[h.slot] * INSTANCE_FLOATS + I_TINT;
        return Array.from(records.subarray(at, at + 4));
      });
      assert.deepEqual(tints(), [[1, 0, 0, 1], [0, 1, 0, 1]]);
      const before = records.slice();
      s.scene.materials.finish.color = [0, 0, 1];
      assert.deepEqual(records, before, 'no instance record changed');
      assert.deepEqual(tints(), [[1, 0, 0, 1], [0, 1, 0, 1]]);
      assert.equal(s.set.dirtyEnd - s.set.dirtyFirst, 12);
      s.engine.frameViews(s.scene, views, 32);
      assert.equal(s.set.dirtyEnd, 0, 'the first view uploads; the second finds nothing left');
      assert.deepEqual(block(s.set, 0).slice(0, 3), [0, 0, 1]);
      views.release();
    } finally {
      s.stop();
    }
  });

  test(`${backend}: a masked material's alpha redraws the cached shadows; other changes keep them`, async () => {
    const s = await start();
    try {
      s.frame();
      s.frame();
      const idle = (): number => { s.frame(); return s.engine.stats.shadowStaticRenders; };
      assert.equal(idle(), 0, 'cached');
      s.scene.materials.leaves.color = [1, 0, 0];
      s.scene.materials.finish.color = [1, 0, 0];
      s.scene.materials.pane.alpha = 0.25;
      assert.equal(idle(), 0, 'colour and blend changes move no coverage');
      s.scene.materials.leaves.alpha = 0.25;
      assert.ok(idle() > 0, 'masked coverage moved');
      assert.equal(idle(), 0, 'once');
    } finally {
      s.stop();
    }
  });

  test(`${backend}: what a material cannot show is refused, naming it`, async () => {
    const s = await start();
    try {
      s.frame();
      const m = s.scene.materials;
      const version = s.set.version;
      const data = s.set.data.slice();
      assert.throws(() => { m.finish.alpha = 0.5; }, /material 0 \(finish\)\.alpha: the material is opaque.*another pipeline/);
      assert.throws(() => { m.glass.alpha = 0.5; }, /material 6 \(glass\)\.alpha/);
      assert.throws(() => { m.flat.roughness = 0.5; }, /material 4 \(flat\)\.roughness: an unlit material/);
      assert.throws(() => { m.flat.emissive = [1, 1, 1]; }, /unlit/);
      assert.throws(() => { m.card.normalScale = 1; }, /material 5 \(card\)\.normalScale: an impostor/);
      assert.throws(() => m.card.occlusionStrength, /impostor/);
      assert.throws(() => { m.finish.roughness = 1.5; }, /material 0 \(finish\)\.roughness must be a number from 0 to 1, not 1\.5/);
      assert.throws(() => { m.finish.metallic = Number.NaN; }, /metallic/);
      assert.throws(() => { m.finish.normalScale = 1e40; }, /finite/);
      assert.throws(() => { (m.finish as { roughness: unknown }).roughness = '1'; }, /roughness/);
      assert.throws(() => { m.finish.color = 'red'; }, /material 0 \(finish\)\.color is 'red', not a colour/);
      assert.throws(() => { m.finish.color = [1, 0, 0, 1]; }, /alpha is a field of its own/);
      assert.throws(() => { m.finish.emissive = [1, 0]; }, /needs 3 numbers/);
      assert.throws(() => { m.finish.color = [1, Infinity, 0]; }, /non-finite/);
      assert.deepEqual(s.set.data, data, 'nothing was written');
      assert.equal(s.set.version, version);
      // Writing the value an opaque material already has is no change.
      m.finish.alpha = 1;
      assert.deepEqual(s.frame(), []);
      // Unlit colour, blend alpha, glass and clearcoat fields work.
      m.flat.color = '#000000';
      m.pane.alpha = 1;
      m.glass.color = [1, 0, 0];
      m.glass.roughness = 0.5;
      m.lacquer.metallic = 1;
      m.card.roughness = 0.5;
      assert.deepEqual([m.glass.roughness, m.lacquer.metallic, m.pane.alpha, m.card.roughness], [0.5, 1, 1, 0.5]);
    } finally {
      s.stop();
    }
  });

  test(`${backend}: a scene edit keeps live values, and a released material's handle fails`, async () => {
    const s = await start({ editable: true });
    try {
      s.frame();
      const finish = s.scene.materials.finish;
      finish.color = [0, 1, 0];
      const edit = s.scene.edit();
      edit.addMaterials([{ name: 'added' }]);
      const done = edit.commit();
      for (let k = 0; k < 6; k++) { await new Promise((r) => setImmediate(r)); s.frame(); }
      await done;
      assert.deepEqual(finish.color, [0, 1, 0]);
      s.scene.materials.added.roughness = 0.5;
      assert.equal(s.frame().length, 1);
      const release = s.scene.edit();
      release.release({ materials: [3] });
      const gone = s.scene.materials.pane;
      const released = release.commit();
      for (let k = 0; k < 6; k++) { await new Promise((r) => setImmediate(r)); s.frame(); }
      await released;
      assert.throws(() => { gone.roughness = 0; }, /not in the scene/);
    } finally {
      s.stop();
    }
  });
}

test('no allocation: a finish animated and uploaded every frame', () => {
  const set = {
    ...buildMaterialTables(Array.from({ length: 64 }, () => ({ color: [0.5, 0.5, 0.5] })), 0), count: 64, params: {} as GPUBuffer,
    dirtyFirst: 0, dirtyEnd: 0, version: 0,
  } as unknown as MaterialSet<GPUBuffer>;
  const core = { materials: set } as unknown as SceneCore;
  const first = new MaterialEntry(() => core, 0), last = new MaterialEntry(() => core, 63);
  const device = { queue: { writeBuffer: () => {} } } as unknown as GPUDevice;
  const values = [{} as unknown as number];
  values.length = 0;
  for (let k = 0; k < 64; k++) values.push(0.001 + k / 64);
  const colour = new Float64Array(3);
  checkFrameAllocations('two materials animated and uploaded', (frames) => {
    for (let f = 0; f < frames; f++) {
      colour[0] = values[f & 63];
      first.color = colour;
      first.roughness = values[f & 63];
      last.metallic = values[(f + 7) & 63];
      uploadMaterialParams(device, set);
    }
  }, 32 * 1024 / 2000, { frames: 2000 });
});
