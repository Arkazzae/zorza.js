// Clip compression: model-space error within tolerance (measured here
// independently of the compressor, including between frames), channel
// classification, determinism, the section format, the packer path and the
// reader. The real-asset test runs only when ZORZA_TEST_PACK names a pack with clips.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { compressClip } from '../../src/anim/compress.ts';
import { loadModelAnimations } from '../../src/anim/index.ts';
import { createClip, createCursors, sampleClip, type AnimClip } from '../../src/anim/clip.ts';
import { createSkeleton, type Skeleton } from '../../src/anim/skeleton.ts';
import { createPose } from '../../src/anim/pose.ts';
import { computeModel } from '../../src/anim/skinning.ts';
import {
  CLIP_ENCODING_REDUCED_Q16, CLIP_ENCODING_SAMPLED_F32, PACK_VERSION, PackError, REDUCED_KIND_CONSTANT, REDUCED_KIND_STEP,
  decodeReducedClipSection, encodeReducedClipSection, reducedClipSectionLayout,
} from '../../src/asset/pack-format.ts';
import { openPack, type ClipData, type ReducedClipData } from '../../src/asset/pack-reader.ts';
import { parseGlb, readNodes } from '../../src/pack/glb.ts';
import { buildClips, buildSkeleton, sampledSectionToClipData, skeletonInput, type BuiltClip, type BuiltSkeleton } from '../../src/pack/skin.ts';
import { writePack } from '../../src/pack/writer.ts';
import { inspectPack } from '../../src/pack/report.ts';
import { GltfBuilder } from '../pack/fixtures.ts';
import { aa, humanoid40, humanoidClip, sampledClip, skeletonData } from './fixtures.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Largest model-space distance of any joint or of three points `shell` around it, at the given times. */
function modelError(skel: Skeleton, ref: AnimClip, test: AnimClip, times: number[], shell = 0.03): { max: number; joint: number } {
  const n = skel.jointCount, pa = createPose(n), pb = createPose(n), ma = new Float64Array(12 * n), mb = new Float64Array(12 * n);
  const ca = createCursors(ref), cb = createCursors(test);
  let max = 0, joint = 0;
  for (const t of times) {
    sampleClip(ref, ca, t, pa, null); computeModel(skel, pa, ma);
    sampleClip(test, cb, t, pb, null); computeModel(skel, pb, mb);
    for (let j = 0; j < n; j++) {
      const o = j * 12;
      for (let p = -1; p < 3; p++) {
        let e = 0;
        for (let r = 0; r < 3; r++) {
          let va = ma[o + r * 4 + 3], vb = mb[o + r * 4 + 3];
          if (p >= 0) {
            const la = Math.hypot(ma[o + p], ma[o + 4 + p], ma[o + 8 + p]), lb = Math.hypot(mb[o + p], mb[o + 4 + p], mb[o + 8 + p]);
            va += (ma[o + r * 4 + p] / la) * shell; vb += (mb[o + r * 4 + p] / lb) * shell;
          }
          e += (va - vb) ** 2;
        }
        if (Math.sqrt(e) > max) { max = Math.sqrt(e); joint = j; }
      }
    }
  }
  return { max, joint };
}

function grid(duration: number, rate: number, sub: number): number[] {
  const out: number[] = [];
  const steps = Math.round(duration * rate * sub);
  for (let i = 0; i <= steps; i++) out.push(Math.min(duration, i / (rate * sub)));
  return out;
}

function reduced(c: ReturnType<typeof compressClip>, src: ClipData): ReducedClipData {
  return { ...c.fields, name: src.name, skeleton: 0, duration: src.duration };
}

