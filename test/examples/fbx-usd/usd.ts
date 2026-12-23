// USD to scene, from the UsdGeom and UsdShade schema documentation and the UsdPreviewSurface specification on
// openusd.org. One layer, without composition. The subset is in docs/development/experiments/fbx-usd.md.

import { fail } from '../../../src/core/assert.ts';
import { checkInput, limitsOf, type ExchangeLimits, type Limits } from '../../../src/exchange/common.ts';
import type { MaterialDesc, MaterialSampler } from '../../../src/scene-contract/content-types.ts';
import { compose, decompose, identity, invert, mul } from './matrix.ts';
import { buildPolygons, eulerQuat, imageType, SceneOut, type Converted, type Quat, type Vec3 } from '../../../tools/fbx/scene.ts';
import { parseUsda, type UsdAttribute, type UsdPrim, type UsdValue } from './usda.ts';
import { readZip } from './usdz.ts';

export interface UsdOptions {
  readonly limits?: ExchangeLimits;
  /** The bytes of a texture of a `.usda` file. A `.usdz` brings its own. */
  readonly resolve?: (path: string) => Uint8Array | null | Promise<Uint8Array | null>;
}

const FN = 'importUsd';

interface Stage {
  readonly out: SceneOut;
  readonly limits: Limits;
  readonly prims: Map<string, UsdPrim>;
  readonly resolve: UsdOptions['resolve'];
  readonly materials: Map<string, number>;
  readonly textures: Map<string, number | null>;
  root: number | null;
}

const valueOf = (a: UsdAttribute | undefined): UsdValue | undefined => a?.value ?? a?.sample;

/** `value` as a flat list of finite numbers, `size` to an element. */
function numbers(what: string, value: UsdValue | undefined, size = 1): number[] {
  const out: number[] = [];
  const walk = (v: UsdValue | undefined): void => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (typeof v === 'number' && Number.isFinite(v)) out.push(v);
    else fail(`${FN}: ${what} is not a list of finite numbers`);
  };
  walk(value);
  if (out.length % size !== 0) fail(`${FN}: ${what} has ${out.length} numbers, not a multiple of ${size}`);
  return out;
}

/** The attribute of a prim, its value taken from the first time sample where it has no default. */
function read(stage: Stage, prim: UsdPrim, name: string): UsdValue | undefined {
  const a = prim.attributes.get(name);
  if (a?.value === undefined && a?.sample !== undefined) {
    stage.out.losses.add(`${prim.path}.${name}`, 'animated: the first time sample is used');
  }
  return valueOf(a);
}

/** Follows a connection to the attribute or shader output it names, through material interface inputs. */
function source(stage: Stage, connect: string | undefined): { prim: UsdPrim; property: string } | null {
  for (let hops = 0; connect !== undefined && hops < 16; hops++) {
    const dot = connect.indexOf('.', connect.lastIndexOf('/'));
    const prim = stage.prims.get(dot < 0 ? connect : connect.slice(0, dot));
    if (!prim) return null;
    const property = dot < 0 ? '' : connect.slice(dot + 1);
    if (prim.type === 'Shader') return { prim, property };
    const a = prim.attributes.get(property);
    if (a?.connect === undefined) return { prim, property };
    connect = a.connect;
  }
  return null;
}

interface Input {
  readonly value?: UsdValue;
  readonly texture?: { readonly shader: UsdPrim; readonly channel: string; readonly file: string };
}

function input(stage: Stage, shader: UsdPrim, name: string, depth = 0): Input {
  const a = shader.attributes.get(`inputs:${name}`);
  if (a?.connect === undefined) return { value: valueOf(a) };
  const from = source(stage, a.connect);
  if (!from) return { value: valueOf(a) };
  if (from.prim.type !== 'Shader') return { value: valueOf(from.prim.attributes.get(from.property)) };
  if (valueOf(from.prim.attributes.get('info:id')) !== 'UsdUVTexture') {
    stage.out.losses.add(`${shader.path}.inputs:${name}`, 'a shader network other than a texture is not converted');
    return {};
  }
  if (depth > 0) return {};
  unread(stage, from.prim, TEXTURE_INPUTS);
  const file = input(stage, from.prim, 'file', depth + 1).value;
  if (!file || typeof file !== 'object' || !('asset' in file)) return {};
  return { texture: { shader: from.prim, channel: from.property.replace('outputs:', ''), file: file.asset } };
}

