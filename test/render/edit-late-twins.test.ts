// A mesh with stretch rows that the build merged everywhere, so never uploaded, and that a scene edit then places
// again: every row that draws it, the stretch ones too, has to name where the edit wrote its bytes. The fakes keep no
// bytes, so the buffers are kept here and each indexed draw of the mesh is read back from them.
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Scene, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import type { MeshDesc } from '../../src/scene-contract/content-types.ts';
import { holdEditTimer } from '../support/edit-timer.ts';
import { installFakeWebGpu } from './fakes.ts';

beforeEach(holdEditTimer);

type StaticDesc = NonNullable<SceneContent['statics']>[number];
type Any = any;

/** The wall: 1 × 3 m with a notched top, so that it has 4 triangles, which nothing else in the scene has. */
const wall = (): MeshDesc => buildMesh({ name: 'wall', positions: [0, 0, 0, 1, 0, 0, 1, 3, 0, 0.5, 2, 0, 0, 3, 0, 0.25, 1, 0],
  indices: [0, 1, 5, 1, 2, 3, 1, 3, 5, 3, 4, 5], stretch: true });
const quad = (name: string, w: number): MeshDesc => buildMesh({ name, positions: [0, 0, 0, w, 0, 0, w, w, 0, 0, w, 0], indices: [0, 1, 2, 0, 2, 3] });

/**
 * A tile and a mark placed twice each (so instanced and uploaded), and the wall placed once (so merged, and never
 * uploaded). The mark comes after the wall, so the rows the build gave the wall point at the mark's bytes.
 */
const content = (place: Partial<StaticDesc>, pieces: MeshDesc[] = []): SceneContent => ({
  meshes: [quad('tile', 4), wall(), quad('mark', 2), ...pieces], materials: [{ name: 'm' }],
  statics: [{ mesh: 0 }, { mesh: 0, position: [4, 0, 0] }, { mesh: 2, position: [8, 0, 0] }, { mesh: 2, position: [12, 0, 0] },
    ...pieces.map((_, k) => ({ mesh: k + 3, position: [0, 1.5, k + 1] })), { mesh: 1, position: [4, 0, 2], ...place }],
} as SceneContent);

/** Every indexed draw of the wall in one frame: the vertices it reads that are not the wall's, and draws past a buffer. */
interface Seen { draws: number; wrong: string[] }

/** Reads one draw of 12 indices back from the live bytes. */
function read(seen: Seen, mesh: MeshDesc, indices: Uint8Array, wide: boolean, first: number, base: number, vertices: Uint8Array, offset: number, stride: number): void {
  seen.draws++;
  const size = wide ? 4 : 2;
  if ((first + 12) * size > indices.byteLength) { seen.wrong.push(`indices from ${first} of ${indices.byteLength / size}`); return; }
  const at = new DataView(indices.buffer, indices.byteOffset + first * size);
  const own = new Uint16Array(mesh.indices.buffer, mesh.indices.byteOffset, 12);
  for (let k = 0; k < 12; k++) {
    const v = wide ? at.getUint32(k * 4, true) : at.getUint16(k * 2, true), from = offset + (v + base) * stride;
    const got = vertices.subarray(from, from + stride).join(), want = mesh.vertices.subarray(own[k] * stride, (own[k] + 1) * stride).join();
    if (got !== want) { seen.wrong.push(`corner ${k} from index ${first}, vertex ${v} + ${base}`); return; }
  }
}

