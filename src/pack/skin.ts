// Skins and animation clips: joints parents-first with inverse bind matrices
// and rest TRS, and the glTF sampled tracks as they are ('sampled-f32'). With
// the `compress` option each clip section is replaced by the keyframe-reduced,
// quantised form ('reduced-q16', src/anim/compress.ts); without it the output
// is byte-identical to the uncompressed packer.

import {
  CLIP_ENCODING_REDUCED_Q16,
  CLIP_ENCODING_SAMPLED_F32,
  CLIP_PATH_PROPERTY,
  CLIP_PATH_TEXTURE_OFFSET,
  CLIP_PATH_TEXTURE_ROTATION,
  CLIP_PATH_WEIGHTS,
  clipSectionLayout,
  skeletonSectionLayout,
} from '../asset/pack-format.ts';
import type { TocClipTarget, TocPropertyTarget } from '../asset/pack-format.ts';
import { pointerProperty } from '../core/pointer-properties.ts';
import type { ClipData } from '../asset/pack-reader.ts';
import { compressClip, type CompressionReport, type CompressOptions } from '../anim/compress.ts';
import { GlbError, chargeBytes, chargeSteps, readFloatAccessor } from './glb.ts';
import type { Glb, NodeInfo } from './glb.ts';
import { mat4Decompose, mat4Equal, mat4Identity, mat4Mul } from './math.ts';
import type { Mat4 } from './math.ts';

export const MAX_JOINTS = 256;

export interface BuiltSkeleton {
  skin: number;
  name: string;
  jointCount: number;
  names: string[];
  parents: number[];
  /** Section payload, see skeletonSectionLayout. */
  data: Float32Array;
  /** glTF skin joint slot → packed joint index. */
  slotToJoint: Int32Array;
  /** glTF node index → packed joint index. */
  nodeToJoint: Map<number, number>;
  /**
   * Morph weights its clips animate besides the joints (TocSkeleton.morphWeights): their rest values, and
   * per glTF node with a morphed mesh the first of them and how many. Set by build.ts; absent when none.
   */
  morphWeights?: number[];
  weightsOf?: Map<number, { first: number; count: number }>;
}

export const WEIGHTS_SKELETON_NAME = 'weights';

/**
 * The skeleton of a model whose clips animate morph weights and nothing else that has joints: one root joint
 * that never moves (identity everywhere), so that its clips are ordinary clips of a skeleton. Its meshes stay
 * static: no vertex follows it.
 */
export function weightsSkeleton(): BuiltSkeleton {
  const layout = skeletonSectionLayout(1);
  const data = new Float32Array(layout.floatCount);
  data.set(mat4Identity(), layout.rootMatrix);
  data.set(mat4Identity(), layout.inverseBind);
  data.set([0, 0, 0, 1], layout.restRotation);
  data.set([1, 1, 1], layout.restScale);
  return {
    skin: -1, name: WEIGHTS_SKELETON_NAME, jointCount: 1, names: ['(root)'], parents: [-1], data,
    slotToJoint: new Int32Array(0), nodeToJoint: new Map(), morphWeights: [], weightsOf: new Map(),
  };
}

function globalMatrix(nodes: NodeInfo, node: number): Mat4 {
  let m = nodes.local[node];
  for (let p = nodes.parent[node]; p !== -1; p = nodes.parent[p]) m = mat4Mul(nodes.local[p], m);
  return m;
}