test('humanoid clip: model-space error within tolerance at frames and half frames, close between them, 2× smaller', () => {
  const spec = humanoid40(), data = skeletonData(spec), skel = createSkeleton(data);
  for (const tolerance of [0.0002, 0.001]) {
    const src = humanoidClip(spec, 'A', 2, 30, 0.4);
    const c = compressClip(data, src, { tolerance });
    const ref = createClip(skel, src), dec = createClip(skel, reduced(c, src));
    const atFrames = modelError(skel, ref, dec, grid(2, c.fields.frameRate, 2));
    const between = modelError(skel, ref, dec, grid(2, c.fields.frameRate, 8));
    assert.ok(c.report.withinTolerance, `report says ${c.report.maxError}`);
    assert.ok(atFrames.max <= tolerance * 1.0001, `frames: ${atFrames.max} at ${spec.names[atFrames.joint]}`);
    assert.ok(between.max <= tolerance * 1.5, `between frames: ${between.max} at ${spec.names[between.joint]}`);
    // Every joint of this clip moves all the time; real clips shrink far more (see the asset test).
    assert.ok(c.report.bytes * 2 < c.report.rawBytes, `${c.report.bytes} vs ${c.report.rawBytes} bytes`);
  }
});

test('a looser tolerance stores fewer keys', () => {
  const spec = humanoid40(), data = skeletonData(spec);
  const src = humanoidClip(spec, 'A', 2, 30, 0);
  const tight = compressClip(data, src, { tolerance: 0.0001 }), loose = compressClip(data, src, { tolerance: 0.002 });
  assert.ok(loose.report.keys < tight.report.keys, `${loose.report.keys} ≥ ${tight.report.keys}`);
});

test('rest-pose channels are dropped, constant channels have no keys, step channels key only their changes', () => {
  const spec = humanoid40(), data = skeletonData(spec), skel = createSkeleton(data);
  const src = sampledClip('k', 2, 30, [
    { joint: 1, path: 0, value: () => [0, 0.1, 0] },              // equals rest → dropped
    { joint: 2, path: 0, value: () => [0.05, 0.12, 0.02] },       // constant, not rest → no keys
    { joint: 3, path: 2, value: () => [1, 1, 1] },                 // rest scale → dropped
    { joint: 4, path: 1, value: (t) => aa(1, 0, 0, Math.sin(t * 3)) },
    { joint: 5, path: 0, interp: 0, value: (t) => [t < 0.5 ? 0 : t < 1.2 ? 0.1 : 0.2, 0.1, 0.01] },
  ]);
  const c = compressClip(data, src);
  const f = c.fields;
  const find = (j: number, p: number): number => [...f.channelJoint].findIndex((jj, i) => jj === j && f.channelPath[i] === p);
  assert.equal(find(1, 0), -1, 'rest translation dropped');
  assert.equal(find(3, 2), -1, 'rest scale dropped');
  const k = find(2, 0);
  assert.ok(k >= 0);
  assert.equal(f.channelKind[k], REDUCED_KIND_CONSTANT);
  assert.equal(f.channelKeyCount[k], 0);
  assert.deepEqual([...f.channelRange.subarray(k * 6, k * 6 + 3)], [0.05, 0.12, 0.02].map(Math.fround));
  const s = find(5, 0);
  assert.equal(f.channelKind[s], REDUCED_KIND_STEP);
  assert.deepEqual([...f.keyFrames.subarray(f.channelFirstKey[s], f.channelFirstKey[s] + f.channelKeyCount[s])], [0, 15, 36]);
  assert.deepEqual([c.report.dropped, c.report.constant, c.report.animated], [2, 1, 2]);
  // Off the exact step instants (where f32 key times make either side correct).
  const err = modelError(skel, createClip(skel, src), createClip(skel, reduced(c, src)), grid(2, 30, 2).map((t) => Math.min(2, t + 1e-4)));
  assert.ok(err.max <= c.report.tolerance, `${err.max}`);
});

