// Experiment (0.9.0, four UV sets): an offline glTF-to-glTF step that brings a file's textures onto the two UV sets
// a Zorza pack holds. It changes JSON only: attribute names, texCoord numbers and KHR_texture_transform (glTF 2.0
// §3.7.2.1, KHR_texture_transform 1.0). No accessor or image is rewritten, so an attribute it stops naming stays in
// the BIN chunk, which the packer does not read.
//
// Two moves, per group of materials that share primitives (KHR_materials_variants included):
//   merge   a set that is an affine copy of another on every primitive of the group is dropped, and the textures that
//           sampled it sample the other one through a texture transform;
//   rename  the sets that are left are renamed to TEXCOORD_0 and TEXCOORD_1.
// A group that still samples three or more sets is left as it was and named in the report.

import * as uvAffine from '../../src/core/math/uv-affine.ts';
import type { UvAffine } from '../../src/core/math/uv-affine.ts';
import { affineOfTransform } from '../../src/asset/texture-transform.ts';
import { parseGlb, readFloatAccessor } from '../../src/pack/glb.ts';
import type { Glb, GltfJson } from '../../src/pack/glb.ts';

export interface RemapReport {
  /** Sets renamed: "material 'm': TEXCOORD_3 is now TEXCOORD_1". */
  renamed: string[];
  /** Sets replaced by a texture transform of another set. */
  merged: string[];
  /** Attributes no longer named. */
  dropped: string[];
  /** What this step leaves as it was, and why. */
  refused: string[];
}

export interface RemapOptions {
  /** Largest difference, in UV units, between a set and the affine copy that replaces it. @default 1 / 65536 */
  tolerance?: number;
}

/** A texture reference of a material: its textureInfo object and the slot name ("normalTexture"). */
interface Ref { info: GltfJson; slot: string }

const TRANSFORM = 'KHR_texture_transform';

function textureRefs(node: GltfJson, out: Ref[]): Ref[] {
  for (const [key, value] of Object.entries(node ?? {})) {
    if (typeof value !== 'object' || value === null) continue;
    if (key.endsWith('Texture') && typeof (value as GltfJson).index === 'number') out.push({ info: value as GltfJson, slot: key });
    else if (key !== 'extras') textureRefs(value as GltfJson, out);
  }
  return out;
}

const setOf = (info: GltfJson): number => info.extensions?.[TRANSFORM]?.texCoord ?? info.texCoord ?? 0;

function matrixOf(info: GltfJson): UvAffine {
  const t = info.extensions?.[TRANSFORM];
  return affineOfTransform(t ? { offset: t.offset ?? [0, 0], rotation: t.rotation ?? 0, scale: t.scale ?? [1, 1] } : null);
}

/** offset, rotation and scale of a map, or null when its axes are not perpendicular (a shear has no such form). */
export function decomposeAffine(m: ArrayLike<number>): { offset: [number, number]; rotation: number; scale: [number, number] } | null {
  const [a, b, c, d, tx, ty] = Array.from(m);
  const sx = Math.hypot(a, c);
  if (!(sx > 0)) return null;
  if (Math.abs(a * b + c * d) > 1e-6 * sx * Math.hypot(b, d)) return null;
  // Columns are (sx·cos, −sx·sin) and (sy·sin, sy·cos), as affineOfTransform builds them.
  const rotation = Math.atan2(-c, a);
  const sy = b * Math.sin(rotation) + d * Math.cos(rotation);
  const clean = (v: number): number => (Math.abs(v - Math.round(v * 1e6) / 1e6) < 1e-9 ? Math.round(v * 1e6) / 1e6 + 0 : v);
  return { offset: [clean(tx), clean(ty)], rotation: clean(rotation), scale: [clean(sx), clean(sy)] };
}