const WRAPS: Record<string, 'repeat' | 'clamp-to-edge' | 'mirror-repeat'> = { repeat: 'repeat', clamp: 'clamp-to-edge', mirror: 'mirror-repeat' };

async function texture(stage: Stage, t: NonNullable<Input['texture']>, usage: 'color' | 'emissive' | 'normal' | 'orm'): Promise<number | undefined> {
  const path = t.file.replace(/^(\.\/)+/, '');
  const key = `${usage}/${path}`;
  let index = stage.textures.get(key);
  if (index === undefined) {
    const bytes = (await stage.resolve?.(path)) ?? null;
    const mime = bytes ? imageType(bytes) : null;
    index = mime ? stage.out.textures.push({ name: path, bytes: bytes!, mime, usage }) - 1 : null;
    if (!mime) stage.out.losses.add(`texture '${path}'`, bytes ? 'the image is neither PNG nor JPEG' : 'the image file is not available');
    stage.textures.set(key, index);
  }
  const st = t.shader.attributes.get('inputs:st')?.connect;
  const reader = source(stage, st);
  if (reader && valueOf(reader.prim.attributes.get('info:id')) === 'UsdTransform2d') {
    stage.out.losses.add(reader.prim.path, 'UV transforms are not converted');
  }
  return index ?? undefined;
}

