// Selected model nodes (PackInput.nodes, TocModel.nodes): the author picks nodes by name or index at pack time, the
// packer makes each a joint, and the game poses one per placement and reads where it is. The references are worked
// out here from the glTF node transforms, point by point (fixtures.ts applyPoint), and share no code with the
// packer, src/anim or the attachment maths.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createClip, createCursors, sampleClip } from '../../src/anim/clip.ts';
import { createPose as createPoseFor } from '../../src/anim/pose.ts';
import { createSkeleton } from '../../src/anim/skeleton.ts';
import { validatePackToc, type PackToc } from '../../src/asset/pack-format.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import { decodeVertices } from '../../src/render/vertex-layout.ts';
import { buildPack, type BuildOptions, type PackInput, type PackResult } from '../../tools/pack/build.ts';
import { formatStats, inspectPack } from '../../tools/pack/report.ts';
import { GltfBuilder, TETRA_CORNERS, applyPoint, tetra } from './fixtures.ts';
import type { Trs, V3 } from './fixtures.ts';

const EXT = 'EXT_mesh_gpu_instancing';

/** The quaternion (x, y, z, w) of a turn by `angle` radians about a unit axis. */
function turn(axis: number[], angle: number): number[] {
  const s = Math.sin(angle / 2);
  return [axis[0] * s, axis[1] * s, axis[2] * s, Math.cos(angle / 2)];
}

/** a · b (b applied first). */
function qmul(a: number[], b: number[]): number[] {
  const [ax, ay, az, aw] = a, [bx, by, bz, bw] = b;
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}

/** A point through a chain of transforms, the innermost first. */
const through = (chain: Trs[], p: number[]): V3 => chain.reduce((q, trs) => applyPoint(trs, q), p) as V3;
const dist = (a: ArrayLike<number>, b: ArrayLike<number>): number => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

// A frame turned, scaled and moved, with a door leaf hung on an empty hinge and an empty camera mount on a turned,
// scaled post; a lamp stands apart with two nodes that share a name. Every transform is away from identity, so a
// wrong composition cannot hide.
const FRAME: Trs = { t: [2, 0, -1], r: turn([0, 1, 0], Math.PI / 6), s: [1.5, 1.5, 1.5] };
const HINGE: Trs = { t: [0.5, 0, 0.25], r: turn([0, 0, 1], 0.35) };
const LEAF: Trs = { t: [0.4, 0.1, 0] };
const POST: Trs = { t: [-1, 0.5, 0], r: turn([1, 0, 0], Math.PI / 4), s: [2, 2, 2] };
const MOUNT: Trs = { t: [0, 1, 0.5], r: turn([0, 1, 0], 0.2) };
const LAMP: Trs = { t: [-3, 0, 0] };
/** Where a clip (doorGlb's `swing`) turns the post at its two keys. */
const SWING = [turn([1, 0, 0], 0.1), turn([0, 0, 1], -0.6)];

interface DoorOptions {
  /** A clip that turns the post (SWING). */
  swing?: boolean;
  /** A clip that turns the mount, an empty, the same way. */
  swingMount?: boolean;
  /** EXT_mesh_gpu_instancing on the leaf. */
  instancedLeaf?: boolean;
}

/** The door model; `index` gives each named node's glTF index (the twins as 'Twin#1' and 'Twin#2'). */
function doorGlb(opts: DoorOptions = {}): { bytes: Uint8Array; index: Map<string, number> } {
  const g = new GltfBuilder();
  const m = tetra([0, 1, 2, 3]);
  const mesh = g.mesh({
    name: 'tetra',
    primitives: [{
      attributes: { POSITION: g.accessor(m.positions, 'VEC3', { minMax: true }), NORMAL: g.accessor(m.normals, 'VEC3'), TEXCOORD_0: g.accessor(m.uvs, 'VEC2') },
      indices: g.accessor(m.indices, 'SCALAR', { componentType: 5123 }),
    }],
  });
  const index = new Map<string, number>();
  const node = (key: string, name: string, trs: Trs, extra: Record<string, unknown> = {}): number => {
    const def: Record<string, unknown> = { name, ...extra };
    if (trs.t) def.translation = trs.t;
    if (trs.r) def.rotation = trs.r;
    if (trs.s) def.scale = trs.s;
    const i = g.node(def);
    index.set(key, i);
    return i;
  };
  const leafExtra: Record<string, unknown> = { mesh };
  if (opts.instancedLeaf) {
    leafExtra.extensions = { [EXT]: { attributes: { TRANSLATION: g.accessor([0, 0, 0, 0, 3, 0], 'VEC3') } } };
    g.json.extensionsUsed = [EXT];
    g.json.extensionsRequired = [EXT];
  }
  const leaf = node('Leaf', 'Leaf', LEAF, leafExtra);
  const hinge = node('Hinge', 'Hinge', HINGE, { children: [leaf] });
  const mount = node('Mount', 'Mount', MOUNT);
  const post = node('Post', 'Post', POST, { mesh, children: [mount] });
  const frame = node('Frame', 'Frame', FRAME, { mesh, children: [hinge, post] });
  const twin1 = node('Twin#1', 'Twin', { t: [0, 1, 0] }, { mesh });
  const twin2 = node('Twin#2', 'Twin', { t: [0, 2, 0] }, { mesh });
  const lamp = node('Lamp', 'Lamp', LAMP, { mesh, children: [twin1, twin2] });
  node('Spare', 'Spare', { t: [9, 9, 9] }, { mesh });
  if (opts.swing || opts.swingMount) {
    const times = g.accessor([0, 1], 'SCALAR', { minMax: true });
    const target = { node: opts.swing ? post : mount, path: 'rotation' };
    g.animation({ name: 'swing', samplers: [{ input: times, output: g.accessor(SWING.flat(), 'VEC4') }], channels: [{ sampler: 0, target }] });
  }
  g.scene([frame, lamp]);
  return { bytes: g.glb(), index };
}

