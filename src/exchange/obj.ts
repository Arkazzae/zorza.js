// Wavefront OBJ (the "Object Files (.obj)" appendix of Wavefront's Advanced Visualizer manual): polygonal
// geometry with its material library. Free-form curves and surfaces, lines and points are listed and skipped.

import { fail } from '../core/assert.ts';
import type { MaterialDesc, MeshDesc } from '../scene-contract/content-types.ts';
import {
  checkInput, checkTriangles, checkVertices, limitsOf, Lines, Losses, pacer, PACE_ITEMS, legacyTextOf, spaceOf, tokens,
  type ExchangeLoss, type ExportContent, type ExportOptions, type ImportOptions, type ImportResult,
} from './common.ts';
import { buildRaw, uniqueName } from './content.ts';
import { readMeshes } from './mesh-data.ts';
import { buildMaterials, materialName, num, parseMtl, writeMtl, type MtlMaterial, type ResolveFile } from './mtl.ts';
import { earBudget, polygonCost, triangulatePolygon } from './polygon.ts';

export type { ResolveFile } from './mtl.ts';

/** @experimental */
export interface ObjImportOptions extends ImportOptions {
  /** Reads `mtllib` libraries and their textures. Without it, or where it returns nothing, they are losses. */
  readonly resolve?: ResolveFile;
}

/** @experimental */
export interface ObjExportOptions extends ExportOptions {
  /** Base name of the library and textures the OBJ refers to. @default 'scene' */
  readonly name?: string;
}

/** The most side files one import asks the resolver for. */
const MAX_FILES = 256;

interface Draft {
  readonly name: string;
  /** Position, UV and normal of each vertex: indices into the file's lists; UV -1 is none, normal -1 - k a generated one. */
  readonly corners: number[];
  readonly vertexOf: Map<string, number>;
  /** Generated normals, three sums each; the meshes of one `o` block share them, so smoothing goes on across `g`. */
  readonly sums: number[];
  /** Triangles of each material, in order of first use. */
  readonly parts: Map<number, number[]>;
}

/**
 * Reads an OBJ and, through `resolve`, its materials. Each `o` or `g` starts a mesh and each `usemtl` a submesh.
 * Vertices without `vn` take normals from their smoothing group, flat where `s` is off or absent. Throws
 * EngineError naming the line of malformed input.
 * @experimental
 */