async function material(stage: Stage, path: string, doubleSided: boolean): Promise<number | null> {
  const key = `${path}/${doubleSided}`;
  const known = stage.materials.get(key);
  if (known !== undefined) return known;
  const { out } = stage;
  const prim = stage.prims.get(path);
  const surface = prim && source(stage, prim.attributes.get('outputs:surface')?.connect);
  if (!prim || !surface || valueOf(surface.prim.attributes.get('info:id')) !== 'UsdPreviewSurface') {
    out.losses.add(path, prim ? 'the material has no UsdPreviewSurface' : 'the bound material is not in this layer');
    return null;
  }
  const shader = surface.prim;
  unread(stage, shader, SURFACE_INPUTS);
  const scalar = (name: string, fallback: number): { factor: number; map?: Input['texture'] } => {
    const i = input(stage, shader, name);
    if (i.texture && !['metallic', 'roughness', 'occlusion', 'opacity'].includes(name)) {
      out.losses.add(`${shader.path}.inputs:${name}`, 'a texture in this input is not converted');
    }
    if (!i.texture) return { factor: i.value === undefined ? fallback : numbers(`${shader.path}.${name}`, i.value)[0] };
    // The texture's scale of the channel that is read is glTF's factor.
    const scale = valueOf(i.texture.shader.attributes.get('inputs:scale'));
    const channel = 'rgba'.indexOf(i.texture.channel);
    return { factor: scale === undefined || channel < 0 ? 1 : numbers(`${shader.path}.${name}`, scale, 4)[channel], map: i.texture };
  };
  const color = async (name: string, fallback: number, usage: 'color' | 'emissive') => {
    const i = input(stage, shader, name);
    const map = i.texture ? await texture(stage, i.texture, usage) : undefined;
    let factor = i.value === undefined ? [fallback, fallback, fallback] : numbers(`${shader.path}.${name}`, i.value, 3);
    if (i.texture) {
      // The texture's scale multiplies what it samples; a bias has no glTF counterpart.
      const scale = i.texture.shader.attributes.get('inputs:scale'), bias = i.texture.shader.attributes.get('inputs:bias');
      factor = scale ? numbers(`${shader.path}.scale`, valueOf(scale)).slice(0, 3) : [1, 1, 1];
      if (bias && numbers(`${shader.path}.bias`, valueOf(bias)).slice(0, 3).some((v) => v !== 0)) {
        out.losses.add(`${i.texture.shader.path}.inputs:bias`, 'a texture bias is not converted');
      }
      if (map === undefined) factor = [fallback, fallback, fallback];
    }
    return { factor, map, raw: i.texture };
  };

  const diffuse = await color('diffuseColor', 0.18, 'color');
  const emissive = await color('emissiveColor', 0, 'emissive');
  const metallic = scalar('metallic', 0), roughness = scalar('roughness', 0.5);
  const occlusion = scalar('occlusion', 1), opacity = scalar('opacity', 1);
  const desc: { -readonly [K in keyof MaterialDesc]: MaterialDesc[K] } = {
    name: prim.name, color: diffuse.factor, emissive: emissive.factor,
    metallic: metallic.factor, roughness: roughness.factor, occlusionStrength: 0, doubleSided,
  };
  if (diffuse.map !== undefined) desc.colorTexture = diffuse.map;
  if (emissive.map !== undefined) desc.emissiveTexture = emissive.map;

  // glTF reads roughness from green, metallic from blue and occlusion from red of one image.
  const orm = roughness.map ?? metallic.map;
  if (orm) {
    const index = await texture(stage, orm, 'orm');
    // Every channel of a grey PNG holds the same values, so any of them serves as green or blue.
    const bytes = index === undefined ? undefined : (out.textures[index] as { bytes?: Uint8Array }).bytes;
    const grey = bytes !== undefined && imageType(bytes) === 'image/png' && (bytes[25] === 0 || bytes[25] === 4);
    const fits = (m: Input['texture'], channel: string): boolean => !m || (m.file === orm.file && (grey || m.channel === channel));
    if (fits(roughness.map, 'g') && fits(metallic.map, 'b')) {
      desc.ormTexture = index;
    } else {
      out.losses.add(path, 'roughness and metallic textures that are not green and blue of one image are not converted');
      if (roughness.map) desc.roughness = 0.5;
      if (metallic.map) desc.metallic = 0;
    }
  }
  if (occlusion.map) {
    if (occlusion.map.channel === 'r' && (!orm || occlusion.map.file === orm.file)) {
      desc.ormTexture ??= await texture(stage, occlusion.map, 'orm');
      desc.occlusionStrength = 1;
      if (!orm) { desc.metallic = metallic.factor; desc.roughness = roughness.factor; }
      if (!orm && desc.ormTexture !== undefined) out.losses.add(path, 'an occlusion-only image also multiplies roughness and metallic in glTF');
    } else out.losses.add(path, 'this occlusion texture is not converted');
  }
  const normal = input(stage, shader, 'normal').texture;
  if (normal) {
    desc.normalTexture = await texture(stage, normal, 'normal');
    const has = (name: string, expected: number): boolean => {
      const a = valueOf(normal.shader.attributes.get(`inputs:${name}`));
      return a !== undefined && numbers(`${normal.shader.path}.${name}`, a).slice(0, 3).every((v) => v === expected);
    };
    // glTF reads a normal map as 2v - 1 with +Y up the image.
    if (!has('scale', 2) || !has('bias', -1)) out.losses.add(`${normal.shader.path}.scale`, 'a normal map scale or bias other than 2 and -1 is not applied');
  }

  const threshold = scalar('opacityThreshold', 0).factor;
  if (opacity.map && !(opacity.map.channel === 'a' && opacity.map.file === diffuse.raw?.file)) {
    out.losses.add(path, 'an opacity texture other than the alpha of the diffuse texture is not converted');
  } else if (opacity.map || opacity.factor < 1) {
    desc.alpha = opacity.factor;
    desc.alphaMode = threshold > 0 ? 'mask' : 'blend';
    if (threshold > 0) desc.alphaCutoff = threshold;
  }
  const ior = scalar('ior', 1.5).factor;
  if (ior !== 1.5) desc.ior = ior;
  const coat = scalar('clearcoat', 0).factor;
  if (coat > 0) desc.clearcoat = { strength: coat, roughness: scalar('clearcoatRoughness', 0.01).factor };
  if (scalar('useSpecularWorkflow', 0).factor !== 0) out.losses.add(path, 'the specular workflow is read as metallic');

  const wraps = (diffuse.raw ?? normal ?? orm)?.shader;
  if (wraps) {
    const u = WRAPS[String(valueOf(wraps.attributes.get('inputs:wrapS')))], v = WRAPS[String(valueOf(wraps.attributes.get('inputs:wrapT')))];
    if (u || v) desc.sampler = { addressModeU: u ?? 'repeat', addressModeV: v ?? 'repeat' } satisfies MaterialSampler;
  }
  const index = out.materials.push(desc) - 1;
  stage.materials.set(key, index);
  return index;
}

