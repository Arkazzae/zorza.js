// Rigid node animation: a model whose clips move plain nodes is packed as one
// skinned mesh on a skeleton made from those nodes. The proof is geometric and
// uses the runtime as it is: the packed skeleton and clips go through
// src/anim (clip sampling, hierarchy, skinning matrices), the matrices are
// applied to the packed vertices, and every vertex must be where the glTF node
// hierarchy puts it at that time. The reference is worked out here from the
// glTF specification, point by point, and shares no code with the packer or
// with src/anim.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createClip, createCursors, sampleClip } from '../../src/anim/clip.ts';
import type { AnimClip } from '../../src/anim/clip.ts';
import { createPose, restPose } from '../../src/anim/pose.ts';
import { createSkeleton } from '../../src/anim/skeleton.ts';
import type { Skeleton } from '../../src/anim/skeleton.ts';
import { computeModel, writeSkin } from '../../src/anim/skinning.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import { decodeVertices } from '../../src/render/vertex-layout.ts';
import { buildPack } from '../../tools/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import type { BuildOptions, PackResult } from '../../tools/pack/build.ts';
import { formatStats } from '../../tools/pack/report.ts';
import { GltfBuilder, TETRA_CORNERS, TETRA_FACES, applyPoint, tetra } from './fixtures.ts';
import type { Trs, V3 } from './fixtures.ts';

const EXT = 'EXT_mesh_gpu_instancing';
const S = Math.SQRT1_2;

// ---------------------------------------------------------------------------
// Scenes: a node tree, tetrahedra on some nodes, and clips on node names.

interface NodeSpec {
  name: string;
  trs?: Trs;
  /** A column-major matrix instead of translation, rotation and scale. */
  matrix?: number[];
  /** The node carries the tetrahedron. */
  mesh?: boolean;
  /** EXT_mesh_gpu_instancing on the node. */
  instances?: Trs[];
  children?: NodeSpec[];
}

interface ChannelSpec {
  node: string;
  path: 'translation' | 'rotation' | 'scale';
  times: number[];
  /** One value per key; for CUBICSPLINE three per key: in-tangent, value, out-tangent. */
  values: number[][];
  interpolation?: 'LINEAR' | 'STEP' | 'CUBICSPLINE';
}

interface ClipSpec {
  name: string;
  channels: ChannelSpec[];
}

interface SceneSpec {
  roots: NodeSpec[];
  clips: ClipSpec[];
}

function sceneGlb(spec: SceneSpec, edit?: (g: GltfBuilder, index: Map<string, number>) => void): Uint8Array {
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
  const add = (n: NodeSpec): number => {
    const def: any = { name: n.name };
    if (n.matrix) def.matrix = n.matrix;
    if (n.trs?.t) def.translation = n.trs.t;
    if (n.trs?.r) def.rotation = n.trs.r;
    if (n.trs?.s) def.scale = n.trs.s;
    if (n.mesh) def.mesh = mesh;
    if (n.instances) {
      const attributes: Record<string, number> = { TRANSLATION: g.accessor(n.instances.flatMap((i) => i.t ?? [0, 0, 0]), 'VEC3') };
      if (n.instances.some((i) => i.r)) attributes.ROTATION = g.accessor(n.instances.flatMap((i) => i.r ?? [0, 0, 0, 1]), 'VEC4');
      if (n.instances.some((i) => i.s)) attributes.SCALE = g.accessor(n.instances.flatMap((i) => i.s ?? [1, 1, 1]), 'VEC3');
      def.extensions = { [EXT]: { attributes } };
      g.json.extensionsUsed = [EXT];
      g.json.extensionsRequired = [EXT];
    }
    if (n.children?.length) def.children = n.children.map(add);
    const i = g.node(def);
    index.set(n.name, i);
    return i;
  };
  const roots = spec.roots.map(add);
  for (const clip of spec.clips) {
    // Channels that list the same times share one input accessor, as exporters write them.
    const inputs = new Map<number[], number>();
    const samplers: any[] = [], channels: any[] = [];
    for (const ch of clip.channels) {
      if (!inputs.has(ch.times)) inputs.set(ch.times, g.accessor(ch.times, 'SCALAR', { minMax: true }));
      samplers.push({ input: inputs.get(ch.times), output: g.accessor(ch.values.flat(), ch.path === 'rotation' ? 'VEC4' : 'VEC3'), interpolation: ch.interpolation ?? 'LINEAR' });
      channels.push({ sampler: samplers.length - 1, target: { node: index.get(ch.node), path: ch.path } });
    }
    g.animation({ name: clip.name, samplers, channels });
  }
  edit?.(g, index);
  g.scene(roots);
  return g.glb();
}

