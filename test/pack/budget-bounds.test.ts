// Work and memory a small file can ask of buildPack, the hostile-input review's acceptance cases with their bounds.
// Each case runs in a worker. Its bound is CPU time of the worker's thread in buildPack, so a busy host does not fail
// it: before the budget a case ran far past its bound. A case still running at ten times its bound of wall time is
// stopped and fails (its memory goes with the worker). A fix may refuse the file (GlbError) or pack it within the bound;
// either passes. Each file is also built at a small size as a control, which packs well within the same bound: the
// failures come from the size, not from a malformed file.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { meshoptFile } from './budget-probe.ts';
import { GltfBuilder } from './fixtures.ts';

type Outcome = { result: string; message?: string; ms: number; cpuMs: number };
function bounded(bytes: Uint8Array, ms: number): Promise<Outcome> {
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL('./budget-worker.ts', import.meta.url), { workerData: { inputs: [{ file: 'f.glb', bytes }], options: {} } });
    let t0 = 0, timer: ReturnType<typeof setTimeout> | undefined;
    // The wall clock starts when the worker has loaded the packer and calls buildPack.
    w.on('message', (m) => {
      if (m.ready) { t0 = performance.now(); timer = setTimeout(() => { void w.terminate(); resolve({ result: 'timeout', ms: 10 * ms, cpuMs: NaN }); }, 10 * ms); return; }
      clearTimeout(timer); void w.terminate(); resolve({ ...m, ms: performance.now() - t0 });
    });
    w.once('error', (e) => { clearTimeout(timer); reject(e); });
  });
}
const say = (r: Outcome, bytes: Uint8Array, bound: number): string =>
  `${r.result} after ${Math.round(r.cpuMs)} ms of CPU (bound ${bound} ms), ${Math.round(r.ms)} ms of wall time, from a ${bytes.length}-byte file ${r.message ?? ''}`;
const withinBound = async (bytes: Uint8Array, ms: number): Promise<void> => {
  const r = await bounded(bytes, ms);
  assert.ok((r.result === 'GlbError' || r.result === 'packed') && r.cpuMs <= ms, say(r, bytes, ms));
};
const packsWithin = async (bytes: Uint8Array, ms: number): Promise<void> => {
  const r = await bounded(bytes, ms);
  assert.equal(r.result, 'packed', say(r, bytes, ms));
  assert.ok(r.cpuMs <= ms, say(r, bytes, ms));
};

const triangleMesh = (g: GltfBuilder, verts = 3): number => {
  const p: number[] = [], n: number[] = [];
  for (let i = 0; i < verts; i++) { p.push(Math.cos(i), Math.sin(i), i * 1e-3); n.push(0, 0, 1); }
  return g.mesh({ primitives: [{ attributes: { POSITION: g.accessor(p, 'VEC3'), NORMAL: g.accessor(n, 'VEC3') } }] });
};