/** A primvar or the normals of a mesh, looked up for every corner; null where absent. */
function perCorner(
  stage: Stage, prim: UsdPrim, name: string, size: number, fallbackInterpolation: string,
  corners: readonly number[], faceOfCorner: readonly number[],
): number[] | null {
  const a = prim.attributes.get(name);
  const value = read(stage, prim, name);
  if (value === undefined || value === null) return null;
  const data = numbers(`${prim.path}.${name}`, value, size);
  if (data.length === 0) return null;
  // `None` blocks the indices.
  const listed = read(stage, prim, `${name}:indices`);
  const indices = listed === undefined || listed === null ? null : numbers(`${prim.path}.${name}:indices`, listed);
  const interpolation = String(a!.meta.get('interpolation') ?? fallbackInterpolation);
  const out: number[] = [];
  for (let c = 0; c < corners.length; c++) {
    let at = interpolation === 'faceVarying' ? c : interpolation === 'uniform' ? faceOfCorner[c]
      : interpolation === 'constant' ? 0 : corners[c];
    if (indices) at = indices[at];
    if (!(at >= 0 && (at + 1) * size <= data.length)) fail(`${FN}: ${prim.path}.${name} has no element ${at}`);
    for (let k = 0; k < size; k++) out.push(data[at * size + k]);
  }
  return out;
}

/** Lists the authored properties of a prim that the converter does not read. */
function unread(stage: Stage, prim: UsdPrim, known: RegExp): void {
  for (const [name, a] of prim.attributes) {
    if ((a.value !== undefined || a.sample !== undefined || a.connect !== undefined) && !known.test(name)) {
      stage.out.losses.add(`${prim.path}.${name}`, 'not converted');
    }
  }
}

const TRANSFORM = 'xformOp:.*|xformOpOrder|visibility|purpose|subsetFamily:.*';
const NODE_PROPERTIES = new RegExp(`^(${TRANSFORM})$`);
const SURFACE_INPUTS = /^(info:id|outputs:.*|inputs:(diffuseColor|emissiveColor|metallic|roughness|opacity|opacityThreshold|ior|clearcoat|clearcoatRoughness|normal|occlusion|useSpecularWorkflow))$/;
const TEXTURE_INPUTS = /^(info:id|outputs:.*|inputs:(file|st|scale|bias|wrapS|wrapT|sourceColorSpace|fallback))$/;

const binding = (prim: UsdPrim): string | undefined => prim.attributes.get('material:binding')?.connect;