export function buildSkeleton(glb: Glb, skinIndex: number, nodes: NodeInfo, warn: (m: string) => void): BuiltSkeleton {
  const skins: any[] = glb.json.skins ?? [];
  const skin = skins[skinIndex];
  const where = `skins[${skinIndex}]`;
  const fail = (msg: string): never => {
    throw new GlbError(`${glb.file}: ${where}: ${msg}`);
  };
  if (typeof skin !== 'object' || skin === null) fail('missing skin');
  const joints: unknown = skin.joints;
  if (!Array.isArray(joints) || joints.length === 0) fail('has no joints');
  const slots = joints as number[];
  const nodeCount = nodes.parent.length;
  if (slots.length > MAX_JOINTS) fail(`has ${slots.length} joints; the skinned vertex layout stores joint indices as uint8 (max ${MAX_JOINTS})`);
  const slotOfNode = new Map<number, number>();
  slots.forEach((n, k) => {
    if (!Number.isInteger(n) || n < 0 || n >= nodeCount) fail(`joint ${k} refers to missing node ${n}`);
    if (slotOfNode.has(n)) fail(`node ${n} is listed twice as a joint`);
    slotOfNode.set(n, k);
  });

  const parentSlot = slots.map((n) => {
    for (let p = nodes.parent[n]; p !== -1; p = nodes.parent[p]) {
      const s = slotOfNode.get(p);
      if (s !== undefined) return s;
    }
    return -1;
  });

  // Parents first, otherwise keeping the skin's order.
  const order: number[] = [];
  const placed = new Uint8Array(slots.length);
  while (order.length < slots.length) {
    let progress = false;
    for (let k = 0; k < slots.length; k++) {
      if (placed[k]) continue;
      if (parentSlot[k] === -1 || placed[parentSlot[k]]) {
        placed[k] = 1;
        order.push(k);
        progress = true;
      }
    }
    if (!progress) fail('joint hierarchy is cyclic');
  }
  const slotToJoint = new Int32Array(slots.length);
  order.forEach((slot, j) => (slotToJoint[slot] = j));
  if (order.some((slot, j) => slot !== j)) {
    warn(`${glb.file}: ${where} joints reordered parents-first; joint indices remapped`);
  }

  let ibm: Float32Array | null = null;
  if (skin.inverseBindMatrices !== undefined) {
    const a = readFloatAccessor(glb, skin.inverseBindMatrices, `${where} inverseBindMatrices`, ['MAT4']);
    if (a.count < slots.length) fail(`has ${slots.length} joints but only ${a.count} inverse bind matrices`);
    ibm = a.data;
  }

  const jointCount = slots.length;
  const layout = skeletonSectionLayout(jointCount);
  const data = new Float32Array(layout.floatCount);
  const names: string[] = [];
  const parents: number[] = [];
  const nodeToJoint = new Map<number, number>();
  const nodeDefs: any[] = glb.json.nodes;
  let rootMatrix: Mat4 | null = null;
  for (let j = 0; j < jointCount; j++) {
    const slot = order[j];
    const node = slots[slot];
    nodeToJoint.set(node, j);
    names.push(typeof nodeDefs[node].name === 'string' ? nodeDefs[node].name : `joint${slot}`);
    parents.push(parentSlot[slot] === -1 ? -1 : slotToJoint[parentSlot[slot]]);
    if (ibm) data.set(ibm.subarray(slot * 16, slot * 16 + 16), layout.inverseBind + j * 16);
    else data.set(mat4Identity(), layout.inverseBind + j * 16);
    let trs = nodes.trs[node];
    if (!trs) {
      warn(`${glb.file}: joint node ${node} uses a matrix; decomposed into TRS for the rest pose`);
      trs = mat4Decompose(nodes.local[node]);
    }
    data.set(trs.t, layout.restTranslation + j * 3);
    data.set(trs.r, layout.restRotation + j * 4);
    data.set(trs.s, layout.restScale + j * 3);
    if (parentSlot[slot] === -1) {
      // Non-joint ancestors of a root still move the skeleton (glTF joint global transforms).
      const p = nodes.parent[node];
      const m = p === -1 ? mat4Identity() : globalMatrix(nodes, p);
      if (!rootMatrix) rootMatrix = m;
      else if (!mat4Equal(rootMatrix, m, 1e-6)) fail('has root joints under differently transformed non-joint parents');
    }
  }
  data.set(rootMatrix ?? mat4Identity(), layout.rootMatrix);
  const name = typeof skin.name === 'string' && skin.name ? skin.name : `skin${skinIndex}`;
  return { skin: skinIndex, name, jointCount, names, parents, data, slotToJoint, nodeToJoint };
}

export interface BuiltClip {
  name: string;
  /** Index into the asset's skeleton list; −1 for a clip that moves only materials. */
  skeleton: number;
  duration: number;
  encoding: string;
  data: Uint8Array;
  channelCount: number;
  trackCount: number;
  keyCount: number;
  /** Different key times, however many channels or tracks have a key at each. */
  keyTimes: number;
  /** Compressed clips: sizes and measured error. */
  compression?: CompressionReport;
  /** What its property channels move (TocClip.properties); absent when it has none. */
  properties?: TocPropertyTarget[];
  /** What its material channels move (TocClip.targets); absent when it has none. */
  targets?: TocClipTarget[];
}