test('compression is deterministic and the section round-trips through the pack format', () => {
  const spec = humanoid40(), data = skeletonData(spec);
  const src = humanoidClip(spec, 'B', 1.6, 30, 1.3);
  const a = compressClip(data, src), b = compressClip(data, src);
  assert.equal(Buffer.compare(Buffer.from(a.bytes), Buffer.from(b.bytes)), 0);
  assert.deepEqual(a.bytes, encodeReducedClipSection(a.fields));
  const back = decodeReducedClipSection(a.bytes, spec.names.length, 'clip');
  for (const k of ['channelJoint', 'channelPath', 'channelKind', 'channelKeyCount', 'channelFirstKey', 'channelRange', 'keyFrames', 'keyValues'] as const) {
    assert.deepEqual([...back[k]], [...a.fields[k]], k);
  }
  assert.equal(back.frameCount, a.fields.frameCount);
  assert.equal(back.frameRate, a.fields.frameRate);
  assert.equal(a.bytes.length, reducedClipSectionLayout(a.fields.channelJoint.length, a.fields.keyFrames.length).byteLength);
});

test('corrupt reduced sections are rejected at load', () => {
  const spec = humanoid40(), data = skeletonData(spec);
  const good = compressClip(data, humanoidClip(spec, 'A', 1, 30, 0)).bytes;
  const n = spec.names.length;
  const corrupt = (edit: (dv: DataView, b: Uint8Array) => void): Uint8Array => {
    const b = good.slice();
    edit(new DataView(b.buffer), b);
    return b;
  };
  const C = new DataView(good.buffer).getUint32(0, true), K = new DataView(good.buffer).getUint32(4, true);
  const l = reducedClipSectionLayout(C, K);
  assert.throws(() => decodeReducedClipSection(good.subarray(0, good.length - 4), n, 'c'), PackError);
  assert.throws(() => decodeReducedClipSection(corrupt((dv) => dv.setUint32(16, 200, true)), n, 'c'), /targets joint/);
  assert.throws(() => decodeReducedClipSection(corrupt((dv) => dv.setUint32(16, (dv.getUint32(16, true) & 0xffffff) | (3 << 24), true)), n, 'c'), /invalid path or kind/);
  assert.throws(() => decodeReducedClipSection(corrupt((dv) => dv.setUint16(l.keyFrames + 2, 0, true)), n, 'c'), /do not increase/);
  assert.throws(() => decodeReducedClipSection(corrupt((dv) => dv.setFloat32(12, -1, true)), n, 'c'), /frame rate/);
});

/** A three-joint chain with one animation, as a GLB. */
function rigGlb(jointLength = 0.5): Uint8Array {
  const g = new GltfBuilder();
  const keys = 61, times = Array.from({ length: keys }, (_, k) => k / 30);
  const rot = times.flatMap((t) => aa(0, 0, 1, 0.8 * Math.sin(2 * t)));
  const tr = times.flatMap(() => [0, 1, 0]);
  const step = times.flatMap((t) => [t < 1 ? 0 : 0.1, jointLength, 0]);
  const sc = times.flatMap(() => [1, 1, 1]);
  const input = g.accessor(times, 'SCALAR', { minMax: true });
  g.node({ name: 'Root', children: [1] });
  g.node({ name: 'Mid', children: [2], translation: [0, jointLength, 0] });
  g.node({ name: 'Tip', translation: [0, jointLength, 0] });
  g.skin({ name: 'rig', joints: [0, 1, 2] });
  g.animation({
    name: 'Swing',
    samplers: [
      { input, output: g.accessor(rot, 'VEC4'), interpolation: 'LINEAR' },
      { input, output: g.accessor(tr, 'VEC3'), interpolation: 'LINEAR' },
      { input, output: g.accessor(step, 'VEC3'), interpolation: 'STEP' },
      { input, output: g.accessor(sc, 'VEC3'), interpolation: 'LINEAR' },
    ],
    channels: [
      { sampler: 0, target: { node: 1, path: 'rotation' } },
      { sampler: 1, target: { node: 0, path: 'translation' } },
      { sampler: 2, target: { node: 2, path: 'translation' } },
      { sampler: 3, target: { node: 2, path: 'scale' } },
    ],
  });
  g.scene([0]);
  return g.glb();
}