async function mesh(stage: Stage, prim: UsdPrim, inherited: string | undefined): Promise<number | null> {
  const { out } = stage;
  const points = numbers(`${prim.path}.points`, read(stage, prim, 'points') ?? [], 3);
  const faceSizes = numbers(`${prim.path}.faceVertexCounts`, read(stage, prim, 'faceVertexCounts') ?? []);
  const corners = numbers(`${prim.path}.faceVertexIndices`, read(stage, prim, 'faceVertexIndices') ?? []);
  const faceOfCorner: number[] = [];
  faceSizes.forEach((n, f) => {
    if (!(Number.isInteger(n) && n >= 0 && faceOfCorner.length + n <= corners.length)) fail(`${FN}: ${prim.path}: face ${f} runs past the corners`);
    for (let k = 0; k < n; k++) faceOfCorner.push(f);
  });
  if (faceOfCorner.length !== corners.length) fail(`${FN}: ${prim.path}: the face counts do not add up to the indices`);
  for (const p of corners) if (!(Number.isInteger(p) && p >= 0 && p < points.length / 3)) fail(`${FN}: ${prim.path}: point ${p} of ${points.length / 3}`);

  let normals = perCorner(stage, prim, 'primvars:normals', 3, 'constant', corners, faceOfCorner)
    ?? perCorner(stage, prim, 'normals', 3, 'vertex', corners, faceOfCorner);
  const smooth = String(valueOf(prim.attributes.get('subdivisionScheme')) ?? 'catmullClark') !== 'none';
  if (smooth) out.losses.add(prim.path, 'a subdivision surface is converted as its control cage');
  // A polygon mesh without normals is flat shaded.
  if (!normals && !smooth) {
    normals = [];
    let at = 0;
    for (const n of faceSizes) {
      const face = [0, 0, 0];
      for (let k = 0; k < n; k++) {
        const a = corners[at + k] * 3, b = corners[at + ((k + 1) % n)] * 3;
        face[0] += (points[a + 1] - points[b + 1]) * (points[a + 2] + points[b + 2]);
        face[1] += (points[a + 2] - points[b + 2]) * (points[a] + points[b]);
        face[2] += (points[a] - points[b]) * (points[a + 1] + points[b + 1]);
      }
      const length = (Math.hypot(...face) || 1) * (valueOf(prim.attributes.get('orientation')) === 'leftHanded' ? -1 : 1);
      for (let k = 0; k < n; k++) normals.push(face[0] / length, face[1] / length, face[2] / length);
      at += n;
    }
  }

  let uvName = 'primvars:st';
  if (!prim.attributes.has(uvName)) {
    uvName = [...prim.attributes].find(([n, a]) => n.startsWith('primvars:') && /^(texCoord2|float2)/.test(a.type))?.[0] ?? uvName;
  }
  const uvs = perCorner(stage, prim, uvName, 2, 'constant', corners, faceOfCorner);
  // USD puts the UV origin at the bottom left.
  if (uvs) for (let i = 1; i < uvs.length; i += 2) uvs[i] = 1 - uvs[i];

  const bound = binding(prim) ?? inherited;
  const subsets = prim.children.filter((c) => c.type === 'GeomSubset' && binding(c) !== undefined);
  let colors: number[] | undefined;
  const display = perCorner(stage, prim, 'primvars:displayColor', 3, 'constant', corners, faceOfCorner);
  if (display) {
    if (bound === undefined && subsets.length === 0) {
      colors = [];
      for (let i = 0; i < display.length; i += 3) colors.push(display[i], display[i + 1], display[i + 2], 1);
    } else out.losses.add(`${prim.path}.displayColor`, 'the bound material is used instead');
  }
  if (prim.attributes.has('primvars:displayOpacity')) out.losses.add(`${prim.path}.displayOpacity`, 'not converted');

  const doubleSided = valueOf(prim.attributes.get('doubleSided')) === 1 || valueOf(prim.attributes.get('doubleSided')) === 'true';
  const materialOf = async (path: string | undefined): Promise<number> => {
    const index = path === undefined ? null : await material(stage, path, doubleSided);
    if (index !== null) return index;
    if (!doubleSided) return out.defaultMaterial();
    return out.materials.push({ name: 'default', color: [0.8, 0.8, 0.8], doubleSided }) - 1;
  };
  const faceMaterials = new Array<number>(faceSizes.length).fill(await materialOf(bound));
  for (const subset of subsets) {
    const index = await materialOf(binding(subset));
    for (const f of numbers(`${subset.path}.indices`, read(stage, subset, 'indices') ?? [])) {
      if (!(f >= 0 && f < faceSizes.length)) fail(`${FN}: ${subset.path}: face ${f} of ${faceSizes.length}`);
      faceMaterials[f] = index;
    }
  }
  unread(stage, prim, new RegExp(`^(${TRANSFORM}|points|faceVertexCounts|faceVertexIndices|normals|primvars:normals(:indices)?|`
    + `${uvName}(:indices)?|primvars:displayColor(:indices)?|primvars:displayOpacity|subdivisionScheme|orientation|doubleSided|material:binding|extent)$`));
  const built = buildPolygons(FN, {
    name: prim.name, points, faceSizes, corners, faceMaterials,
    normals: normals ?? undefined, uvs: uvs ?? undefined, colors,
    flip: valueOf(prim.attributes.get('orientation')) === 'leftHanded',
  }, stage.limits, out.losses, out.ears);
  if (!built) return null;
  out.count(FN, built, stage.limits);
  return out.meshes.push(built) - 1;
}