/** A POSITION accessor with `count` vertices, no bufferView and one sparse value: the rest are implicit zeros. */
function sparseFile(count: number): Uint8Array {
  const g = new GltfBuilder();
  const idx = g.bufferView(new Uint8Array(4)), val = g.bufferView(new Uint8Array(new Float32Array([1, 2, 3]).buffer));
  g.json.accessors = [{ componentType: 5126, type: 'VEC3', count, sparse: { count: 1, indices: { bufferView: idx, componentType: 5125 }, values: { bufferView: val } } }];
  g.scene([g.node({ mesh: g.mesh({ primitives: [{ attributes: { POSITION: 0 } }] }) })]);
  return g.glb();
}
/** EXT_mesh_gpu_instancing whose only attribute is a custom one with `count` elements and no bufferView. */
function instancingFile(count: number): Uint8Array {
  const g = new GltfBuilder();
  const mesh = triangleMesh(g);
  g.json.accessors.push({ componentType: 5126, type: 'SCALAR', count });
  g.scene([g.node({ mesh, extensions: { EXT_mesh_gpu_instancing: { attributes: { _ID: g.json.accessors.length - 1 } } } })]);
  g.json.extensionsUsed = ['EXT_mesh_gpu_instancing'];
  return g.glb();
}
/** `nodes` root nodes that all name one 999-vertex mesh. */
function fanoutFile(nodes: number): Uint8Array {
  const g = new GltfBuilder();
  const mesh = triangleMesh(g, 999);
  const roots: number[] = [];
  for (let k = 0; k < nodes; k++) roots.push(g.node({ mesh }));
  g.scene(roots);
  return g.glb();
}
/** A 999-vertex mesh with `targets` empty morph targets. */
function morphFile(targets: number): Uint8Array {
  const g = new GltfBuilder();
  const p: number[] = [], n: number[] = [];
  for (let i = 0; i < 999; i++) { p.push(Math.cos(i), Math.sin(i), 0); n.push(0, 0, 1); }
  g.scene([g.node({ mesh: g.mesh({ primitives: [{ attributes: { POSITION: g.accessor(p, 'VEC3'), NORMAL: g.accessor(n, 'VEC3') }, targets: Array.from({ length: targets }, () => ({})) }] }) })]);
  return g.glb();
}
/** A child node rotated by a two-key clip whose last key is at `seconds`. */
function longClipFile(seconds: number): Uint8Array {
  const g = new GltfBuilder();
  const mesh = triangleMesh(g);
  const lid = g.node({ name: 'lid', mesh, translation: [0, 1, 0] });
  const base = g.node({ name: 'base', mesh, children: [lid] });
  g.animation({ channels: [{ sampler: 0, target: { node: lid, path: 'rotation' } }], samplers: [{ input: g.accessor([0, seconds], 'SCALAR'), output: g.accessor([0, 0, 0, 1, 0.7071068, 0, 0, 0.7071068], 'VEC4') }] });
  g.scene([base]);
  return g.glb();
}
/** One drawable primitive and `n` points primitives (mode 7), each giving its own warning. */
function warningsFile(n: number): Uint8Array {
  const g = new GltfBuilder();
  const pos = g.accessor([0, 0, 0, 1, 0, 0, 0, 1, 0], 'VEC3');
  const prims: unknown[] = [{ attributes: { POSITION: pos } }];
  for (let i = 0; i < n; i++) prims.push({ attributes: { POSITION: pos }, mode: 7 });
  g.scene([g.node({ mesh: g.mesh({ primitives: prims }) })]);
  return g.glb();
}
/** One triangle with 65,535 empty morph targets, placed by `nodes` nodes: a weight per target per node. */
function morphedNodesFile(nodes: number): Uint8Array {
  const g = new GltfBuilder();
  const mesh = g.mesh({ primitives: [{ attributes: { POSITION: g.accessor([0, 0, 0, 1, 0, 0, 0, 1, 0], 'VEC3') }, targets: Array.from({ length: 65535 }, () => ({})) }] });
  const roots: number[] = [];
  for (let k = 0; k < nodes; k++) roots.push(g.node({ mesh }));
  g.scene(roots);
  return g.glb();
}
/** A chain of `n` nodes below a skin's joint, each placing one triangle: every one of them is under a joint. */
function underJointFile(n: number): Uint8Array {
  const g = new GltfBuilder();
  const mesh = triangleMesh(g);
  const j = g.accessor([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], 'VEC4', { componentType: 5121 }), w = g.accessor([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0], 'VEC4');
  const skinned = g.mesh({ primitives: [{ attributes: { ...g.json.meshes[mesh].primitives[0].attributes, JOINTS_0: j, WEIGHTS_0: w } }] });
  const joint = g.node({ name: 'bone', children: [1] });
  for (let k = 0; k < n; k++) g.node(k + 1 < n ? { mesh, children: [k + 2] } : { mesh });
  const skin = g.skin({ joints: [joint] });
  g.scene([joint, g.node({ mesh: skinned, skin })]);
  return g.glb();
}
/** A chain of `n` nodes, the last with a mesh. */
function chainFile(n: number): Uint8Array {
  const g = new GltfBuilder();
  const mesh = triangleMesh(g);
  for (let k = 0; k < n; k++) g.node(k + 1 < n ? { children: [k + 1] } : { mesh });
  g.scene([0]);
  return g.glb();
}

test('controls: the same files at small sizes pack within the bounds below', async () => {
  await packsWithin(sparseFile(3 * 1024), 1500);
  await packsWithin(instancingFile(64), 2000);
  await packsWithin(fanoutFile(16), 3000);
  await packsWithin(morphFile(4), 2000);
  await packsWithin(longClipFile(2), 2000);
  await packsWithin(chainFile(200), 2000);
  await packsWithin(meshoptFile(1), 2000);
  await packsWithin(warningsFile(100), 3000);
  await packsWithin(morphedNodesFile(2), 2000);
});

test('a sparse POSITION without bufferView cannot claim 6 million vertices from 516 bytes', async () => {
  await withinBound(sparseFile(3 * 2 ** 21), 1500);
});

test('EXT_mesh_gpu_instancing cannot ask for a million instances with a custom attribute that has no bytes', async () => {
  await withinBound(instancingFile(2 ** 20), 2000);
});

test('plain nodes sharing one mesh cannot bake 67 million vertices from a small file', async () => {
  const bytes = fanoutFile(67200);
  const r = await bounded(bytes, 3000);
  assert.equal(r.result, 'GlbError', say(r, bytes, 3000));
  assert.ok(r.cpuMs <= 3000, say(r, bytes, 3000));
});