// ---------------------------------------------------------------------------
// The reference: glTF animation and node transforms, applied to points.

const f32 = (v: number[]): number[] => v.map(Math.fround);

/** A channel's value at time t, as the glTF specification defines the three interpolation modes. */
function sampleChannel(ch: ChannelSpec, t: number): number[] {
  const times = f32(ch.times), n = times.length;
  const cubic = ch.interpolation === 'CUBICSPLINE';
  const value = (k: number): number[] => f32(ch.values[cubic ? k * 3 + 1 : k]);
  const unit = (q: number[]): number[] => {
    const l = Math.hypot(q[0], q[1], q[2], q[3]);
    return q.map((c) => c / l);
  };
  const done = (v: number[]): number[] => (ch.path === 'rotation' ? unit(v) : v);
  if (t <= times[0]) return done(value(0));
  if (t >= times[n - 1]) return done(value(n - 1));
  let k = 0;
  while (!(times[k] <= t && t < times[k + 1])) k++;
  const dt = times[k + 1] - times[k], u = (t - times[k]) / dt;
  if (ch.interpolation === 'STEP') return done(value(k));
  if (cubic) {
    const out = f32(ch.values[k * 3 + 2]), into = f32(ch.values[(k + 1) * 3]);
    const u2 = u * u, u3 = u2 * u;
    const a = value(k), b = value(k + 1);
    return done(a.map((_, i) => (2 * u3 - 3 * u2 + 1) * a[i] + (u3 - 2 * u2 + u) * dt * out[i] + (-2 * u3 + 3 * u2) * b[i] + (u3 - u2) * dt * into[i]));
  }
  const a = value(k);
  let b = value(k + 1);
  if (ch.path !== 'rotation') return a.map((v, i) => v + (b[i] - v) * u);
  // Spherical interpolation along the shorter arc.
  let dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
  if (dot < 0) {
    dot = -dot;
    b = b.map((c) => -c);
  }
  const omega = Math.acos(Math.min(1, dot));
  if (omega < 1e-6) return unit(a.map((v, i) => v + (b[i] - v) * u));
  return unit(a.map((v, i) => (Math.sin((1 - u) * omega) * v + Math.sin(u * omega) * b[i]) / Math.sin(omega)));
}

interface SourcePoint {
  /** Node name, with the instance in brackets for an instanced node. */
  node: string;
  corner: number;
  /** Centre of the tetrahedron it belongs to, to tell outside from inside. */
  centre: V3;
  p: V3;
}

/** Every tetrahedron corner of the scene at time t of a clip (null: the rest pose). */
function sourcePoints(spec: SceneSpec, clip: ClipSpec | null, t: number): SourcePoint[] {
  const out: SourcePoint[] = [];
  const centre = [0, 1, 2].map((c) => TETRA_CORNERS.reduce((sum, p) => sum + p[c], 0) / 4);
  const walk = (n: NodeSpec, above: ((p: number[]) => number[])[]): void => {
    let local: (p: number[]) => number[];
    if (n.matrix) {
      const m = n.matrix;
      local = (p) => [m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12], m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13], m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14]];
    } else {
      // The node's own translation, rotation and scale, each replaced by its channel when the clip has one.
      const trs: Trs = { ...n.trs };
      for (const ch of clip?.channels ?? []) {
        if (ch.node !== n.name) continue;
        const v = sampleChannel(ch, t);
        if (ch.path === 'translation') trs.t = v;
        else if (ch.path === 'rotation') trs.r = v;
        else trs.s = v;
      }
      local = (p) => applyPoint(trs, p);
    }
    const chain = [local, ...above];
    const place = (first: ((p: number[]) => number[])[], label: string): void => {
      const to = (p: number[]): V3 => [...first, ...chain].reduce((q, f) => f(q), p) as V3;
      TETRA_CORNERS.forEach((p, corner) => out.push({ node: label, corner, centre: to(centre), p: to(p) }));
    };
    if (n.mesh && n.instances) n.instances.forEach((inst, k) => place([(p) => applyPoint(inst, p)], `${n.name}[${k}]`));
    else if (n.mesh) place([], n.name);
    for (const c of n.children ?? []) walk(c, chain);
  };
  for (const r of spec.roots) walk(r, []);
  return out;
}

// ---------------------------------------------------------------------------
// The packed model, through the reader and src/anim.