function writeRigPack(built: BuiltSkeleton, clips: readonly BuiltClip[]): ReturnType<typeof writePack> {
  const section = new Uint8Array(built.data.buffer, built.data.byteOffset, built.data.byteLength);
  const clipSections = clips.map(c => ({ name: c.name, kind: 'clip' as const, bytes: c.data, compressible: true }));
  return writePack([
    { name: 'skeleton', kind: 'skeleton', bytes: section, compressible: true },
    ...clipSections,
  ], {
    format: 'zorza-pack', version: PACK_VERSION, generator: 'test',
    models: [{ name: 'rig', source: 'rig.glb', meshes: [], materials: [], skeleton: 0, clips: clips.map((_, i) => i), boundsMin: [0, 0, 0], boundsMax: [0, 0, 0] }],
    meshes: [], materials: [], textures: [],
    skeletons: [{ name: built.name, model: 0, jointCount: built.jointCount, names: built.names, parents: built.parents, section: 0 }],
    clips: clips.map((c, i) => ({
      name: c.name, model: 0, skeleton: 0, duration: c.duration, encoding: c.encoding, section: i + 1,
      channelCount: c.channelCount, trackCount: c.trackCount,
    })),
    nodes: [], lights: [], probes: [],
  }, nodeCodecs);
}

test('packer → pack → reader: compressed clips load as reduced and as sampled; no option keeps sampled-f32', async () => {
  const glb = parseGlb(rigGlb(), 'rig.glb');
  const warnings: string[] = [];
  const warn = (m: string): void => { warnings.push(m); };
  const built = buildSkeleton(glb, 0, readNodes(glb), warn);
  const plain = buildClips(glb, [built], warn);
  assert.equal(plain[0].encoding, CLIP_ENCODING_SAMPLED_F32, 'default stays uncompressed');
  const clips = buildClips(glb, [built], warn, { compress: { tolerance: 0.0005 } });
  const c = clips[0];
  assert.equal(c.encoding, CLIP_ENCODING_REDUCED_Q16);
  assert.ok(c.compression?.withinTolerance);
  assert.ok(c.data.length < plain[0].data.length, `${c.data.length} ≥ ${plain[0].data.length}`);
  const written = writeRigPack(built, [c, { ...plain[0], name: 'plain' }]);
  const pack = await openPack(written.bytes);
  // The packer's --inspect report reads every clip through clip(): it must keep working on reduced clips.
  const report = await inspectPack(written.bytes, 'rig.bin');
  assert.match(report, /reduced-q16/);
  assert.match(report, /verified: 3 sections/);
  const skel = createSkeleton(await pack.skeleton(0));
  const asReduced = createClip(skel, await pack.reducedClip(0));
  const asSampled = createClip(skel, await pack.clip(0));
  const original = createClip(skel, await pack.clip(1));
  const rig = await loadModelAnimations(pack, 'rig');
  assert.deepEqual(rig.skeleton.names, skel.names);
  assert.deepEqual(rig.clips.map(clip => [clip.name, clip.encoding]), [[asReduced.name, asReduced.encoding], [original.name, original.encoding]]);
  await assert.rejects(loadModelAnimations(pack, 'missing'), /no model 'missing'/);
  await assert.rejects(pack.reducedClip(1), /reducedClip\(\) reads/);
  const times = grid(c.duration, 30, 4);
  assert.ok(modelError(skel, asReduced, asSampled, times).max < 2e-5, 'clip() dequantises to the same motion');
  const e = modelError(skel, original, asReduced, grid(c.duration, 30, 2));
  assert.ok(e.max <= 0.0005 * 1.0001, `error ${e.max}`);
});