/**
 * The material channels of one animation (ARCHITECTURE §8, Material animation; pointer.ts), mapped to the model:
 * `targets` the model-local material and slot each moves, each channel's `target` an index into it.
 */
export interface MaterialChannels {
  targets: TocClipTarget[];
  /** What its property channels (CLIP_PATH_PROPERTY) move; their `target` indexes this. */
  properties: TocPropertyTarget[];
  channels: { target: number; path: number; interpolation: number; input: number; output: number }[];
}

export interface ClipBuildOptions {
  /**
   * Try 'reduced-q16' compression for every eligible clip. `true` uses the defaults
   * (0.2 mm model-space tolerance at every joint and 3 cm around it).
   */
  compress?: boolean | CompressOptions;
  /**
   * Per animation (glTF index), its material channels: they join the clip of the animation's first skeleton, or make
   * a clip of their own (skeleton −1) when it moves no joint. A clip with them is never compressed.
   */
  materials?: readonly (MaterialChannels | null)[];
}

/** The sampled-f32 section built below, viewed as the reader's ClipData (for the compressor). */
export function sampledSectionToClipData(bytes: Uint8Array, name: string, duration: number): ClipData {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const trackCount = dv.getUint32(0, true), channelCount = dv.getUint32(4, true);
  const l = clipSectionLayout(trackCount, channelCount);
  const data = new Float32Array((bytes.length - l.dataByteOffset) / 4);
  for (let i = 0; i < data.length; i++) data[i] = dv.getFloat32(l.dataByteOffset + i * 4, true);
  const word = (w: number): number => dv.getUint32(w * 4, true);
  const channelPath = Uint8Array.from({ length: channelCount }, (_, k) => word(l.channels + k * 4 + 1) & 0xff);
  const weights = channelPath.includes(CLIP_PATH_WEIGHTS);
  return {
    name, skeleton: 0, duration,
    trackKeyCount: Uint32Array.from({ length: trackCount }, (_, t) => word(l.tracks + t * 2)),
    trackFirstTime: Uint32Array.from({ length: trackCount }, (_, t) => word(l.tracks + t * 2 + 1)),
    channelJoint: Uint16Array.from({ length: channelCount }, (_, k) => word(l.channels + k * 4)),
    channelPath,
    channelInterpolation: Uint8Array.from({ length: channelCount }, (_, k) => (word(l.channels + k * 4 + 1) >>> 8) & 0xff),
    channelTrack: Uint32Array.from({ length: channelCount }, (_, k) => word(l.channels + k * 4 + 2)),
    channelFirstValue: Uint32Array.from({ length: channelCount }, (_, k) => word(l.channels + k * 4 + 3)),
    data,
    ...(weights ? { channelWeights: Uint16Array.from({ length: channelCount }, (_, k) => (channelPath[k] === CLIP_PATH_WEIGHTS ? word(l.channels + k * 4 + 1) >>> 16 : 0)) } : {}),
  };
}

/** Skeleton section floats of a built skeleton as the runtime's SkeletonInput (the compressor and the pose bounds build a skeleton from it). */
export function skeletonInput(b: BuiltSkeleton): { names: string[]; parents: number[]; rootMatrix: Float32Array; inverseBind: Float32Array; restTranslation: Float32Array; restRotation: Float32Array; restScale: Float32Array } {
  const l = skeletonSectionLayout(b.jointCount), d = b.data, n = b.jointCount;
  return {
    names: b.names, parents: b.parents,
    rootMatrix: d.subarray(l.rootMatrix, l.rootMatrix + 16),
    inverseBind: d.subarray(l.inverseBind, l.inverseBind + 16 * n),
    restTranslation: d.subarray(l.restTranslation, l.restTranslation + 3 * n),
    restRotation: d.subarray(l.restRotation, l.restRotation + 4 * n),
    restScale: d.subarray(l.restScale, l.restScale + 3 * n),
  };
}

/**
 * Uses the compressed form when its measured error meets the tolerance.
 * Keeps the sampled clip and warns if compression fails or exceeds the tolerance.
 */