interface Rig {
  skeleton: Skeleton;
  clips: Map<string, AnimClip>;
  positions: Float32Array;
  normals: Float32Array;
  /** Joint of every vertex (its one influence). */
  joints: Uint8Array;
  triangles: number[][];
  /** Largest position error quantisation can leave: half a step of the 16-bit grid on each axis. */
  quantisation: number;
}

async function loadRig(r: PackResult): Promise<Rig> {
  const pack = await openPack(r.bytes);
  const content = await pack.content();
  const model = pack.toc.models[0];
  assert.equal(model.skeleton, 0);
  const skeleton = createSkeleton(await pack.skeleton(0));
  const clips = new Map<string, AnimClip>();
  for (const ci of model.clips) clips.set(pack.toc.clips[ci].name, createClip(skeleton, await pack.clip(ci)));
  assert.equal(content.meshes.length, 1, 'one mesh for the whole model');
  const m = content.meshes[0];
  assert.equal(m.layout, 'skinned');
  const v = decodeVertices(m.layout, m.vertices, m.vertexCount, m.aabbMin, m.aabbMax, m.uvMin, m.uvMax);
  const joints = new Uint8Array(m.vertexCount);
  for (let i = 0; i < m.vertexCount; i++) {
    // One influence, in the first slot, with the whole weight.
    assert.deepEqual([...(v.weights as Float32Array).subarray(i * 4, i * 4 + 4)], [1, 0, 0, 0], `weights of vertex ${i}`);
    assert.deepEqual([...(v.joints as Uint8Array).subarray(i * 4 + 1, i * 4 + 4)], [0, 0, 0]);
    joints[i] = (v.joints as Uint8Array)[i * 4];
  }
  const dv = new DataView(m.indices.buffer, m.indices.byteOffset, m.indices.byteLength);
  const triangles: number[][] = [];
  for (let i = 0; i < r.toc.meshes[0].indexCount; i += 3) triangles.push([0, 1, 2].map((k) => dv.getUint16((i + k) * 2, true)));
  const step = Math.max(...[0, 1, 2].map((c) => m.aabbMax[c] - m.aabbMin[c])) / 65535;
  return { skeleton, clips, positions: v.positions, normals: v.normals, joints, triangles, quantisation: (step / 2) * Math.sqrt(3) };
}

/** The renderer's joint matrices (3×4 rows) at time t of a clip, or for the rest pose. */
function jointMatrices(rig: Rig, clip: AnimClip | null, t: number): Float32Array {
  const n = rig.skeleton.jointCount;
  const pose = createPose(n);
  if (clip) sampleClip(clip, createCursors(clip), t, pose, null);
  else restPose(pose, rig.skeleton);
  const model = new Float64Array(n * 12);
  computeModel(rig.skeleton, pose, model);
  const joints = new Float32Array(n * 12);
  writeSkin(rig.skeleton, model, joints, 0);
  return joints;
}

function skin(m: Float32Array, joint: number, p: ArrayLike<number>, pi: number): V3 {
  const o = joint * 12, x = p[pi], y = p[pi + 1], z = p[pi + 2];
  return [m[o] * x + m[o + 1] * y + m[o + 2] * z + m[o + 3], m[o + 4] * x + m[o + 5] * y + m[o + 6] * z + m[o + 7], m[o + 8] * x + m[o + 9] * y + m[o + 10] * z + m[o + 11]];
}

const dist = (a: ArrayLike<number>, b: ArrayLike<number>): number => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/**
 * Ties every packed vertex to the source corner it was baked from (by its rest
 * position, through identity joint matrices), then follows each one through the
 * given times of every clip: the skinned vertex must be at its own corner's
 * place, within what quantisation leaves after the joint matrix has scaled it.
 * Triangles must keep facing out of their tetrahedron. Returns the joint of
 * each source node.
 */