const pack = (nodes: PackInput['nodes'], opts: DoorOptions = {}, options?: BuildOptions): PackResult =>
  buildPack([{ file: 'door.glb', bytes: doorGlb(opts).bytes, ...(nodes === undefined ? {} : { nodes }) }], options);

// ---------------------------------------------------------------------------
// Pack time

test('selected nodes become joints listed in selection order; geometry below a selected node follows it', async () => {
  const { index } = doorGlb();
  const r = pack(['Mount', index.get('Hinge') as number]);
  assert.deepEqual(r.warnings, []);
  const model = r.toc.models[0];
  assert.equal(model.skeleton, 0);
  const names = r.toc.skeletons[0].names;
  assert.deepEqual(model.nodes?.map((n) => [n.name, n.source, names[n.joint]]), [
    ['Mount', index.get('Mount'), 'Mount'],
    ['Hinge', index.get('Hinge'), 'Hinge'],
  ]);
  // The root, the two selected nodes and the transformed nodes above them (frame and post); nothing else.
  assert.deepEqual([...names].sort(), ['(root)', 'Frame', 'Hinge', 'Mount', 'Post']);
  assert.deepEqual(r.toc.meshes.map((m) => m.layout), ['skinned']);
  assert.deepEqual(r.stats.assets[0].selectedNodes, ['Mount', 'Hinge']);
  assert.deepEqual(r.stats.assets[0].nodeAnimation, { animatedNodes: 0, staticNodes: 2 });

  // Every leaf vertex follows the hinge; everything else stays on the root, which never moves.
  const p = await openPack(r.bytes);
  const content = await p.content();
  const mesh = content.meshes[0];
  const v = decodeVertices(mesh.layout, mesh.vertices, mesh.vertexCount, mesh.aabbMin, mesh.aabbMax, mesh.uvMin, mesh.uvMax);
  const hinge = names.indexOf('Hinge');
  const leafCorners = TETRA_CORNERS.map((c) => through([LEAF, HINGE, FRAME], c));
  let leafVertices = 0;
  for (let i = 0; i < mesh.vertexCount; i++) {
    const at = v.positions.subarray(i * 3, i * 3 + 3);
    const onLeaf = leafCorners.some((c) => dist(c, at) < 1e-3);
    assert.equal((v.joints as Uint8Array)[i * 4], onLeaf ? hinge : 0, `vertex ${i} at ${[...at]}`);
    if (onLeaf) leafVertices++;
  }
  assert.equal(leafVertices, 12);

  assert.match(formatStats(r.stats), /selected nodes: 0 'Mount', 1 'Hinge'/);
  assert.match(await inspectPack(r.bytes, 'door.bin'), new RegExp(`selected nodes: 0 'Mount' \\(node ${index.get('Mount')}, joint ${names.indexOf('Mount')}\\), 1 'Hinge'`));
});

test('without a selection, or with an empty one, the pack is byte for byte what it was', () => {
  const plain = pack(undefined), empty = pack([]);
  assert.equal(Buffer.compare(Buffer.from(plain.bytes), Buffer.from(empty.bytes)), 0);
  assert.equal(plain.toc.models[0].nodes, undefined);
  assert.equal(plain.toc.models[0].skeleton, -1);
  assert.deepEqual(plain.toc.meshes.map((m) => m.layout), ['static']);
  assert.deepEqual(plain.stats.assets[0].selectedNodes, []);
});