export function compressBuiltClip(clip: BuiltClip, skeleton: BuiltSkeleton, options: CompressOptions, warn: (m: string) => void): BuiltClip {
  let result;
  try {
    result = compressClip(skeletonInput(skeleton), sampledSectionToClipData(clip.data, clip.name, clip.duration), options);
  } catch (e) {
    warn(`clip '${clip.name}' kept uncompressed: ${(e as Error).message}`);
    return clip;
  }
  const r = result.report;
  if (!r.withinTolerance) {
    warn(`clip '${clip.name}' kept uncompressed: compression error ${(r.maxError * 1000).toFixed(3)} mm at '${r.maxErrorJoint}' exceeds the ${(r.tolerance * 1000).toFixed(3)} mm tolerance`);
    return clip;
  }
  const channels = result.fields.channelJoint.length;
  return {
    ...clip,
    encoding: CLIP_ENCODING_REDUCED_Q16,
    data: result.bytes,
    channelCount: channels,
    trackCount: channels,
    keyCount: r.keys,
    keyTimes: result.fields.frameCount,
    compression: r,
  };
}

const PATHS: Record<string, number> = { translation: 0, rotation: 1, scale: 2 };
const INTERPOLATIONS: Record<string, number> = { STEP: 0, LINEAR: 1, CUBICSPLINE: 2 };

interface PendingChannel {
  /** Joint, or the first morph weight for a weights channel. */
  joint: number;
  path: number;
  interpolation: number;
  input: number;
  output: number;
  /** Morph weights a weights channel drives (0 for a joint channel). */
  count: number;
}

/**
 * How many different times the tracks have a key at. Different as pose-bounds.ts's set of sample times has it (0 and -0
 * are one; no time is NaN here), so the count is never below what is sampled at keys.
 */
function differentTimes(glb: Glb, tracks: readonly Float32Array[], where: string): number {
  const total = tracks.reduce((n, t) => n + t.length, 0);
  chargeBytes(glb, total * 4, `the key times of ${where}`);
  chargeSteps(glb, total, `the key times of ${where}`);
  const all = new Float32Array(total);
  let at = 0, count = 0;
  for (const t of tracks) { all.set(t, at); at += t.length; }
  all.sort();
  for (let i = 0; i < all.length; i++) if (i === 0 || all[i] !== all[i - 1]) count++;
  return count;
}