export async function importObj(input: Uint8Array | string, options: ObjImportOptions = {}): Promise<ImportResult> {
  const fn = 'importObj';
  const limits = limitsOf(fn, options.limits);
  checkInput(fn, input, limits);
  const space = spaceOf(fn, options.unit, options.up);
  const pace = pacer(options.signal);
  const losses = new Losses();
  const ears = earBudget();

  const files = new Map<string, Uint8Array | null>();
  let budget = limits.bytes - input.length;
  const file = async (path: string): Promise<Uint8Array | null> => {
    const known = files.get(path);
    if (known !== undefined) return known;
    if (options.resolve === undefined) return null;
    if (files.size >= MAX_FILES) fail(`${fn}: more than ${MAX_FILES} side files`);
    options.signal?.throwIfAborted();
    const got = await options.resolve(path, options.signal);
    options.signal?.throwIfAborted();
    const bytes = got === null || got === undefined ? null : typeof got === 'string' ? new TextEncoder().encode(got) : got;
    if (bytes !== null) {
      budget -= bytes.length;
      if (budget < 0) fail(`${fn}: ${path}: the input and its side files are more than limits.bytes (${limits.bytes})`);
    }
    files.set(path, bytes);
    return bytes;
  };

  const positions: number[] = [], uvs: number[] = [], normals: number[] = [];
  const library = new Map<string, MtlMaterial>();
  const parsed = new Set<string>();
  const materialNames: string[] = [];
  const materialOf = new Map<string, number>();
  const drafts = new Map<string, Draft>();
  let object = '', group = '', material = '', smoothing = 0, triangles = 0, vertices = 0, block = 0;
  // Of the current `o` block: the generated normals, and the one of a position in a smoothing group.
  let sums: number[] = [], smooth = new Map<string, number>();
  let draft: Draft | null = null;

  const lines = new Lines(legacyTextOf(input));
  const bad = (what: string): never => fail(`${fn}: line ${lines.line}: ${what}`);
  const numbers = (t: string[], count: number, into: number[]): void => {
    if (t.length <= count) bad(`'${t[0]}' needs ${count} numbers`);
    for (let c = 1; c <= count; c++) {
      const v = Number(t[c]);
      if (!Number.isFinite(Math.fround(v))) bad(`'${t[c].slice(0, 40)}' is not a finite number`);
      into.push(v);
    }
  };
  /** A 1-based index, or a negative one counted back from the last element so far. */
  const index = (word: string, count: number, what: string): number => {
    const v = Number(word);
    const i = v < 0 ? count + v : v - 1;
    if (!Number.isInteger(v) || v === 0 || i < 0 || i >= count) bad(`${what} index ${word.slice(0, 20)}, with ${count} so far`);
    return i;
  };
  const corner: number[] = [], cornerUv: number[] = [], cornerNormal: number[] = [], ring: number[] = [], cut: number[] = [];

  // Lines read since the last call of the pacer, and the cost of their large polygons.
  let due = 0;
  const face = (t: string[]): void => {
    const n = t.length - 1;
    if (n < 3) { losses.add('f', 'a face with fewer than three corners was dropped'); return; }
    checkTriangles(fn, triangles += n - 2, limits, `line ${lines.line}`);
    corner.length = cornerUv.length = cornerNormal.length = 0;
    for (let k = 1; k <= n; k++) {
      const s = t[k].split('/');
      if (s.length > 3) bad(`'${t[k].slice(0, 40)}' is not v, v/vt, v//vn or v/vt/vn`);
      corner.push(index(s[0], positions.length / 3, 'vertex'));
      cornerUv.push(s[1] ? index(s[1], uvs.length / 2, 'texture vertex') : -1);
      cornerNormal.push(s[2] ? index(s[2], normals.length / 3, 'normal') : -1);
    }
    cut.length = 0;
    const fanned = triangulatePolygon(positions, corner, cut, ears);
    if (fanned !== null) losses.add('f', fanned);
    due += polygonCost(n);

    // By the `o` block, not its name: a second object of a used name is a mesh of its own.
    const key = `${block}\n${group}`;
    let d = draft ?? drafts.get(key);
    if (d === undefined) {
      d = { name: group || object || options.name || 'obj', corners: [], vertexOf: new Map(), sums, parts: new Map() };
      drafts.set(key, d);
    }
    draft = d;
    let m = materialOf.get(material);
    if (m === undefined) {
      m = materialNames.push(material || 'default') - 1;
      materialOf.set(material, m);
    }
    let part = d.parts.get(m);
    if (part === undefined) d.parts.set(m, part = []);

    // Newell's normal of the whole polygon, twice its area long: the weight of a generated normal.
    let nx = 0, ny = 0, nz = 0, flat = -1;
    if (cornerNormal.includes(-1)) {
      for (let k = 0; k < n; k++) {
        const a = corner[k] * 3, b = corner[(k + 1) % n] * 3;
        nx += (positions[a + 1] - positions[b + 1]) * (positions[a + 2] + positions[b + 2]);
        ny += (positions[a + 2] - positions[b + 2]) * (positions[a] + positions[b]);
        nz += (positions[a] - positions[b]) * (positions[a + 1] + positions[b + 1]);
      }
    }
    ring.length = 0;
    for (let k = 0; k < n; k++) {
      let normal = cornerNormal[k];
      if (normal < 0) {
        let slot: number;
        if (smoothing === 0) slot = flat < 0 ? (flat = sums.push(0, 0, 0) / 3 - 1) : flat;
        else {
          const at = `${corner[k]}/${smoothing}`;
          const found = smooth.get(at);
          slot = found ?? sums.push(0, 0, 0) / 3 - 1;
          if (found === undefined) smooth.set(at, slot);
        }
        sums[slot * 3] += nx;
        sums[slot * 3 + 1] += ny;
        sums[slot * 3 + 2] += nz;
        normal = -1 - slot;
      } else normal += 0x40000000;
      // File normals are kept apart from generated ones by the offset above.
      const id = `${corner[k]},${cornerUv[k]},${normal}`;
      let v = d.vertexOf.get(id);
      if (v === undefined) {
        checkVertices(fn, ++vertices, limits, `line ${lines.line}`);
        v = d.corners.push(corner[k], cornerUv[k], normal) / 3 - 1;
        d.vertexOf.set(id, v);
      }
      ring.push(v);
    }
    for (const k of cut) part.push(ring[k]);
  };

  for (let line = lines.next(); line !== null; line = lines.next()) {
    if (line.endsWith('\\')) {
      // Joined once: a string grown line by line is copied for every line.
      const parts: string[] = [];
      while (line.endsWith('\\')) {
        parts.push(line.slice(0, -1));
        line = lines.next() ?? '';
        if (++due >= PACE_ITEMS) {
          due = 0;
          const wait = pace();
          if (wait) await wait;
        }
      }
      parts.push(line);
      line = parts.join(' ');
    }
    const hash = line.indexOf('#');
    const t = tokens(hash < 0 ? line : line.slice(0, hash));
    if (++due >= PACE_ITEMS) {
      due = 0;
      const wait = pace();
      if (wait) await wait;
    }
    if (t.length === 0) continue;
    const rest = (): string => t.slice(1).join(' ');
    switch (t[0]) {
      case 'v':
        checkVertices(fn, positions.length / 3 + 1, limits, `line ${lines.line}`);
        numbers(t, 3, positions);
        if (t.length >= 7) losses.add('v r g b', 'vertex colours are not read from OBJ');
        else if (t.length === 5 && Number(t[4]) !== 1) losses.add('v w', 'the weight of a vertex is not read');
        break;
      case 'vt':
        checkVertices(fn, uvs.length / 2 + 1, limits, `line ${lines.line}`);
        numbers(t, t.length > 2 ? 2 : 1, uvs);
        if (t.length === 2) uvs.push(0);
        if (t.length > 3 && Number(t[3]) !== 0) losses.add('vt w', 'the third texture coordinate is not read');
        break;
      case 'vn':
        checkVertices(fn, normals.length / 3 + 1, limits, `line ${lines.line}`);
        numbers(t, 3, normals);
        break;
      case 'f': face(t); break;
      case 'o':
        object = rest(); group = ''; draft = null;
        block++; sums = []; smooth = new Map();
        break;
      case 'g': group = rest(); draft = null; break;
      case 'usemtl': material = materialName(line); break;
      case 's': {
        // `s on`, and `s` alone, are what some writers put for one group.
        const s = t[1] === 'off' ? 0 : t[1] === undefined || t[1] === 'on' ? 1 : Number(t[1]);
        if (!Number.isInteger(s) || s < 0) bad(`smoothing group '${rest().slice(0, 40)}'`);
        smoothing = s;
        break;
      }
      case 'mtllib': {
        const all = rest().replaceAll('\\', '/');
        // Names are separated by spaces, and file names may hold them: the whole line is tried first.
        const whole = await file(all);
        const names = whole !== null || t.length === 2 ? [all] : t.slice(1).map((s) => s.replaceAll('\\', '/'));
        for (const name of names) {
          if (parsed.has(name)) continue;
          parsed.add(name);
          const bytes = await file(name);
          if (bytes === null) losses.add(`mtllib ${name}`, 'the material library was not resolved');
          else parseMtl(fn, legacyTextOf(bytes), name, library, losses);
        }
        break;
      }
      default: losses.add(t[0].slice(0, 40), 'statement not read');
    }
  }

  const meshes: MeshDesc[] = [];
  const names = new Set<string>();
  for (const d of drafts.values()) {
    options.signal?.throwIfAborted();
    const n = d.corners.length / 3;
    // Vertices in the order of the file's positions, so that a file written per vertex keeps its order.
    const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => d.corners[a * 3] - d.corners[b * 3] || a - b);
    const to = new Uint32Array(n);
    const p = new Float32Array(n * 3), nrm = new Float32Array(n * 3), uv = new Float32Array(n * 2);
    let textured = false;
    for (let i = 0; i < n; i++) {
      const from = order[i];
      to[from] = i;
      const v = d.corners[from * 3], t = d.corners[from * 3 + 1], code = d.corners[from * 3 + 2];
      for (let c = 0; c < 3; c++) p[i * 3 + c] = positions[v * 3 + c];
      if (code >= 0) {
        for (let c = 0; c < 3; c++) nrm[i * 3 + c] = normals[(code - 0x40000000) * 3 + c];
      } else {
        const s = (-1 - code) * 3;
        const l = Math.hypot(d.sums[s], d.sums[s + 1], d.sums[s + 2]) || 1;
        for (let c = 0; c < 3; c++) nrm[i * 3 + c] = d.sums[s + c] / l;
      }
      if (t >= 0) {
        // OBJ texture coordinates start at the bottom left, the engine's at the top left.
        uv[i * 2] = uvs[t * 2];
        uv[i * 2 + 1] = 1 - uvs[t * 2 + 1];
        textured = true;
      }
    }
    let total = 0;
    for (const part of d.parts.values()) total += part.length;
    const indices = new Uint32Array(total);
    const submeshes = [];
    let at = 0;
    for (const [m, part] of d.parts) {
      submeshes.push({ firstIndex: at, indexCount: part.length, material: m });
      for (const v of part) indices[at++] = to[v];
    }
    meshes.push(buildRaw(fn, { name: uniqueName(d.name, names), positions: p, normals: nrm, ...(textured ? { uvs: uv } : {}), indices, submeshes }, space, losses));
  }
  const built = await buildMaterials(materialNames, library, file, losses);
  options.signal?.throwIfAborted();
  return { meshes, materials: built.materials, textures: built.textures, losses: losses.list() };
}