async function assertFollowsNodes(spec: SceneSpec, r: PackResult, times: Record<string, number[]>): Promise<{ rig: Rig; jointOf: Map<string, number> }> {
  const rig = await loadRig(r);
  const count = rig.joints.length;
  const rest = sourcePoints(spec, null, 0);
  const slack = 2e-5; // float32 matrices and positions tens of units out
  const identity = new Float32Array(rig.skeleton.jointCount * 12);
  for (let j = 0; j < rig.skeleton.jointCount; j++) identity[j * 12] = identity[j * 12 + 5] = identity[j * 12 + 10] = 1;

  // Rest pose: identity matrices draw the baked model, and the rest pose's own matrices are identity.
  const restMatrices = jointMatrices(rig, null, 0);
  for (let i = 0; i < restMatrices.length; i++) assert.ok(Math.abs(restMatrices[i] - identity[i]) < 1e-5, `rest joint matrix ${Math.floor(i / 12)} is identity`);
  const source = new Int32Array(count);
  const jointOf = new Map<string, number>();
  const seen = new Set<number>();
  for (let v = 0; v < count; v++) {
    const p = skin(identity, rig.joints[v], rig.positions, v * 3);
    const near = rest.map((s, k) => ({ s, k })).filter(({ s }) => dist(s.p, p) <= rig.quantisation + slack);
    assert.ok(near.length > 0, `vertex ${v} at ${p.map((x) => x.toFixed(4))} is no corner of the rest pose`);
    assert.equal(new Set(near.map(({ s }) => `${s.node}/${s.corner}`)).size, 1, `vertex ${v} is one corner of one node`);
    source[v] = near[0].k;
    seen.add(near[0].k);
    const node = near[0].s.node;
    if (!jointOf.has(node)) jointOf.set(node, rig.joints[v]);
    assert.equal(rig.joints[v], jointOf.get(node), `every vertex of '${node}' follows one joint`);
  }
  assert.equal(seen.size, rest.length, 'every corner of every node is in the pack');

  const check = (label: string, matrices: Float32Array, want: SourcePoint[]): void => {
    for (let v = 0; v < count; v++) {
      const o = rig.joints[v] * 12;
      // The joint matrix scales the quantisation error by at most its Frobenius norm.
      const norm = Math.hypot(matrices[o], matrices[o + 1], matrices[o + 2], matrices[o + 4], matrices[o + 5], matrices[o + 6], matrices[o + 8], matrices[o + 9], matrices[o + 10]);
      const got = skin(matrices, rig.joints[v], rig.positions, v * 3), w = want[source[v]];
      const d = dist(got, w.p);
      assert.ok(d <= rig.quantisation * norm + slack, `${label}: '${w.node}' corner ${w.corner} is ${d} from its place (allowed ${rig.quantisation * norm + slack})`);
    }
    for (const tri of rig.triangles) {
      const [a, b, c] = tri.map((v) => skin(matrices, rig.joints[v], rig.positions, v * 3));
      const e1 = [0, 1, 2].map((k) => b[k] - a[k]), e2 = [0, 1, 2].map((k) => c[k] - a[k]);
      const face = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
      const centre = want[source[tri[0]]].centre;
      assert.ok(face[0] * (a[0] - centre[0]) + face[1] * (a[1] - centre[1]) + face[2] * (a[2] - centre[2]) > 0, `${label}: a triangle of '${want[source[tri[0]]].node}' faces inwards`);
    }
  };
  check('rest pose', identity, rest);
  for (const clip of spec.clips) {
    const packed = rig.clips.get(clip.name);
    assert.ok(packed, `clip '${clip.name}' is in the pack`);
    for (const t of times[clip.name]) check(`${clip.name} at ${t} s`, jointMatrices(rig, packed, t), sourcePoints(spec, clip, t));
  }
  return { rig, jointOf };
}

const pack = (spec: SceneSpec, options?: BuildOptions, edit?: (g: GltfBuilder, index: Map<string, number>) => void): PackResult =>
  buildPack([{ file: 'machine.glb', bytes: sceneGlb(spec, edit) }], { ...options, codecs: nodeCodecs });

// ---------------------------------------------------------------------------

