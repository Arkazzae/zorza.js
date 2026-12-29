// A commit that replaces many meshes copies the arena's row and mesh tables once (src/render/edit-arena.ts
// replaceInArena), not once for each replaced mesh, and never writes the tables the scene draws from.
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import { MESH_TABLES } from '../../src/render/edit-arena.ts';
import type { MeshDesc } from '../../src/scene-contract/content-types.ts';
import type { MeshArena } from '../../src/render/meshes.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { holdEditTimer } from '../support/edit-timer.ts';
import { installFakeWebGpu } from './fakes.ts';

beforeEach(holdEditTimer);

const COUNT = 5;
const quad = (name: string, x: number): MeshDesc =>
  buildMesh({ name, positions: [x - 1, -1, 0, x + 1, -1, 0, x + 1, 1, 0, x - 1, 1, 0], indices: [0, 1, 2, 0, 2, 3], uvs: [0, 1, 1, 1, 1, 0, 0, 0] });
const content = (): SceneContent => ({ meshes: Array.from({ length: COUNT }, (_, i) => quad(`m${i}`, i)), materials: [{ name: 'm' }] });

type Table = Uint8Array | Uint16Array | Uint32Array | Int32Array | Float32Array;
/** The arrays a replacement writes: every row table but `mesh`, and the per-mesh tables. */
function tables(arena: MeshArena<unknown>): Map<string, Table> {
  const out = new Map<string, Table>();
  for (const [key, value] of Object.entries(arena.geometry)) if (key !== 'count' && key !== 'mesh') out.set(`row ${key}`, value as Table);
  for (const key of MESH_TABLES) out.set(key, arena[key] as Table);
  return out;
}

/** Counts the copies (`slice`) taken of `of`'s arrays and of copies of them, until the returned function is called. */
function countCopies(of: ReadonlyMap<string, Table>): () => Map<string, number> {
  const proto = Object.getPrototypeOf(Uint8Array.prototype) as { slice: (this: Table, ...args: number[]) => Table };
  const slice = proto.slice, names = new Map<Table, string>(), counts = new Map<string, number>();
  for (const [name, table] of of) names.set(table, name);
  proto.slice = function (this: Table, ...args: number[]): Table {
    const copy = slice.apply(this, args), name = names.get(this);
    if (name !== undefined) {
      names.set(copy, name);
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    return copy;
  };
  return () => {
    proto.slice = slice;
    return counts;
  };
}

async function fakeWebGpu() {
  const fake = installFakeWebGpu();
  return { engine: await createEngine(fake.canvas, { tier: 'high' }), misuse: fake.misuse, restore: () => fake.restore() };
}

async function fakeWebGl() {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', fixedDt: 1 / 60, onError: () => {} });
  return { engine, misuse: fake.misuse, restore: () => {} };
}

for (const [backend, start] of [['webgpu', fakeWebGpu], ['webgl2', fakeWebGl]] as const) {
  test(`${backend}: a commit that replaces many meshes copies each table once and leaves the drawn ones alone`, async () => {
    const { engine, misuse, restore } = await start();
    try {
      const camera = engine.createCamera();
      const scene = await engine.createScene(content(), { editable: true });
      const arena = (scene.internal as unknown as { arena: MeshArena<unknown> }).arena;
      let clock = 0;
      // Twice, so that the second commit starts from the arrays the first one installed.
      for (const shift of [10, 20]) {
        const drawn = tables(arena), before = new Map([...drawn].map(([name, t]) => [name, [...t]]));
        const edit = scene.edit();
        for (let i = 0; i < COUNT; i++) edit.replaceMesh(i, quad(`m${i}`, i + shift));
        const stop = countCopies(drawn);
        const done = edit.commit();
        let counts: Map<string, number>;
        try {
          for (let k = 0; k < 20 && edit.state !== 'ready' && edit.state !== 'failed'; k++) await new Promise((r) => setImmediate(r));
        } finally {
          counts = stop();
        }
        for (const [name, t] of drawn) assert.deepEqual([...t], before.get(name), `${name} is as drawn until the publish point`);
        assert.equal(tables(arena).get('meshInfo'), drawn.get('meshInfo'));
        engine.frame(scene, camera, clock += 16);
        await done;
        assert.deepEqual([...counts].sort(), [...drawn.keys()].map((name) => [name, 1]).sort());
        const after = tables(arena);
        for (const [name, t] of drawn) {
          assert.notEqual(after.get(name), t, `${name} is a new array`);
          assert.deepEqual([...t], before.get(name), `${name} was never written`);
        }
        // Every mesh is the replaced one: its dequantisation offset moved with its positions.
        const aabbs = (scene.internal as unknown as { arena: MeshArena<unknown> }).arena.aabbs;
        const stride = aabbs.length / arena.submeshCount.length;
        for (let i = 0; i < COUNT; i++) assert.ok(Math.abs(aabbs[i * stride] - (i + shift - 1)) < 0.01, `mesh ${i} at ${aabbs[i * stride]}`);
      }
      assert.deepEqual(misuse, []);
      engine.destroy();
    } finally {
      restore();
    }
  });
}

/** The records of the live instances, as integers: what the GPU gets. */
const records = (scene: { internal: unknown }): number[] => {
  const set = (scene.internal as { dynamic: { recordsU32: Uint32Array } }).dynamic;
  return [...set.recordsU32];
};

for (const [backend, start] of [['webgpu', fakeWebGpu], ['webgl2', fakeWebGl]] as const) {
  test(`${backend}: replacing several meshes in one commit writes the records one commit a mesh writes`, async () => {
    const { engine, misuse, restore } = await start();
    try {
      const camera = engine.createCamera();
      let clock = 0;
      const build = async (commits: number[][]) => {
        const scene = await engine.createScene(content(), { editable: true });
        // Two instances of each mesh, in an order that mixes the meshes, one of them removed.
        const added = Array.from({ length: 2 * COUNT }, (_, k) => scene.add((k * 3) % COUNT, { position: [k, 0, -5] }));
        added.forEach((o, k) => o.uvScale.set(1 + k, 1));
        added[4].remove();
        engine.frame(scene, camera, clock += 16);
        const before = records(scene);
        for (const meshes of commits) {
          const edit = scene.edit();
          for (const i of meshes) edit.replaceMesh(i, quad(`m${i}`, i + 10 + i));
          const done = edit.commit();
          for (let k = 0; k < 20 && edit.state !== 'ready' && edit.state !== 'failed'; k++) await new Promise((r) => setImmediate(r));
          engine.frame(scene, camera, clock += 16);
          await done;
        }
        return { scene, before, after: records(scene) };
      };
      const together = await build([[0, 2, 3]]);
      const apart = await build([[0], [2], [3]]);
      assert.deepEqual(together.before, apart.before);
      assert.notDeepEqual(together.after, together.before, 'the replaced meshes dequantise differently');
      assert.deepEqual(together.after, apart.after);
      assert.deepEqual(misuse, []);
      engine.destroy();
    } finally {
      restore();
    }
  });
}