/** Wraps the fake device (installed before) so that buffers keep their bytes and draws are listed. */
function record(seen: Seen, mesh: MeshDesc, on: () => boolean): void {
  const gpu = (navigator as Any).gpu, ask = gpu.requestAdapter;
  gpu.requestAdapter = async () => {
    const adapter = await ask(), make = adapter.requestDevice;
    adapter.requestDevice = async (d: Any) => {
      const device = await make(d), { createBuffer, createCommandEncoder, createRenderBundleEncoder } = device, queue = device.queue, { writeBuffer } = queue;
      device.createBuffer = (desc: Any) => {
        const b = createBuffer(desc);
        // The start's test draw reads its pixel back through the fake's own range.
        if (desc.label === 'zorza.probe') return b;
        b.bytes = new Uint8Array(desc.size);
        b.getMappedRange = () => b.bytes.buffer;
        return b;
      };
      queue.writeBuffer = (b: Any, offset: number, data: Any, dataOffset = 0, size?: number) => {
        const unit = data.BYTES_PER_ELEMENT ?? 1;
        const src = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data as ArrayBuffer);
        const from = dataOffset * unit;
        b.bytes.set(src.subarray(from, size === undefined ? src.byteLength : from + size * unit), offset);
        writeBuffer.call(queue, b, offset, data, dataOffset, size);
      };
      const listen = (target: Any): Any => {
        let index: Any = null, vertex: Any = null, stride = 0;
        const { setPipeline, setIndexBuffer, setVertexBuffer, drawIndexed, executeBundles } = target;
        target.setPipeline = (p: Any) => { setPipeline(p); stride = p.desc?.vertex.buffers?.[0]?.arrayStride ?? 0; };
        target.setIndexBuffer = (b: Any, format: string, offset = 0) => { setIndexBuffer(b); index = { b, wide: format === 'uint32', offset }; };
        target.setVertexBuffer = (slot: number, b: Any, offset = 0) => { setVertexBuffer(slot, b); if (slot === 0) vertex = { b, offset }; };
        const draws: (() => void)[] = [];
        target.drawIndexed = (count: number, instances = 1, first = 0, base = 0, firstInstance = 0) => {
          drawIndexed(count, instances, first, base, firstInstance);
          if (count !== 12) return;
          const i = index, v = vertex, s = stride;
          draws.push(() => read(seen, mesh, i.b.bytes.subarray(i.offset), i.wide, first, base, v.b.bytes, v.offset, s));
        };
        target.executeBundles = (bundles: Any[]) => { executeBundles(bundles); for (const b of bundles) draws.push(...b.draws); };
        target.draws = draws;
        return target;
      };
      device.createRenderPipelineAsync = ((was) => async (desc: Any) => Object.assign(await was(desc), { desc }))(device.createRenderPipelineAsync.bind(device));
      device.createRenderBundleEncoder = (desc: Any) => {
        const e = listen(createRenderBundleEncoder(desc)), { finish } = e;
        e.finish = () => Object.assign(finish(), { draws: e.draws });
        return e;
      };
      device.createCommandEncoder = (desc: Any) => {
        const e = createCommandEncoder(desc), { beginRenderPass } = e;
        e.beginRenderPass = (p: Any) => {
          const pass = listen(beginRenderPass(p)), { end } = pass;
          pass.end = () => { end(); if (on() && String(p.label).startsWith('forward')) for (const draw of pass.draws) draw(); };
          return pass;
        };
        return e;
      };
      return device;
    };
    return adapter;
  };
}

/** Builds the scene, places `again` by an edit, spawns the wall if asked, and reads the wall's draws of the next frame. */
async function run(built: SceneContent, again: StaticDesc, spawn: boolean, options: SceneOptions = {}): Promise<Seen> {
  const fake = installFakeWebGpu(), seen: Seen = { draws: 0, wrong: [] };
  let on = false;
  record(seen, built.meshes[1], () => on);
  try {
    const engine = await createEngine(fake.canvas, { tier: 'medium', fixedDt: 1 / 60 }), camera = engine.createCamera({ position: [6, 3, 40], target: [6, 3, 0], fovY: 1 });
    const scene: Scene = await engine.createScene(built, { editable: true, ...options });
    engine.frame(scene, camera, 16);
    const edit = scene.edit();
    edit.addStatics([again]);
    const done = edit.commit({ budgetMs: 1e9 });
    for (let k = 0; k < 400 && edit.state !== 'ready' && edit.state !== 'failed' && edit.state !== 'published'; k++) await new Promise((r) => setImmediate(r));
    engine.frame(scene, camera, 32);
    await done;
    if (spawn) scene.add(1, { position: [4, 0, 6] });
    on = true;
    engine.frame(scene, camera, 48);
    engine.destroy();
    return seen;
  } finally {
    fake.restore();
  }
}

/** `n` unique strips of 14,000 vertices: their merged mesh takes 32-bit indices, so few 16-bit ones lie behind the wall. */
function strips(n: number): MeshDesc[] {
  const vertices = 14_000, positions = new Float32Array(vertices * 3), indices = new Uint32Array((vertices - 2) * 3);
  for (let i = 0; i < vertices; i++) positions.set([(i >> 1) / 1000, -1, i & 1], i * 3);
  for (let i = 0; i < vertices - 2; i++) indices.set([i, i + 1, i + 2], i * 3);
  return Array.from({ length: n }, (_, k) => buildMesh({ name: `strip${k}`, positions, indices }));
}

const second: StaticDesc = { mesh: 1, position: [8, 0, 2] };
const cases = [
  ['a wall built 2 m wide', { scale: [2, 1, 1] }, false, []],
  ['a wall built unscaled and then spawned', {}, true, []],
  ['a wall built 2 m wide beside 32-bit merged statics', { scale: [2, 1, 1] }, false, strips(5)],
] as const;

for (const [name, place, spawn, pieces] of cases) {
  test(`webgpu: ${name} draws its own bytes after an edit places it again`, async () => {
    const seen = await run(content(place as Partial<StaticDesc>, [...pieces]), second, spawn);
    assert.ok(seen.draws >= 1, 'the wall is drawn');
    assert.deepEqual(seen.wrong, []);
  });
}