const ROTATIONS = /^rotate([XYZ]{1,3})$/;

/** One transform op as a matrix for column vectors. */
function opMatrix(stage: Stage, prim: UsdPrim, name: string): number[] {
  const value = read(stage, prim, name);
  if (value === undefined || value === null) return identity();
  const kind = name.split(':')[1];
  const what = `${prim.path}.${name}`;
  const data = numbers(what, value);
  const need = (n: number): number[] => (data.length === n ? data : fail(`${FN}: ${what} needs ${n} numbers`));
  if (kind === 'transform') return [...need(16)];
  if (kind === 'translate') return compose(need(3) as Vec3, [0, 0, 0, 1], [1, 1, 1]);
  if (kind === 'scale') return compose([0, 0, 0], [0, 0, 0, 1], need(3) as Vec3);
  // A quat is written (real, i, j, k).
  if (kind === 'orient') {
    const [w, x, y, z] = need(4);
    const l = Math.hypot(w, x, y, z) || fail(`${FN}: ${what} is a zero quaternion`);
    return compose([0, 0, 0], [x / l, y / l, z / l, w / l] as Quat, [1, 1, 1]);
  }
  const axes = ROTATIONS.exec(kind)?.[1];
  if (axes === undefined) return fail(`${FN}: ${what}: unknown transform op`);
  const degrees = [0, 0, 0];
  if (axes.length === 1) degrees['XYZ'.indexOf(axes)] = need(1)[0];
  else need(3).forEach((v, i) => { degrees[i] = v; });
  return compose([0, 0, 0], eulerQuat(degrees, axes), [1, 1, 1]);
}

/** The nodes of one prim's transform; returns the innermost, which carries its mesh and children. */
function transformNodes(stage: Stage, prim: UsdPrim, parent: number | null, extra: { mesh?: number; visible?: boolean }): number {
  const order = valueOf(prim.attributes.get('xformOpOrder'));
  const ops: number[][] = [];
  for (const entry of Array.isArray(order) ? order : []) {
    const name = String(entry);
    if (name === '!resetXformStack!') { parent = stage.root; ops.length = 0; continue; }
    const inverted = name.startsWith('!invert!');
    const m = opMatrix(stage, prim, inverted ? name.slice(8) : name);
    ops.push(inverted ? invert(m) ?? fail(`${FN}: ${prim.path}.${name} has no inverse`) : m);
  }
  const whole = decompose(ops.reduce(mul, identity()));
  // Shear: one node per op holds what one node cannot.
  const parts = whole.exact ? [whole] : ops.map(decompose);
  if (parts.some((p) => !p.exact)) stage.out.losses.add(`${prim.path}.xformOp:transform`, 'shear or a zero scale is not converted');
  let at = parent;
  parts.forEach(({ position, rotation, scale }, i) => {
    const last = i === parts.length - 1;
    at = stage.out.node({
      name: last ? prim.name : `${prim.name}:${i}`, parent: at, position, rotation, scale,
      ...(i === 0 && extra.visible === false ? { visible: false } : {}), ...(last && extra.mesh !== undefined ? { mesh: extra.mesh } : {}),
    });
  });
  return at!;
}

const COMPOSITION = /(references|payload|inherits|specializes|variantSets|variants|variantSet|subLayers)$/;
const SILENT = new Set(['Material', 'Shader', 'NodeGraph', 'GeomSubset']);