/** The map M with `to` = M(`from`) at every vertex of every pair of streams, or null. */
export function fitAffine(pairs: readonly { from: ArrayLike<number>; to: ArrayLike<number> }[], tolerance: number): UvAffine | null {
  // Least squares over [u, v, 1] for u' and v', centred so the 2 × 2 system stays well conditioned.
  let n = 0, mu = 0, mv = 0, nu = 0, nv = 0;
  for (const p of pairs) {
    for (let i = 0; i < p.from.length; i += 2, n++) {
      mu += p.from[i]; mv += p.from[i + 1];
      nu += p.to[i]; nv += p.to[i + 1];
    }
  }
  if (n === 0) return null;
  mu /= n; mv /= n; nu /= n; nv /= n;
  let uu = 0, uv = 0, vv = 0, au = 0, bu = 0, av = 0, bv = 0;
  for (const p of pairs) {
    for (let i = 0; i < p.from.length; i += 2) {
      const u = p.from[i] - mu, v = p.from[i + 1] - mv, x = p.to[i] - nu, y = p.to[i + 1] - nv;
      uu += u * u; uv += u * v; vv += v * v;
      au += u * x; bu += v * x; av += u * y; bv += v * y;
    }
  }
  const det = uu * vv - uv * uv;
  // Collinear source UVs leave the map undetermined.
  if (!(det > 1e-12 * uu * vv)) return null;
  const a = (au * vv - bu * uv) / det, b = (bu * uu - au * uv) / det;
  const c = (av * vv - bv * uv) / det, d = (bv * uu - av * uv) / det;
  const m = [a, b, c, d, nu - a * mu - b * mv, nv - c * mu - d * mv];
  for (const p of pairs) {
    for (let i = 0; i < p.from.length; i += 2) {
      const u = p.from[i], v = p.from[i + 1];
      if (Math.abs(a * u + b * v + m[4] - p.to[i]) > tolerance || Math.abs(c * u + d * v + m[5] - p.to[i + 1]) > tolerance) return null;
    }
  }
  return m;
}

/** Materials a KHR_animation_pointer channel writes a texture transform of. */
function animatedMaterials(json: GltfJson): Set<number> {
  const out = new Set<number>();
  for (const animation of json.animations ?? []) {
    for (const channel of animation.channels ?? []) {
      const pointer = channel.target?.extensions?.KHR_animation_pointer?.pointer;
      const hit = typeof pointer === 'string' && /^\/materials\/(\d+)\/.*KHR_texture_transform/.exec(pointer);
      if (hit) out.add(Number(hit[1]));
    }
  }
  return out;
}

interface Group { materials: number[]; prims: { prim: GltfJson; where: string }[] }

/** Materials joined by the primitives that can draw with them. */
function groupsOf(json: GltfJson): Group[] {
  const parent = new Map<number, number>();
  const find = (m: number): number => {
    const p = parent.get(m) ?? m;
    if (p === m) return m;
    const root = find(p);
    parent.set(m, root);
    return root;
  };
  const used: { prim: GltfJson; where: string; materials: number[] }[] = [];
  (json.meshes ?? []).forEach((mesh: GltfJson, k: number) => {
    mesh.primitives.forEach((prim: GltfJson, i: number) => {
      const materials: number[] = [];
      if (prim.material !== undefined) materials.push(prim.material);
      for (const mapping of prim.extensions?.KHR_materials_variants?.mappings ?? []) materials.push(mapping.material);
      if (materials.length === 0) return;
      for (const m of materials.slice(1)) parent.set(find(m), find(materials[0]));
      used.push({ prim, where: `meshes[${k}].primitives[${i}]`, materials });
    });
  });
  const groups = new Map<number, Group>();
  for (const u of used) {
    const root = find(u.materials[0]);
    let g = groups.get(root);
    if (!g) groups.set(root, g = { materials: [], prims: [] });
    for (const m of u.materials) if (!g.materials.includes(m)) g.materials.push(m);
    g.prims.push({ prim: u.prim, where: u.where });
  }
  return [...groups.values()];
}