test('empty morph targets cannot multiply a mesh: 16,384 targets of {} on 999 vertices', async () => {
  await withinBound(morphFile(16384), 2000);
});

test('a clip whose last key is at 300,000 s does not make the pose bounds sample it 60 times a second', async () => {
  await withinBound(longClipFile(3e5), 2000);
});

test('a chain of 64,000 nodes is read in linear time (glb.ts readNodes walked to the root from every node)', async () => {
  await withinBound(chainFile(64000), 2000);
});

test('buffer views sharing one meshopt stream are decoded once: 256 views of 4 MiB from one 4 KB stream', async () => {
  await withinBound(meshoptFile(256), 2000);
});

test('20,000 distinct warnings cost linear time (build.ts warn de-duplicated with Array.includes)', async () => {
  await withinBound(warningsFile(20000), 3000);
});

test('40,000 nodes under a joint are found in linear time (build.ts walked to the root from every mesh node)', async () => {
  await withinBound(underJointFile(40000), 8000);
});

test('a mesh of 65,535 morph targets placed by 2,000 nodes cannot ask for a weight per target per node', async () => {
  await withinBound(morphedNodesFile(2000), 2000);
});

/**
 * A skinned character of `joints` joints in a chain, a triangle on each, with `clips` clips of `seconds`: every joint
 * keyed in translation, rotation and scale, 30 times a second, all on one list of times a clip, as exporters bake them.
 * `times` replaces the list, for a clip of one channel.
 */
function character(joints: number, clips: number, seconds: number, times?: Float32Array): Uint8Array {
  const g = new GltfBuilder(), keys = times ?? Float32Array.from({ length: Math.round(seconds * 30) + 1 }, (_, f) => f / 30);
  const nodes = Array.from({ length: joints }, (_, i) => g.node({ name: `bone${i}`, translation: [0, i ? 0.1 : 0, 0] }));
  nodes.forEach((n, i) => { if (i + 1 < joints) g.json.nodes[n].children = [nodes[i + 1]]; });
  const each = (length: number, value: (i: number) => number[]): number[] => Array.from({ length }, (_, i) => value(i)).flat();
  const inverse = g.accessor(each(joints, (i) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, -0.1 * i, 0, 1]), 'MAT4');
  const skin = g.skin({ joints: nodes, inverseBindMatrices: inverse });
  const vertices = joints * 3;
  const mesh = g.mesh({ primitives: [{ attributes: {
    POSITION: g.accessor(each(joints, (i) => [0, i * 0.1, 0, 0.1, i * 0.1, 0, 0, i * 0.1 + 0.05, 0.1]), 'VEC3', { minMax: true }),
    NORMAL: g.accessor(each(vertices, () => [0, 0, 1]), 'VEC3'),
    JOINTS_0: g.accessor(each(vertices, (i) => [Math.floor(i / 3), 0, 0, 0]), 'VEC4', { componentType: 5121 }),
    WEIGHTS_0: g.accessor(each(vertices, () => [1, 0, 0, 0]), 'VEC4'),
  } }] });
  g.scene([nodes[0], g.node({ mesh, skin })]);
  const values = {
    translation: ['VEC3', each(keys.length, () => [0, 0.1, 0])],
    rotation: ['VEC4', each(keys.length, () => [0, 0, 0, 1])],
    scale: ['VEC3', each(keys.length, () => [1, 1, 1])],
  } as const;
  for (let c = 0; c < clips; c++) {
    const input = g.accessor(keys, 'SCALAR', { minMax: true }), samplers: object[] = [], channels: object[] = [];
    for (const node of times ? nodes.slice(0, 1) : nodes) {
      for (const path of times ? ['translation'] as const : ['translation', 'rotation', 'scale'] as const) {
        const [type, value] = values[path];
        channels.push({ sampler: samplers.push({ input, output: g.accessor(value, type) }) - 1, target: { node, path } });
      }
    }
    g.animation({ name: `clip${c}`, samplers, channels });
  }
  return g.glb();
}

test('a character of 65 joints and 60 clips packs: a time its channels share is posed, and charged, once', async () => {
  await packsWithin(character(65, 60, 2.5), 60_000);
});

test('a clip 300,000 seconds long, or of a million different key times, is refused', async () => {
  for (const bytes of [
    character(65, 1, 0, Float32Array.of(0, 300_000)),
    character(65, 1, 0, Float32Array.from({ length: 1 << 20 }, (_, k) => k / (1 << 20))),
  ]) {
    const r = await bounded(bytes, 5000);
    assert.equal(r.result, 'GlbError', say(r, bytes, 5000));
    assert.match(r.message!, /sampling the clips of skeleton/);
  }
});