test('a selection that names no single node of the scene fails at pack time, naming the file and the selector', () => {
  const { index } = doorGlb();
  const twins = [index.get('Twin#1'), index.get('Twin#2')];
  const cases: [PackInput['nodes'], RegExp][] = [
    [['Nope'], /^GlbError: door\.glb: node selection: no node is named 'Nope'$/],
    [['Twin'], new RegExp(`^GlbError: door\\.glb: node selection: 2 nodes are named 'Twin' \\(indices ${twins.join(', ')}\\); select one by its index$`)],
    [['Spare'], new RegExp(`^GlbError: door\\.glb: node selection: selects node ${index.get('Spare')} \\('Spare'\\), which is not in the packed scene$`)],
    [[index.get('Spare') as number], /which is not in the packed scene$/],
    [[99], /^GlbError: door\.glb: node selection: selects node index 99; the file has 9 nodes$/],
    [[-1], /-1 is not a node index \(a non-negative integer\) or a name$/],
    [[1.5], /1\.5 is not a node index/],
    [[''], /selects a node by an empty name$/],
    [['Hinge', index.get('Hinge') as number], new RegExp(`selects node ${index.get('Hinge')} \\('Hinge'\\) twice \\(as 'Hinge' and as index ${index.get('Hinge')}\\)$`)],
  ];
  for (const [nodes, message] of cases) assert.throws(() => pack(nodes), message, JSON.stringify(nodes));
  // Selected one by one, by index, the twins are fine: the TOC lists both under their shared name.
  const r = pack(twins as number[]);
  assert.deepEqual(r.toc.models[0].nodes?.map((n) => [n.name, n.source]), [['Twin', twins[0]], ['Twin', twins[1]]]);
});

test('a selected node that is itself instanced fails; one below a selected node is baked per instance and follows it', () => {
  assert.throws(
    () => pack(['Leaf'], { instancedLeaf: true }),
    /^GlbError: door\.glb: node 'Leaf' is selected and uses EXT_mesh_gpu_instancing; a selected node that is itself instanced is not supported \(instanced nodes below a selected node are\)$/,
  );
  const r = pack(['Hinge'], { instancedLeaf: true });
  assert.deepEqual(r.toc.models[0].nodes?.map((n) => n.name), ['Hinge']);
  assert.equal(r.stats.assets[0].meshes[0].instances, 2);
});

/** A quad skinned to 'bone' below 'armature', and a 'prop' beside them. */
function skinnedGlb(): Uint8Array {
  const g = new GltfBuilder();
  const quad = { positions: [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0], normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1] };
  const skinned = g.mesh({
    primitives: [{
      attributes: {
        POSITION: g.accessor(quad.positions, 'VEC3'), NORMAL: g.accessor(quad.normals, 'VEC3'),
        JOINTS_0: g.accessor(new Array(16).fill(0), 'VEC4', { componentType: 5121 }), WEIGHTS_0: g.accessor([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0], 'VEC4'),
      },
      indices: g.accessor([0, 1, 2, 0, 2, 3], 'SCALAR', { componentType: 5123 }),
    }],
  });
  const m = tetra([0, 1, 2, 3]);
  const propMesh = g.mesh({ primitives: [{ attributes: { POSITION: g.accessor(m.positions, 'VEC3'), NORMAL: g.accessor(m.normals, 'VEC3') } }] });
  const prop = g.node({ name: 'prop', mesh: propMesh, translation: [3, 0, 0] });
  const tip = g.node({ name: 'tip', translation: [0, 1, 0] });
  const bone = g.node({ name: 'bone', translation: [0, 0.5, 0], children: [tip] });
  const armature = g.node({ name: 'armature', children: [bone] });
  const body = g.node({ name: 'body', mesh: skinned, skin: g.skin({ joints: [bone, tip] }) });
  g.scene([armature, body, prop]);
  return g.glb();
}