function remapGroup(glb: Glb, group: Group, animated: ReadonlySet<number>, tolerance: number, report: RemapReport): void {
  const json = glb.json;
  const refs = group.materials.flatMap(m => textureRefs(json.materials[m], []).map(r => ({ ...r, material: m })));
  if (refs.length === 0) return;
  const who = group.materials.map(m => `material '${json.materials[m].name ?? m}'`).join(', ');
  const sampled = [...new Set(refs.map(r => setOf(r.info)))].sort((a, b) => a - b);
  for (const { prim, where } of group.prims) {
    const missing = sampled.find(s => prim.attributes[`TEXCOORD_${s}`] === undefined);
    if (missing !== undefined) {
      report.refused.push(`${who}: ${where} has no TEXCOORD_${missing}, which its material samples`);
      return;
    }
  }

  // Merge: the lowest set that another is an affine copy of takes its textures.
  const read = new Map<number, Float32Array>();
  const stream = (accessor: number): Float32Array => {
    let data = read.get(accessor);
    if (!data) read.set(accessor, data = readFloatAccessor(glb, accessor, `TEXCOORD accessor ${accessor}`, ['VEC2']).data);
    return data;
  };
  const morphed = group.prims.some(p => (p.prim.targets ?? []).some((t: GltfJson) => Object.keys(t).some(k => k.startsWith('TEXCOORD_'))));
  const compressed = group.prims.some(p => p.prim.extensions?.KHR_draco_mesh_compression !== undefined);
  const kept = [...sampled];
  if (kept.length > 1 && (morphed || compressed)) {
    report.refused.push(`${who}: no set is merged, as ${morphed ? 'a morph target moves a UV set' : 'its UVs are Draco-compressed and are not read here'}`);
  }
  for (let j = kept.length - 1; j > 0 && !morphed && !compressed; j--) {
    const from = kept[j];
    for (let i = 0; i < j; i++) {
      const to = kept[i];
      const map = fitAffine(group.prims.map(p => ({ from: stream(p.prim.attributes[`TEXCOORD_${to}`]), to: stream(p.prim.attributes[`TEXCOORD_${from}`]) })), tolerance);
      if (!map) continue;
      const moved = refs.filter(r => setOf(r.info) === from);
      const identity = uvAffine.isIdentity(map, tolerance);
      let why = '';
      const placed = moved.map(r => {
        if (identity) return null;
        if (animated.has(r.material)) why = 'a clip moves its texture transform';
        // A normal map's tangent frame follows its UV set (glTF 2.0 §3.9.3): only a map that keeps the axes' directions is free.
        else if (/normalTexture$/i.test(r.slot) && !(Math.abs(map[1]) <= 1e-6 && Math.abs(map[2]) <= 1e-6 && map[0] > 0 && map[3] > 0)) {
          why = `${r.slot} would turn or mirror against its tangents`;
        }
        const parts = decomposeAffine(uvAffine.compose(uvAffine.create(), matrixOf(r.info), map));
        if (!parts) why ||= `${r.slot} would need a sheared transform`;
        return parts;
      });
      if (why) {
        report.refused.push(`${who}: TEXCOORD_${from} is a copy of TEXCOORD_${to} but is not merged, as ${why}`);
        continue;
      }
      moved.forEach((r, k) => {
        const parts = placed[k];
        r.info.texCoord = to;
        const old = r.info.extensions?.[TRANSFORM];
        if (parts) {
          r.info.extensions = { ...r.info.extensions, [TRANSFORM]: parts };
          json.extensionsUsed = [...new Set([...json.extensionsUsed ?? [], TRANSFORM])];
        } else if (old) delete old.texCoord;
      });
      report.merged.push(`${who}: TEXCOORD_${from} is ${identity ? 'a duplicate' : 'an affine copy'} of TEXCOORD_${to}`);
      kept.splice(j, 1);
      break;
    }
  }

  if (kept.length > 2) {
    report.refused.push(`${who}: samples ${kept.length} different UV sets (${kept.join(', ')}); a pack holds two`);
    return;
  }

  // Rename: sets 0 and 1 keep their numbers, the others take the free ones.
  const free = [0, 1].filter(s => !kept.includes(s));
  const rename = new Map(kept.map(s => [s, s < 2 ? s : free.shift()!]));
  for (const r of refs) {
    const next = rename.get(setOf(r.info))!;
    if (next === setOf(r.info)) continue;
    r.info.texCoord = next;
    const t = r.info.extensions?.[TRANSFORM];
    if (t) delete t.texCoord;
  }
  for (const [from, to] of rename) if (from !== to) report.renamed.push(`${who}: TEXCOORD_${from} is now TEXCOORD_${to}`);

  if (kept.length === sampled.length && [...rename].every(([from, to]) => from === to)) return;
  const targetOfSlot = new Set(rename.values());
  for (const { prim, where } of group.prims) {
    const maps: GltfJson[] = [prim.attributes, ...(prim.targets ?? [])];
    const draco = prim.extensions?.KHR_draco_mesh_compression?.attributes;
    if (draco) maps.push(draco);
    for (const attributes of maps) {
      const before = new Map(Object.keys(attributes).filter(k => k.startsWith('TEXCOORD_')).map(k => [Number(k.slice(9)), attributes[k]]));
      for (const s of before.keys()) delete attributes[`TEXCOORD_${s}`];
      for (const [from, to] of rename) if (before.has(from)) attributes[`TEXCOORD_${to}`] = before.get(from);
      for (const [s, accessor] of before) {
        if (rename.has(s)) continue;
        // Sets 0 and 1 stay where nothing moves onto them: a pack keeps TEXCOORD_1 as the lightmap set.
        if (s < 2 && !targetOfSlot.has(s)) attributes[`TEXCOORD_${s}`] = accessor;
        else if (attributes === prim.attributes && !sampled.includes(s)) report.dropped.push(`${where}: TEXCOORD_${s}, which no texture samples`);
      }
    }
  }
}