async function visit(stage: Stage, prim: UsdPrim, parent: number | null, inherited: string | undefined): Promise<void> {
  const { out } = stage;
  for (const key of prim.meta.keys()) {
    if (COMPOSITION.test(key)) out.losses.add(`${prim.path}.${key.split(' ').pop()}`, 'composition is not resolved');
  }
  if (prim.specifier !== 'def') { out.losses.add(prim.path, `a '${prim.specifier}' prim is not converted`); return; }
  if (prim.meta.get('active') === 'false') return;
  if (SILENT.has(prim.type)) return;
  if (!['', 'Xform', 'Scope', 'Mesh', 'SkelRoot'].includes(prim.type)) {
    out.losses.add(prim.type, `${prim.type} prims are not converted`);
  }
  if (prim.type === 'SkelRoot') out.losses.add(prim.path, 'skinning and skeletal animation are not converted');
  const purpose = valueOf(prim.attributes.get('purpose'));
  if (purpose === 'proxy' || purpose === 'guide') { out.losses.add(prim.path, `geometry of purpose '${purpose}' is skipped`); return; }
  const bound = binding(prim) ?? inherited;
  const built = prim.type === 'Mesh' ? await mesh(stage, prim, inherited) : null;
  // A prim of an unsupported type is already named as a whole.
  if (['', 'Xform', 'Scope', 'SkelRoot'].includes(prim.type)) unread(stage, prim, NODE_PROPERTIES);
  const id = transformNodes(stage, prim, parent, {
    mesh: built ?? undefined, visible: read(stage, prim, 'visibility') === 'invisible' ? false : undefined,
  });
  for (const child of prim.children) await visit(stage, child, id, bound);
}

/** Converts one usda layer, or a usdz whose default layer is usda. Throws EngineError on malformed input. */
export async function importUsd(bytes: Uint8Array, options: UsdOptions = {}): Promise<Converted> {
  const limits = limitsOf(FN, options.limits);
  checkInput(FN, bytes, limits);
  const out = new SceneOut();
  let layerBytes = bytes, resolve = options.resolve;
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) {
    const entries = readZip(bytes);
    if (entries.length === 0) fail(`${FN}: the archive is empty`);
    layerBytes = entries[0].bytes;
    const files = new Map(entries.map((e) => [e.name, e.bytes]));
    resolve = (path) => files.get(path) ?? null;
  }
  if (String.fromCharCode(...layerBytes.subarray(0, 8)) === 'PXR-USDC') {
    fail(`${FN}: this layer is a usdc crate, the binary USD format, which is not read; export it as usda`);
  }
  const layer = parseUsda(new TextDecoder().decode(layerBytes), Math.floor(limits.bytes / 8));

  const prims = new Map<string, UsdPrim>();
  const index = (prim: UsdPrim): void => { prims.set(prim.path, prim); prim.children.forEach(index); };
  layer.prims.forEach(index);
  const stage: Stage = { out, limits, prims, resolve, materials: new Map(), textures: new Map(), root: null };

  for (const key of layer.meta.keys()) if (COMPOSITION.test(key)) out.losses.add(key, 'composition is not resolved');
  const unit = layer.meta.get('metersPerUnit') ?? 0.01;
  if (!(typeof unit === 'number' && unit > 0 && unit < Infinity)) fail(`${FN}: metersPerUnit must be a positive number`);
  const up = layer.meta.get('upAxis') ?? 'Y';
  if (up !== 'Y' && up !== 'Z') fail(`${FN}: upAxis is ${String(up)}, not Y or Z`);
  if (unit !== 1 || up === 'Z') {
    stage.root = out.node({
      name: 'usd-root', scale: unit,
      ...(up === 'Z' ? { rotation: [-Math.SQRT1_2, 0, 0, Math.SQRT1_2] } : {}),
    });
  }
  for (const prim of layer.prims) await visit(stage, prim, stage.root, undefined);
  return out.converted();
}