export function buildClips(glb: Glb, skeletons: BuiltSkeleton[], warn: (m: string) => void, options: ClipBuildOptions = {}): BuiltClip[] {
  const animations: any[] = glb.json.animations ?? [];
  const clips: BuiltClip[] = [];
  for (let animIndex = 0; animIndex < animations.length; animIndex++) {
    const anim = animations[animIndex];
    if (typeof anim !== 'object' || anim === null) throw new GlbError(`${glb.file}: animations[${animIndex}] is not an object`);
    const name = typeof anim.name === 'string' && anim.name ? anim.name : `animation${animIndex}`;
    const where = `animations[${animIndex}] ('${name}')`;
    const fail = (msg: string): never => {
      throw new GlbError(`${glb.file}: ${where}: ${msg}`);
    };
    const channels: any[] = Array.isArray(anim.channels) ? anim.channels : fail('has no channels array');
    const samplers: any[] = Array.isArray(anim.samplers) ? anim.samplers : fail('has no samplers array');
    const perSkeleton = new Map<number, PendingChannel[]>();
    // Joint and path of each channel kept, per skeleton, in a set: an animation can hold many channels.
    const keptOf = new Map<number, Set<string>>();
    let unmorphed = 0;
    let nonJoint = 0;
    for (let ci = 0; ci < channels.length; ci++) {
      const ch = channels[ci];
      const target = ch?.target;
      // KHR_animation_pointer channels are read by pointer.ts and come in through options.materials.
      if (target?.path === 'pointer') continue;
      if (!target || target.node === undefined) {
        warn(`${glb.file}: ${where} channel ${ci} has no target node; skipped`);
        continue;
      }
      const weights = target.path === 'weights';
      // Own keys only: a path or interpolation named after an inherited property ('constructor') is unknown.
      const path = weights ? CLIP_PATH_WEIGHTS : Object.hasOwn(PATHS, target.path) ? PATHS[target.path] : undefined;
      if (path === undefined) return fail(`channel ${ci} has unknown path ${target.path}`);
      const si = ch.sampler;
      if (!Number.isInteger(si) || si < 0 || si >= samplers.length) fail(`channel ${ci} refers to missing sampler ${si}`);
      const sampler = samplers[si];
      if (typeof sampler !== 'object' || sampler === null) fail(`sampler ${si} is not an object`);
      const interpolation = Object.hasOwn(INTERPOLATIONS, sampler.interpolation ?? 'LINEAR') ? INTERPOLATIONS[sampler.interpolation ?? 'LINEAR'] : undefined;
      if (interpolation === undefined) return fail(`sampler ${si} has unknown interpolation ${sampler.interpolation}`);
      let found = -1;
      for (let s = 0; s < skeletons.length && found < 0; s++) {
        // A weights channel goes to the skeleton that carries that node's morph weights (build.ts).
        const range = weights ? skeletons[s].weightsOf?.get(target.node) : undefined;
        const j = weights ? range?.first : skeletons[s].nodeToJoint.get(target.node);
        if (j !== undefined) {
          found = s;
          const list = perSkeleton.get(s) ?? [];
          const kept = keptOf.get(s) ?? new Set<string>();
          keptOf.set(s, kept);
          if (kept.has(`${j} ${path}`)) {
            warn(`${glb.file}: ${where} animates ${target.path} of ${weights ? `node ${target.node}` : `joint ${j}`} twice; kept the first`);
          } else {
            kept.add(`${j} ${path}`);
            list.push({ joint: j, path, interpolation, input: sampler.input, output: sampler.output, count: range ? range.count : 0 });
          }
          perSkeleton.set(s, list);
        }
      }
      if (found < 0 && weights) unmorphed++;
      else if (found < 0) nonJoint++;
    }
    if (unmorphed > 0) warn(`${glb.file}: ${where} animates the morph weights of ${unmorphed} nodes whose meshes have no morph targets; skipped`);
    if (nonJoint > 0) warn(`${glb.file}: ${where} animates ${nonJoint} channels of nodes that are not joints; ignored`);

    // Material channels join the clip of the first skeleton the animation moves, or make one of their own (−1).
    const entries = [...perSkeleton.entries()].sort((a, b) => a[0] - b[0]);
    const material = options.materials?.[animIndex] ?? null;
    if (material !== null && material.channels.length > 0) {
      const list = material.channels.map((c): PendingChannel => ({
        joint: c.target, path: c.path, interpolation: c.interpolation, input: c.input, output: c.output,
        count: c.path === CLIP_PATH_PROPERTY ? material.properties[c.target].rest.length : 0,
      }));
      if (entries.length > 0) entries[0][1].push(...list);
      else entries.push([-1, list]);
    }
    for (const [s, list] of entries) {
      // Joint channels in the order they always had, then weights channels, then material channels.
      const rank = (c: PendingChannel): number => (c.path === CLIP_PATH_WEIGHTS ? 1 : c.path >= CLIP_PATH_TEXTURE_OFFSET ? 2 : 0);
      list.sort((a, b) => rank(a) - rank(b) || a.joint - b.joint || a.path - b.path);
      const trackOf = new Map<number, number>();
      const times: Float32Array[] = [];
      for (const c of list) {
        if (trackOf.has(c.input)) continue;
        const t = readFloatAccessor(glb, c.input, `${where} sampler input`, ['SCALAR']).data;
        // glTF 2.0 § 3.11: key times are float32. Integers read as seconds would let 4 bytes name a clip of 136 years.
        const inputType = glb.json.accessors[c.input].componentType;
        if (inputType !== 5126) fail(`sampler input accessor ${c.input} has componentType ${inputType}; glTF requires float key times`);
        for (let i = 0; i < t.length; i++) {
          if (!Number.isFinite(t[i])) fail(`sampler input accessor ${c.input} has a non-finite time`);
          if (i > 0 && t[i] < t[i - 1]) fail(`sampler input accessor ${c.input} times decrease at key ${i}`);
        }
        trackOf.set(c.input, times.length);
        times.push(t);
      }
      const values: Float32Array[] = [];
      let keyCount = 0;
      for (const c of list) {
        const keys = times[trackOf.get(c.input) as number].length;
        const property = c.path === CLIP_PATH_PROPERTY ? pointerProperty(material!.properties[c.joint].property)! : null;
        const type = property !== null ? (c.count === 1 ? 'SCALAR' : `VEC${c.count}`)
          : c.path === CLIP_PATH_WEIGHTS || c.path === CLIP_PATH_TEXTURE_ROTATION ? 'SCALAR' : c.path === 1 ? 'VEC4'
            : c.path >= CLIP_PATH_TEXTURE_OFFSET ? 'VEC2' : 'VEC3';
        const out = readFloatAccessor(glb, c.output, `${where} sampler output`, [type]);
        if (property !== null) {
          // KHR_animation_pointer: a switch is unsigned bytes, false 0 and true anything else; a number is a float or
          // a normalised integer.
          const { componentType, normalized = false } = glb.json.accessors[c.output];
          const boolean = property.type === 'boolean';
          if (boolean ? componentType !== 5121 || normalized : componentType !== 5126 && !normalized) {
            fail(`sampler output accessor ${c.output} has componentType ${componentType}${normalized ? ' (normalised)' : ''}; ${property.path} takes ${boolean ? 'unsigned bytes, not normalised' : 'floats or normalised integers'}`);
          }
          if (boolean) for (let i = 0; i < out.data.length; i++) out.data[i] = out.data[i] === 0 ? 0 : 1;
        }
        // A weights channel has one value per target per key (glTF: per key, in-tangents, values, out-tangents).
        const expected = keys * (c.interpolation === 2 ? 3 : 1) * (c.path === CLIP_PATH_WEIGHTS ? c.count : 1);
        if (out.count !== expected) fail(`sampler output accessor ${c.output} has ${out.count} values, expected ${expected}`);
        for (let i = 0; i < out.data.length; i++) {
          if (!Number.isFinite(out.data[i])) fail(`sampler output accessor ${c.output} has a non-finite value`);
        }
        values.push(out.data);
        keyCount += keys;
      }
      const trackCount = times.length;
      const channelCount = list.length;
      const layout = clipSectionLayout(trackCount, channelCount);
      const floatCount = times.reduce((n, t) => n + t.length, 0) + values.reduce((n, v) => n + v.length, 0);
      chargeBytes(glb, layout.dataByteOffset + floatCount * 4, `the clip of ${where}`);
      const data = new Uint8Array(layout.dataByteOffset + floatCount * 4);
      const dv = new DataView(data.buffer);
      dv.setUint32(0, trackCount, true);
      dv.setUint32(4, channelCount, true);
      let f = 0;
      const writeFloats = (a: Float32Array): void => {
        for (let i = 0; i < a.length; i++) dv.setFloat32(layout.dataByteOffset + (f + i) * 4, a[i], true);
        f += a.length;
      };
      let duration = 0;
      times.forEach((t, k) => {
        dv.setUint32((layout.tracks + k * 2) * 4, t.length, true);
        dv.setUint32((layout.tracks + k * 2 + 1) * 4, f, true);
        if (t.length > 0 && t[t.length - 1] > duration) duration = t[t.length - 1];
        writeFloats(t);
      });
      list.forEach((c, k) => {
        const w = (layout.channels + k * 4) * 4;
        dv.setUint32(w, c.joint, true);
        // Bits 16–31 are the weights count of a weights channel (CLIP_PATH_WEIGHTS), 0 for a joint channel.
        dv.setUint32(w + 4, (c.path | (c.interpolation << 8) | (c.count << 16)) >>> 0, true);
        dv.setUint32(w + 8, trackOf.get(c.input) as number, true);
        dv.setUint32(w + 12, f, true);
        writeFloats(values[k]);
      });
      const clipName = perSkeleton.size > 1 ? `${name}/${skeletons[s].name}` : name;
      const moves = list.some((c) => c.path >= CLIP_PATH_TEXTURE_OFFSET && c.path !== CLIP_PATH_PROPERTY);
      const built: BuiltClip = {
        name: clipName,
        skeleton: s,
        duration,
        encoding: CLIP_ENCODING_SAMPLED_F32,
        data,
        channelCount,
        trackCount,
        keyCount,
        keyTimes: differentTimes(glb, times, where),
        ...(moves && material !== null ? { targets: material.targets } : {}),
        ...(list.some((c) => c.path === CLIP_PATH_PROPERTY) ? { properties: material!.properties } : {}),
      };
      // The compressor knows joints only: a clip that animates morph weights or materials stays sampled.
      const compress = list.some((c) => c.path === CLIP_PATH_WEIGHTS || c.path >= CLIP_PATH_TEXTURE_OFFSET) ? undefined : options.compress;
      clips.push(compress ? compressBuiltClip(built, skeletons[s], compress === true ? {} : compress, warn) : built);
    }
  }
  return clips;
}