/** The container of `json` and the BIN chunk (glTF 2.0 §4.4). */
export function writeGlb(json: GltfJson, bin: Uint8Array | null): Uint8Array {
  const text = new TextEncoder().encode(JSON.stringify(json));
  const jsonLength = Math.ceil(text.length / 4) * 4, binLength = bin ? Math.ceil(bin.length / 4) * 4 : 0;
  const out = new Uint8Array(20 + jsonLength + (bin ? 8 + binLength : 0));
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, out.length, true);
  view.setUint32(12, jsonLength, true);
  view.setUint32(16, 0x4e4f534a, true);
  out.fill(0x20, 20, 20 + jsonLength);
  out.set(text, 20);
  if (bin) {
    view.setUint32(20 + jsonLength, binLength, true);
    view.setUint32(24 + jsonLength, 0x004e4942, true);
    out.set(bin, 28 + jsonLength);
  }
  return out;
}

/** `bytes` with its textures on at most two UV sets where this can be done without changing what is drawn. */
export function remapUvSets(bytes: Uint8Array, file: string, options: RemapOptions = {}): { bytes: Uint8Array; report: RemapReport } {
  const glb = parseGlb(bytes, file, { allowUnsupported: true });
  const report: RemapReport = { renamed: [], merged: [], dropped: [], refused: [] };
  const animated = animatedMaterials(glb.json);
  // A UV accessor may be shared between groups; reading stays valid because no accessor is rewritten.
  for (const group of groupsOf(glb.json)) remapGroup(glb, group, animated, options.tolerance ?? 1 / 65536, report);
  const changed = report.renamed.length + report.merged.length > 0;
  return { bytes: changed ? writeGlb(glb.json, glb.json.buffers?.length ? glb.buffers[0] : null) : bytes, report };
}