test('packer preserves the sampled section when the reduced candidate exceeds the tolerance', async () => {
  const glb = parseGlb(rigGlb(20), 'rig.glb');
  const warnings: string[] = [];
  const warn = (message: string): void => { warnings.push(message); };
  const built = buildSkeleton(glb, 0, readNodes(glb), warn);
  const [plain] = buildClips(glb, [built], warn);
  const source = sampledSectionToClipData(plain.data, plain.name, plain.duration);
  const skel = createSkeleton(skeletonInput(built));
  const candidate = compressClip(skel, source);
  assert.equal(candidate.report.withinTolerance, false);
  const error = modelError(skel, createClip(skel, source), createClip(skel, reduced(candidate, source)), [candidate.report.maxErrorTime]);
  assert.ok(error.max > candidate.report.tolerance, 'the reduced candidate independently exceeds the limit');

  const clips = buildClips(glb, [built], warn, { compress: true });
  const pack = await openPack(writeRigPack(built, clips).bytes);
  const stored = pack.toc.clips[0];
  assert.equal(stored.encoding, CLIP_ENCODING_SAMPLED_F32);
  assert.equal(Buffer.compare(await pack.section(stored.section), plain.data), 0);
  assert.deepEqual((await pack.clip(0)).data, source.data);
  assert.match(warnings.join('\n'), /clip 'Swing' kept uncompressed: compression error .* exceeds the 0\.200 mm tolerance/);
});

const ASSET = process.env.ZORZA_TEST_PACK ?? '';

test('real asset compression agrees with independent model-space measurements (runs when ZORZA_TEST_PACK is set)', { skip: !(ASSET && existsSync(ASSET)) && 'ZORZA_TEST_PACK is not set' }, async (t) => {
  const pack = await openPack(new Uint8Array(readFileSync(ASSET)));
  const model = pack.toc.models.find((m) => m.skeleton >= 0 && m.clips.length > 0);
  assert.ok(model);
  const data = await pack.skeleton(model.skeleton), skel = createSkeleton(data);
  for (const ci of model.clips) {
    const src = await pack.clip(ci);
    const c = compressClip(data, src);
    const r = c.report;
    const times = r.withinTolerance ? grid(src.duration, r.frameRate, 2) : [r.maxErrorTime];
    const err = modelError(skel, createClip(skel, src), createClip(skel, reduced(c, src)), times);
    if (!r.withinTolerance) {
      const limitMm = (r.tolerance * 1000).toFixed(3);
      t.diagnostic(`${src.name} rejected at ${(err.max * 1000).toFixed(3)} mm on ${data.names[err.joint]}, limit ${limitMm} mm`);
      assert.ok(err.max > r.tolerance, `${src.name} rejected with independent error ${err.max}`);
      continue;
    }
    t.diagnostic(`${src.name}: ${r.rawBytes} → ${r.bytes} B, ${r.keys} keys, ${r.dropped}/${r.constant}/${r.animated} dropped/constant/animated, max ${(err.max * 1000).toFixed(3)} mm at ${data.names[err.joint]}`);
    assert.ok(err.max <= r.tolerance * 1.0001, `${src.name}: ${err.max}`);
    assert.ok(r.bytes * 3 < r.rawBytes, `${src.name}: ${r.bytes} vs ${r.rawBytes}`);
  }
});

test('a STEP channel held by the first key survives a reduced section round trip', () => {
  const skel = createSkeleton(skeletonData(humanoid40()));
  // Each offset is within one unit of the first sample, but the box midpoint
  // is more than one unit from the final sample.
  const offsets = [[0, 0, 0], [0.98, 0, 0], [0, 0.98, 0], [0, 0, 0.98], [-0.55, -0.55, -0.55]];
  const src = sampledClip('held', 1, 4, [
    { joint: 0, path: 0, interp: 0, value: t => offsets[Math.round(t * 4)].map(x => 5 + x) },
  ]);
  const c = compressClip(skel, src, { tolerance: 1, frameRate: 4 });
  const back = decodeReducedClipSection(c.bytes, skel.jointCount, 'held');
  assert.equal(back.channelKind[0], REDUCED_KIND_CONSTANT);
  assert.equal(back.channelKeyCount[0], 0);
  assert.ok(c.report.withinTolerance);
  assert.ok(modelError(skel, createClip(skel, src), createClip(skel, { ...reduced(c, src), ...back }), grid(1, 4, 2)).max <= 1);
});