/**
 * Writes the meshes as an OBJ, one object each with a `usemtl` per submesh, with its MTL and texture files. The
 * OBJ names the library `<name>.mtl`.
 * @experimental
 */
export function exportObj(content: ExportContent, options: ObjExportOptions = {}): { obj: string; mtl: string; files: Record<string, Uint8Array>; losses: ExchangeLoss[] } {
  const fn = 'exportObj';
  const losses = new Losses();
  const base = options.name ?? 'scene';
  if (!/^[^\s\\/]+$/.test(base)) fail(`${fn}: name is '${base}', not a file name without spaces`);
  const meshes = readMeshes(fn, content, spaceOf(fn, options.unit, options.up), losses);
  // What the importer reads back: a `usemtl` or `newmtl` name keeps everything but line ends and a trailing
  // backslash (a continuation); an `o` name also loses `#` (a comment) and runs of spaces.
  const materialText = (s: string): string => {
    let end = s.length;
    while (end > 0 && /[\\\s]/.test(s[end - 1])) end--;
    return s.slice(0, end).replace(/[\r\n]+/g, ' ').trimStart() || 'unnamed';
  };
  const objectText = (s: string): string => s.replace(/[#\\\s]+/g, ' ').trim() || 'unnamed';
  const renamed = (element: string, from: string, to: string): string => {
    if (from !== to) losses.add(element, `written as '${to}'`);
    return to;
  };

  const used = new Map<number, { name: string; desc: MaterialDesc }>();
  const taken = new Set<string>();
  const materialOf = (index: number): string => {
    let m = used.get(index);
    if (m === undefined) {
      const desc = content.materials?.[index] ?? (content.materials ? fail(`${fn}: no material ${index}`) : {});
      const given = desc.name ?? `material${index}`;
      m = { name: renamed(`material '${given}'.name`, given, uniqueName(materialText(given), taken)), desc };
      used.set(index, m);
    }
    return m.name;
  };

  const out = ['# written by zorzajs', `mtllib ${base}.mtl`];
  let v = 1, t = 1;
  const objects = new Set<string>();
  for (const mesh of meshes) {
    out.push(`o ${renamed(`mesh '${mesh.name}'.name`, mesh.name, uniqueName(objectText(mesh.name), objects))}`);
    const { positions: p, normals: n, uvs } = mesh;
    for (let i = 0; i < mesh.count; i++) out.push(`v ${num(p[i * 3])} ${num(p[i * 3 + 1])} ${num(p[i * 3 + 2])}`);
    if (uvs) for (let i = 0; i < mesh.count; i++) out.push(`vt ${num(uvs[i * 2])} ${num(1 - uvs[i * 2 + 1])}`);
    for (let i = 0; i < mesh.count; i++) out.push(`vn ${num(n[i * 3])} ${num(n[i * 3 + 1])} ${num(n[i * 3 + 2])}`);
    // v and vn run together; vt counts only the meshes that have UVs.
    const corner = (i: number): string => `${v + i}/${uvs ? t + i : ''}/${v + i}`;
    for (const part of mesh.parts) {
      out.push(`usemtl ${materialOf(part.material)}`);
      for (let k = 0; k < part.indices.length; k += 3) out.push(`f ${corner(part.indices[k])} ${corner(part.indices[k + 1])} ${corner(part.indices[k + 2])}`);
    }
    v += mesh.count;
    if (uvs) t += mesh.count;
    if (mesh.colors) losses.add(`mesh '${mesh.name}'.colors`, 'OBJ holds no vertex colours');
  }
  out.push('');
  const { mtl, files } = writeMtl(fn, [...used.values()], content.textures, base, losses);
  return { obj: out.join('\n'), mtl, files, losses: losses.list() };
}