// A mirrored, turned frame (never animated) holds a base and an arm. The arm is
// animated; below it a turned, non-uniformly scaled spacer (never animated)
// holds an animated claw with a tip, and an untransformed node holds an
// animated wheel. A lamp stands apart. Every animated node rests away from
// identity, so a wrong bind transform cannot hide.
const ARM_REST = [0, 0, 0.3826834323650898, 0.9238795325112867];
const MACHINE: SceneSpec = {
  roots: [
    {
      name: 'frame', trs: { t: [3, 0, 1], r: [0, S, 0, S], s: [-1, 1, 1] }, children: [
        { name: 'base', mesh: true, trs: { t: [0, 0, -6] } },
        {
          name: 'arm', mesh: true, trs: { t: [0, 2, 0], r: ARM_REST }, children: [
            {
              name: 'spacer', mesh: true, trs: { t: [4, 0, 0], r: [S, 0, 0, S], s: [1, 2, 0.5] }, children: [
                { name: 'claw', mesh: true, trs: { t: [0, 0, 5], r: [0.5, 0.5, 0.5, 0.5] }, children: [{ name: 'tip', mesh: true, trs: { t: [0, 3, 0], s: [0.5, 0.5, 0.5] } }] },
              ],
            },
            { name: 'idle', children: [{ name: 'wheel', mesh: true, trs: { t: [-4, 0, 0], r: [0, 0, 0, 1] } }] },
          ],
        },
      ],
    },
    { name: 'lamp', mesh: true, trs: { t: [-8, 0, 0], r: [0, 0, S, S] } },
  ],
  clips: [
    {
      // Both nested animated nodes move at once, on different key times; the claw's keys start late and
      // end early (held outside), and its last key is on the far side of the quaternion sphere.
      name: 'swing',
      channels: [
        { node: 'arm', path: 'rotation', times: [0, 1, 2], values: [ARM_REST, [0, 0, S, S], [0.5, 0.5, 0.5, 0.5]] },
        { node: 'arm', path: 'translation', times: [0, 2], values: [[0, 2, 0], [1, 3, -2]] },
        { node: 'claw', path: 'rotation', times: [0.25, 0.75, 1.75], values: [[0.5, 0.5, 0.5, 0.5], [0, 0, 0, 1], [0, S, 0, -S]] },
      ],
    },
    {
      // Step, cubic spline and scale channels; the arm's non-uniform scale shears everything below it.
      name: 'work',
      channels: [
        { node: 'claw', path: 'translation', interpolation: 'STEP', times: [0, 1, 2], values: [[0, 0, 5], [0, 1, 5], [0, 1, 7]] },
        {
          node: 'wheel', path: 'rotation', interpolation: 'CUBICSPLINE', times: [0, 1, 2],
          values: [[0, 0, 0, 0], [0, 0, 0, 1], [0.6, 0, 0, 0], [0.9, 0, 0, -0.4], [S, 0, 0, S], [0.3, 0.2, 0, -0.5], [0, 0.4, 0, -0.6], [1, 0, 0, 0], [0, 0, 0, 0]],
        },
        { node: 'wheel', path: 'scale', times: [0, 2], values: [[1, 1, 1], [2, 2, 2]] },
        { node: 'arm', path: 'rotation', times: [0, 2], values: [ARM_REST, [0, 0, S, S]] },
        { node: 'arm', path: 'scale', times: [0, 2], values: [[1, 1, 1], [1, 1.5, 0.75]] },
      ],
    },
  ],
};
const MACHINE_TIMES = { swing: [0, 0.25, 0.4, 0.75, 1, 1.3, 1.75, 1.9, 2], work: [0, 0.5, 0.999, 1, 1.5, 2] };

test('animated nodes become joints: the packed clips, sampled through src/anim, put every vertex where the node hierarchy puts it', async () => {
  const r = pack(MACHINE);
  const { rig, jointOf } = await assertFollowsNodes(MACHINE, r, MACHINE_TIMES);

  // The skeleton: a root that never moves, the animated nodes, and the transformed nodes above them
  // (frame, spacer). The untransformed node above the wheel adds nothing and is no joint.
  assert.deepEqual(rig.skeleton.names, ['(root)', 'frame', 'arm', 'spacer', 'claw', 'wheel']);
  assert.deepEqual([...rig.skeleton.parents], [-1, 0, 1, 2, 3, 2]);
  // Geometry follows its nearest animated ancestor, and the root when it has none.
  assert.deepEqual(Object.fromEntries(jointOf), { base: 0, arm: 2, spacer: 2, claw: 4, tip: 4, wheel: 5, lamp: 0 });

  const toc = r.toc;
  assert.deepEqual(toc.meshes.map((m) => [m.name, m.layout, m.skeleton]), [['machine', 'skinned', 0]]);
  assert.deepEqual(toc.skeletons.map((s) => [s.name, s.jointCount]), [['nodes', 6]]);
  assert.deepEqual(toc.clips.map((c) => [c.name, c.skeleton, c.duration, c.channelCount]), [['swing', 0, 2, 3], ['work', 0, 2, 5]]);
  assert.deepEqual([toc.models[0].skeleton, toc.models[0].clips], [0, [0, 1]]);

  // One warning: the claw turns below the spacer's non-uniform scale, which positions survive and normals do not.
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /^machine\.glb: 1 animated nodes turn below a non-uniformly scaled node \('claw' below 'spacer'\); their positions are exact, their shading is approximate/);

  const stats = r.stats.assets[0];
  assert.deepEqual([stats.joints, stats.nodeAnimation], [6, { animatedNodes: 3, staticNodes: 2 }]);
  // Five of the seven tetrahedra (12 unshared vertices each) follow a moving joint.
  assert.deepEqual([stats.meshes[0].vertices, stats.meshes[0].movingVertices], [84, 60]);
  const text = formatStats(r.stats);
  assert.match(text, /node animation: the skeleton is made from the animated nodes: 3 animated nodes, 2 transformed nodes above them, and a root that never moves/);
  assert.match(text, /node animation: 60 vertices follow a moving joint, 24 the root/);
});