test('in a model with a skin, a selected node is a joint of that skin; any other node fails', () => {
  const plain = buildPack([{ file: 'actor.glb', bytes: skinnedGlb() }]);
  const r = buildPack([{ file: 'actor.glb', bytes: skinnedGlb(), nodes: ['tip', 'bone'] }]);
  const names = r.toc.skeletons[r.toc.models[0].skeleton].names;
  assert.deepEqual(r.toc.models[0].nodes?.map((n) => [n.name, names[n.joint]]), [['tip', 'tip'], ['bone', 'bone']]);
  // Nothing else changes: the selection only names joints the skin already has.
  assert.deepEqual(r.toc.meshes, plain.toc.meshes);
  assert.deepEqual(r.toc.skeletons, plain.toc.skeletons);
  for (const node of ['prop', 'armature']) {
    assert.throws(
      () => buildPack([{ file: 'actor.glb', bytes: skinnedGlb(), nodes: [node] }]),
      new RegExp(`^GlbError: actor\\.glb: node selection: node \\d+ \\('${node}'\\) is not a joint of the model's skin; in a model with a skin only that skin's joints can be selected$`),
    );
  }
});

test('with node animation off, clips move no selected node, and the rest of the model is packed at rest', () => {
  const r = pack(['Mount'], { swing: true }, { nodeAnimation: false });
  assert.deepEqual(r.warnings, [
    "door.glb: node animation is switched off: 1 animated nodes ('Post') are packed at rest, as static geometry",
    "door.glb: animations[0] ('swing') animates 1 channels of nodes that are not joints; ignored",
  ]);
  assert.deepEqual(r.toc.clips, []);
  assert.deepEqual(r.toc.models[0].nodes?.map((n) => n.name), ['Mount']);
  // With node animation on, the post is a moving joint and its clip is packed.
  const on = pack(['Mount'], { swing: true });
  assert.deepEqual(on.warnings, []);
  assert.deepEqual(on.stats.assets[0].nodeAnimation, { animatedNodes: 1, staticNodes: 1 });
  assert.equal(on.toc.clips.length, 1);
});

test('a clip that moves a selected empty is packed on its joint; unselected, the empty moves nothing and its channel is dropped', async () => {
  const unselected = pack(undefined, { swingMount: true });
  assert.deepEqual(unselected.toc.clips, []);
  assert.deepEqual(unselected.warnings, ["door.glb: animations[0] ('swing') animates 1 channels of nodes that are not joints; ignored"]);

  const r = pack(['Mount'], { swingMount: true });
  assert.deepEqual(r.warnings, []);
  assert.equal(r.toc.clips.length, 1);
  const p = await openPack(r.bytes);
  const mount = (r.toc.models[0].nodes ?? [])[0].joint;
  assert.equal(r.toc.skeletons[0].names[mount], 'Mount');
  const skeleton = createSkeleton(await p.skeleton(0));
  const data = await p.clip(r.toc.models[0].clips[0]);
  assert.deepEqual([...data.channelJoint], [mount]);
  const clip = createClip(skeleton, data);
  const pose = createPoseFor(skeleton.jointCount);
  sampleClip(clip, createCursors(clip), 1, pose, null);
  const q = pose.r.subarray(mount * 4, mount * 4 + 4);
  assert.ok(Math.abs(Math.abs(q[0] * SWING[1][0] + q[1] * SWING[1][1] + q[2] * SWING[1][2] + q[3] * SWING[1][3]) - 1) < 1e-6);
});

test('the reader rejects a TOC whose selected nodes do not fit its skeleton', () => {
  const r = pack(['Hinge', 'Mount']);
  const tocEnd = 32;
  const edit = (change: (toc: any) => void): PackToc => {
    const toc = JSON.parse(JSON.stringify(r.toc));
    change(toc);
    return validatePackToc(toc, tocEnd);
  };
  assert.doesNotThrow(() => edit(() => {}));
  const cases: [(toc: any) => void, RegExp][] = [
    [(t) => { t.models[0].nodes[0].joint = t.skeletons[0].jointCount; }, /models\[0\]\.nodes\[0\]\.joint: expected an integer in \[0, 4\]/],
    [(t) => { t.models[0].nodes = []; }, /models\[0\]\.nodes: is empty; a model without selected nodes leaves it out/],
    [(t) => { t.models[0].nodes[1].source = t.models[0].nodes[0].source; }, /models\[0\]\.nodes\[1\]\.source: node \d+ is selected twice/],
    [(t) => { t.models[0].nodes[0].name = 3; }, /models\[0\]\.nodes\[0\]\.name: expected a string/],
    [(t) => { t.models[0].nodes = {}; }, /models\[0\]\.nodes: expected an array/],
  ];
  for (const [change, message] of cases) assert.throws(() => edit(change), message);
  const unskinned = JSON.parse(JSON.stringify(pack(undefined).toc));
  unskinned.models[0].nodes = [{ name: 'Hinge', source: 1, joint: 0 }];
  assert.throws(() => validatePackToc(unskinned, tocEnd), /models\[0\]\.nodes: selects nodes in a model without a skeleton/);
});