test('instanced nodes below an animated node follow its joint; an animated node that is itself instanced fails', async () => {
  const bolts: Trs[] = [{ t: [1, 0, 0] }, { t: [0, 0, 4], r: [0, S, 0, S] }, { t: [-3, 1, 0], s: [1, -1, 2] }];
  const spec: SceneSpec = {
    roots: [{
      name: 'body', mesh: true, children: [{
        name: 'door', trs: { t: [2, 1, 0], r: [0, 0, S, S] }, children: [{ name: 'bolts', mesh: true, instances: bolts, trs: { t: [0, 5, 0] } }],
      }],
    }],
    clips: [{ name: 'open', channels: [{ node: 'door', path: 'rotation', times: [0, 1], values: [[0, 0, S, S], [0, S, 0, S]] }] }],
  };
  const r = pack(spec);
  const { jointOf } = await assertFollowsNodes(spec, r, { open: [0, 0.3, 1] });
  assert.deepEqual(Object.fromEntries(jointOf), { body: 0, 'bolts[0]': 1, 'bolts[1]': 1, 'bolts[2]': 1 });
  assert.deepEqual(r.toc.meshes[0].parts.map((p) => p.name), ['body', 'bolts[0]', 'bolts[1]', 'bolts[2]']);
  assert.deepEqual([r.stats.assets[0].meshes[0].instancedNodes, r.stats.assets[0].meshes[0].instances], [1, 3]);

  const own: SceneSpec = { roots: [{ name: 'fan', mesh: true, instances: bolts }], clips: [{ name: 'spin', channels: [{ node: 'fan', path: 'rotation', times: [0, 1], values: [[0, 0, 0, 1], [0, S, 0, S]] }] }] };
  assert.throws(() => pack(own), /^GlbError: machine\.glb: node 'fan' is animated and uses EXT_mesh_gpu_instancing; an animated node that is itself instanced is not supported/);
});

test('a never-animated node given as a matrix is decomposed for its joint; a matrix that shears, or a zero rest scale, fails', async () => {
  // Translation (1, 2, 3), a quarter turn about Y, scale 2: columns are the turned, scaled axes.
  const turned = [0, 0, -2, 0, 0, 2, 0, 0, 2, 0, 0, 0, 1, 2, 3, 1];
  const scene = (matrix: number[], rest: Trs): SceneSpec => ({
    roots: [{ name: 'mount', matrix, children: [{ name: 'flap', mesh: true, trs: rest }] }],
    clips: [{ name: 'lift', channels: [{ node: 'flap', path: 'rotation', times: [0, 1], values: [[0, 0, 0, 1], [S, 0, 0, S]] }] }],
  });
  const good = scene(turned, { t: [0, 1, 0] });
  const r = pack(good);
  assert.ok(r.warnings.some((w) => /machine\.glb: joint node \d+ uses a matrix; decomposed into TRS for the rest pose/.test(w)));
  const { rig } = await assertFollowsNodes(good, r, { lift: [0, 0.5, 1] });
  assert.deepEqual(rig.skeleton.names, ['(root)', 'mount', 'flap']);

  const sheared = [1, 0, 0, 0, 0.5, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  assert.throws(() => pack(scene(sheared, { t: [0, 1, 0] })), /machine\.glb: rigid node animation: node 'mount' has a transform that translation, rotation and scale cannot express \(a matrix that shears\)/);
  assert.throws(() => pack(scene(turned, { s: [1, 0, 1] })), /machine\.glb: rigid node animation: node 'flap' has a singular rest transform \(a zero scale on it or above it\)/);
});

test('without animated mesh nodes a model is packed as before, and node animation can be switched off', () => {
  const still: SceneSpec = { roots: MACHINE.roots, clips: [] };
  const plain = pack(still);
  assert.deepEqual(plain.toc.meshes.map((m) => [m.layout, m.skeleton]), [['static', -1]]);
  assert.deepEqual([plain.toc.skeletons.length, plain.toc.clips.length, plain.stats.assets[0].nodeAnimation], [0, 0, null]);
  assert.doesNotMatch(formatStats(plain.stats), /node animation/);

  // Switched off: the animated export is the static model, byte for byte, and the pack says what it left out.
  const off = pack(MACHINE, { nodeAnimation: false });
  assert.equal(Buffer.compare(Buffer.from(off.bytes), Buffer.from(plain.bytes)), 0);
  assert.deepEqual(off.warnings, [
    "machine.glb: node animation is switched off: 3 animated nodes ('arm', 'claw', 'wheel') are packed at rest, as static geometry",
    "machine.glb: animations[0] ('swing') animates 3 channels of nodes that are not joints; ignored",
    "machine.glb: animations[1] ('work') animates 5 channels of nodes that are not joints; ignored",
  ]);

  // A clip that moves only a node with nothing to draw below it (a camera mount) changes nothing either.
  const mount: NodeSpec = { name: 'mount', trs: { t: [0, 9, 0] }, children: [{ name: 'eye' }] };
  const filmed = pack({ roots: [...MACHINE.roots, mount], clips: [{ name: 'pan', channels: [{ node: 'mount', path: 'rotation', times: [0, 1], values: [[0, 0, 0, 1], [0, S, 0, S]] }] }] });
  assert.equal(Buffer.compare(Buffer.from(filmed.bytes), Buffer.from(plain.bytes)), 0);
  assert.deepEqual(filmed.warnings, ["machine.glb: animations[0] ('pan') animates 1 channels of nodes that are not joints; ignored"]);
});

test('channels with nothing to move are left out with a warning; unnamed nodes are joints all the same', async () => {
  // Four turning blades below a hub with a non-uniform scale: the shading warning names three and counts all.
  const blades: NodeSpec[] = [0, 1, 2, 3].map((k) => ({ name: `blade${k}`, mesh: true, trs: { t: [k * 5, 0, 0], r: [0, 0, 0, 1] } }));
  const spec: SceneSpec = {
    roots: [{ name: 'hub', trs: { s: [1, 3, 1] }, children: blades }],
    clips: [{ name: 'spin', channels: blades.map((b) => ({ node: b.name, path: 'rotation' as const, times: [0, 1], values: [[0, 0, 0, 1], [0, 0, S, S]] })) }],
  };
  const r = pack(spec, {}, (g, index) => {
    // The first blade loses its name; a node outside the scene and a node that does not exist get channels.
    delete g.json.nodes[index.get('blade0') as number].name;
    const outside = g.node({ name: 'outside', mesh: g.json.nodes[index.get('blade1') as number].mesh });
    g.json.animations[0].channels.push({ sampler: 0, target: { node: outside, path: 'rotation' } }, { sampler: 0, target: { node: 9999, path: 'rotation' } });
  });
  const { rig, jointOf } = await assertFollowsNodes(spec, r, { spin: [0, 0.5, 1] });
  // The unnamed blade is node 0 of the file (the fixture writes children before their parents).
  assert.deepEqual(rig.skeleton.names, ['(root)', 'hub', 'node0', 'blade1', 'blade2', 'blade3']);
  assert.deepEqual([...jointOf.values()].sort(), [2, 3, 4, 5]);
  assert.deepEqual(r.toc.clips.map((c) => [c.name, c.channelCount]), [['spin', 4]]);
  assert.deepEqual(r.warnings, [
    "machine.glb: 4 animated nodes turn below a non-uniformly scaled node ('node0' below 'hub', 'blade1' below 'hub', 'blade2' below 'hub', …); " +
      'their positions are exact, their shading is approximate while turned (joint matrices assume uniform scale for normals)',
    "machine.glb: animations[0] ('spin') animates 2 channels of nodes that are not joints; ignored",
  ]);
});

/** A one-joint skinned quad, a tetrahedron on a plain node (or hung on the joint), and a clip built by the caller. */
function skinnedWithProp(channels: (nodes: { joint: number; armature: number; prop: number }) => { node: number; path: string }[], propOnJoint = false): Uint8Array {
  const g = new GltfBuilder();
  const quad = { positions: [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0], normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1] };
  const skinnedMesh = g.mesh({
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
  const joint = g.node({ name: 'bone', ...(propOnJoint ? { children: [prop] } : {}) });
  const armature = g.node({ name: 'armature', children: [joint] });
  const body = g.node({ name: 'body', mesh: skinnedMesh, skin: g.skin({ joints: [joint] }) });
  const times = g.accessor([0, 1], 'SCALAR', { minMax: true });
  const turn = g.accessor([0, 0, 0, 1, 0, S, 0, S], 'VEC4');
  g.animation({ name: 'act', samplers: [{ input: times, output: turn }], channels: channels({ joint, armature, prop }).map((target) => ({ sampler: 0, target })) });
  g.scene(propOnJoint ? [armature, body] : [armature, body, prop]);
  return g.glb();
}

test('a skin and rigid node animation in one model fail; a clip that moves a node above the skeleton still only warns', () => {
  const build = (channels: Parameters<typeof skinnedWithProp>[0]): PackResult => buildPack([{ file: 'actor.glb', bytes: skinnedWithProp(channels) }], { codecs: nodeCodecs });
  const mixed = /^GlbError: actor\.glb: animates 1 nodes that carry static meshes \('prop'\) in a model that also has a skin; rigid node animation and a skin in one model are not supported/;
  // A clip of its own for the plain node, and one clip that moves a joint and the plain node together.
  assert.throws(() => build((n) => [{ node: n.prop, path: 'rotation' }]), mixed);
  assert.throws(() => build((n) => [{ node: n.joint, path: 'rotation' }, { node: n.prop, path: 'rotation' }]), mixed);

  // The armature carries no static mesh: as before, its channel is dropped with a warning and the joint's is packed.
  const skeletal = build((n) => [{ node: n.joint, path: 'rotation' }]);
  const above = build((n) => [{ node: n.joint, path: 'rotation' }, { node: n.armature, path: 'rotation' }]);
  assert.deepEqual(skeletal.warnings, []);
  assert.deepEqual(above.warnings, ["actor.glb: animations[0] ('act') animates 1 channels of nodes that are not joints; ignored"]);
  assert.equal(Buffer.compare(Buffer.from(above.bytes), Buffer.from(skeletal.bytes)), 0);
  assert.deepEqual(above.toc.meshes.map((m) => m.layout), ['static', 'skinned']);
  // The same with the prop hung on the joint: it is baked at rest and reported, as it always was, and the
  // animated armature above it is still not a case of rigid animation.
  const held = buildPack([{ file: 'actor.glb', bytes: skinnedWithProp((n) => [{ node: n.joint, path: 'rotation' }, { node: n.armature, path: 'rotation' }], true) }], { codecs: nodeCodecs });
  const heldStill = buildPack([{ file: 'actor.glb', bytes: skinnedWithProp((n) => [{ node: n.joint, path: 'rotation' }], true) }], { codecs: nodeCodecs });
  assert.deepEqual(held.warnings, [
    "actor.glb: static mesh node 'prop' is parented to a joint; baked at its rest position (it will not follow animation)",
    "actor.glb: animations[0] ('act') animates 1 channels of nodes that are not joints; ignored",
  ]);
  assert.equal(Buffer.compare(Buffer.from(held.bytes), Buffer.from(heldStill.bytes)), 0);
  // Switched off, the mixed model packs as it did before: the prop at rest, its channel dropped.
  const off = buildPack([{ file: 'actor.glb', bytes: skinnedWithProp((n) => [{ node: n.joint, path: 'rotation' }, { node: n.prop, path: 'rotation' }]) }], { nodeAnimation: false, codecs: nodeCodecs });
  assert.equal(Buffer.compare(Buffer.from(off.bytes), Buffer.from(skeletal.bytes)), 0);
});

test('256 joints fit, counting the root; one more fails with the count', async () => {
  const many = (count: number): SceneSpec => {
    const roots: NodeSpec[] = Array.from({ length: count }, (_, k) => ({ name: `part${k}`, mesh: true, trs: { t: [k * 4, 0, 0] } }));
    const times = [0, 1];
    return { roots, clips: [{ name: 'all', channels: roots.map((n, k) => ({ node: n.name, path: 'translation' as const, times, values: [[k * 4, 0, 0], [k * 4, 1 + (k % 7), 0]] })) }] };
  };
  const full = many(255);
  const r = pack(full);
  assert.equal(r.toc.skeletons[0].jointCount, 256);
  const { jointOf } = await assertFollowsNodes(full, r, { all: [0.5] });
  assert.equal(jointOf.get('part254'), 255, 'the last joint index a byte can hold');
  assert.throws(
    () => pack(many(256)),
    /machine\.glb: rigid node animation: needs 257 joints \(256 animated nodes, 0 transformed nodes above them and the root\); the skinned vertex layout stores joint indices as uint8 \(max 256\)/,
  );
});
