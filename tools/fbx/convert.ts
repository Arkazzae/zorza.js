// FBX to scene: connections, the model transform chain, polygon meshes, Lambert and Phong materials and textures.
// The subset is written in docs/development/experiments/fbx-usd.md. The transform chain is the one the FBX SDK
// documentation gives under "Computing transformation matrices":
// T · Roff · Rp · Rpre · R · Rpost⁻¹ · Rp⁻¹ · Soff · Sp · S · Sp⁻¹. It holds one scale, so it is exactly a
// translation, a rotation and a scale.
//
// The file is untrusted: every count it states is bounded before work is done for it, work that models can repeat on
// one geometry is charged against a budget, and names are cut before they reach a message or the loss list. What the
// converter does not read is listed, down to each authored property that differs from its default.

import { fail } from '../../src/core/assert.ts';
import * as quat from '../../src/core/math/quat.ts';
import { checkInput, checkVertices, limitsOf, Losses, type ExchangeLimits, type ExchangeLoss, type Limits } from '../../src/exchange/common.ts';
import type { MaterialDesc } from '../../src/scene-contract/content-types.ts';
import { readFbx, type FbxNode, type FbxValue } from './read.ts';
import {
  buildPolygons, eulerQuat, imageType, quatMul, rotate, SceneOut, type Converted, type Quat, type Vec3,
} from './scene.ts';

/** @experimental */
export interface FbxOptions {
  /** `bytes` bounds the input, the inflated arrays and the textures, each on its own. */
  readonly limits?: ExchangeLimits;
  /** The bytes of a texture the file names but does not embed. The path is as written, with forward slashes. */
  readonly resolve?: (path: string) => Uint8Array | null;
}

/** @experimental What the file holds and the result, a static model, does not: the losses a user misses first. */
export interface FbxMissing {
  readonly skins: number;
  readonly bones: number;
  readonly animations: number;
  readonly blendShapes: number;
  readonly cameras: number;
  readonly lights: number;
}

/** @experimental */
export interface FbxConverted extends Converted {
  readonly version: number;
  readonly ascii: boolean;
  readonly missing: FbxMissing;
}

/** @experimental Vertices and triangles of the whole scene, unless the caller says otherwise. */
export const FBX_DEFAULT_LIMITS = { bytes: 268435456, vertices: 2_000_000, triangles: 2_000_000 };

const FN = 'fbx';
const MAX_NAME = 128;
const MAX_MODEL_DEPTH = 256;
const MAX_LOSSES = 2000;
/** A UV range in one mesh above which the 16-bit layout is coarser than 1/4096 of a tile. */
const WIDE_UV = 16;
/** Object kinds that are converted, or reported by a line of their own. */
const KNOWN_OBJECTS = new Set([
  'Model', 'Geometry', 'Material', 'Texture', 'Video', 'Deformer', 'AnimationStack', 'AnimationLayer', 'AnimationCurveNode',
  'AnimationCurve', 'Constraint', 'NodeAttribute', 'Pose',
]);
/** Geometry records that are read, or that hold nothing a picture needs: edges, binormals and the layer index. */
const KNOWN_RECORDS = /^(Vertices|PolygonVertexIndex|Edges|GeometryVersion|Layer|Properties70|LayerElement(Normal|UV|Color|Material|Tangent|Binormal|Smoothing))$/;
const ORDERS = ['XYZ', 'XZY', 'YZX', 'YXZ', 'ZXY', 'ZYX'];

/**
 * The properties of each object kind that are read, or reported by a line of their own. `Diffuse`, `Emissive`,
 * `Ambient`, `Specular` and `Reflectivity` are copies the FBX SDK derives from the colours and factors beside them.
 */
const READ_PROPERTIES: Readonly<Record<string, ReadonlySet<string>>> = {
  Model: new Set([
    'RotationOrder', 'PreRotation', 'PostRotation', 'Lcl Translation', 'Lcl Rotation', 'Lcl Scaling', 'RotationOffset',
    'RotationPivot', 'ScalingOffset', 'ScalingPivot', 'InheritType', 'Visibility', 'Show', 'RotationActive', 'GeometricTranslation',
    'GeometricRotation', 'GeometricScaling',
  ]),
  Material: new Set([
    'DiffuseColor', 'DiffuseFactor', 'EmissiveColor', 'EmissiveFactor', 'Shininess', 'ShininessExponent', 'SpecularColor',
    'AmbientColor', 'AmbientFactor', 'ReflectionFactor', 'Opacity', 'TransparencyFactor', 'TransparentColor',
    'Diffuse', 'Emissive', 'Ambient', 'Specular', 'Reflectivity',
  ]),
  Texture: new Set(['Scaling', 'Translation', 'WrapModeU', 'WrapModeV']),
  Video: new Set(['Path', 'RelPath']),
  Geometry: new Set(),
};
/** The records of each object kind that are read, or hold names and versions. Geometry has its own list. */
const READ_RECORDS: Readonly<Record<string, ReadonlySet<string>>> = {
  Model: new Set(['Version', 'Properties70', 'Shading', 'Culling', 'MultiLayer', 'MultiTake', 'NodeAttributeName', 'TypeFlags']),
  Material: new Set(['Version', 'ShadingModel', 'MultiLayer', 'Properties70']),
  Texture: new Set([
    'Type', 'Version', 'TextureName', 'Properties70', 'Media', 'FileName', 'RelativeFilename', 'ModelUVTranslation',
    'ModelUVScaling', 'Texture_Alpha_Source', 'Cropping',
  ]),
  Video: new Set(['Type', 'Version', 'Properties70', 'UseMipMap', 'Filename', 'FileName', 'RelativeFilename', 'Content']),
};

/** A loss list that stops growing: a file can name any number of different things. */
class BoundedLosses extends Losses {
  private readonly keys = new Set<string>();
  private more = 0;

  private room(element: string, detail: string): boolean {
    const key = `${element}\n${detail}`;
    if (this.keys.has(key)) return true;
    if (this.keys.size >= MAX_LOSSES) { this.more++; return false; }
    this.keys.add(key);
    return true;
  }

  override add(element: string, detail: string, count = 1): void {
    if (this.room(element, detail)) super.add(element, detail, count);
  }

  override once(element: string, detail: string): void {
    if (this.room(element, detail)) super.once(element, detail);
  }

  override list(): ExchangeLoss[] {
    const out = super.list();
    if (this.more > 0) out.push({ element: 'more', detail: `${this.more} further entries are not listed` });
    return out;
  }
}

/** A value that should be a name or a path. Arrays give '': turning one into text could take all memory. */
const text = (value: FbxValue | undefined, most = MAX_NAME): string =>
  typeof value === 'string' ? value.slice(0, most) : typeof value === 'number' || typeof value === 'boolean' ? String(value) : '';

const child = (node: FbxNode | undefined, name: string): FbxNode | undefined => node?.children.find((c) => c.name === name);
const numbersOf = (value: FbxValue | undefined): ArrayLike<number> =>
  typeof value === 'object' ? value : typeof value === 'number' ? [value] : [];
const array = (node: FbxNode | undefined, name: string): ArrayLike<number> => {
  const c = child(node, name);
  // ASCII of some writers lists values without the `*n` form.
  return c ? (c.props.length === 1 ? numbersOf(c.props[0]) : c.props as number[]) : [];
};
/** 'name\0\1Class' in binary files, 'Class::name' in ASCII ones. */
const objectName = (value: FbxValue | undefined): string => {
  const s = text(value, MAX_NAME + 64);
  const zero = s.indexOf('\0');
  if (zero >= 0) return s.slice(0, Math.min(zero, MAX_NAME));
  const colons = s.indexOf('::');
  return (colons >= 0 ? s.slice(colons + 2) : s).slice(0, MAX_NAME);
};

type Values = Map<string, FbxValue[]>;

function ownProperties(node: FbxNode | undefined): Values {
  const out: Values = new Map();
  for (const p of child(node, 'Properties70')?.children ?? []) if (p.name === 'P') out.set(text(p.props[0]), p.props.slice(4));
  return out;
}

/** An object's authored properties over its template's. The template is shared, never copied. */
class Props {
  readonly own: Values;
  readonly template: Values | undefined;

  constructor(node: FbxNode | undefined, template: Values | undefined) {
    this.own = ownProperties(node);
    this.template = template;
  }

  get(name: string): FbxValue[] | undefined {
    return this.own.get(name) ?? this.template?.get(name);
  }

  has(name: string): boolean {
    return this.get(name) !== undefined;
  }
}

interface Obj {
  readonly id: string;
  readonly name: string;
  readonly node: FbxNode;
  readonly props: Props;
  /** Objects connected to this one, with the property they are connected to ('' for an object connection). */
  readonly inputs: { from: Obj; property: string }[];
}

function number(p: Props, name: string, fallback: number): number {
  const v = p.get(name)?.[0];
  if (v === undefined) return fallback;
  if (typeof v !== 'number' || !Number.isFinite(v)) fail(`${FN}: property ${name} is not a finite number`);
  return v;
}

function vector(p: Props, name: string, x: number, y = x, z = x): Vec3 {
  const v = p.get(name);
  if (v === undefined) return [x, y, z];
  const out = [v[0], v[1], v[2]] as Vec3;
  if (!out.every((n) => typeof n === 'number' && Number.isFinite(n))) fail(`${FN}: property ${name} is not three finite numbers`);
  return out;
}

/**
 * Lists what each object holds and the converter does not read: records, and authored properties that differ from the
 * template's value. Without a template, 0 and the empty string count as the default.
 */
function listUnread(objects: Iterable<Obj>, losses: Losses): void {
  const found = new Map<string, { detail: string; example: string; count: number }>();
  const add = (element: string, detail: string, example: string): void => {
    const e = found.get(element);
    if (e) e.count++;
    else if (found.size < MAX_LOSSES) found.set(element, { detail, example, count: 1 });
    else losses.add('more', 'further unread properties are not listed');
  };
  for (const o of objects) {
    // The name is the file's: an inherited property of the tables is not a kind.
    const kind = o.node.name;
    if (!Object.hasOwn(READ_PROPERTIES, kind)) continue;
    const read = READ_PROPERTIES[kind];
    for (const [name, values] of o.props.own) {
      if (read.has(name) || values.length === 0) continue;
      const usual = o.props.template?.get(name);
      if (usual !== undefined && usual.length === values.length && values.every((v, i) => v === usual[i])) continue;
      if (values.every((v) => v === 0 || v === '')) continue;
      add(`${kind} property ${name.slice(0, 64)}`, 'not read', o.name);
    }
    for (const c of o.node.children) {
      const record = c.name.slice(0, 64), values = c.props;
      if (kind !== 'Geometry' && !READ_RECORDS[kind].has(c.name)) add(`${kind} record ${record}`, 'not read', o.name);
      else if (c.name === 'Culling' && text(values[0]) !== 'CullingOff') add(`${kind} record ${record}`, 'the culling setting is not read', o.name);
      else if ((c.name === 'MultiLayer' || c.name === 'ModelUVTranslation' || c.name === 'Cropping') && values.some((v) => v !== 0)) {
        add(`${kind} record ${record}`, c.name === 'Cropping' ? 'cropping is not converted' : 'not converted', o.name);
      } else if (c.name === 'ModelUVScaling' && values.some((v) => v !== 1)) add(`${kind} record ${record}`, 'not converted', o.name);
      else if (c.name === 'Texture_Alpha_Source' && text(values[0]) !== 'None') add(`${kind} record ${record}`, 'not read', o.name);
    }
  }
  for (const [element, e] of found) {
    losses.add(element, `${e.detail} (on '${e.example}'${e.count > 1 ? ` and ${e.count - 1} more` : ''})`);
  }
}

/** Looks a layer element up for every corner: `size` numbers each. */
function layer(
  element: FbxNode, values: string, index: string, size: number,
  corners: ArrayLike<number>, faceOfCorner: Int32Array, where: string,
): Float64Array {
  const data = array(element, values), list = array(element, index);
  const mapping = text(child(element, 'MappingInformationType')?.props[0]);
  const indirect = text(child(element, 'ReferenceInformationType')?.props[0]) !== 'Direct';
  const out = new Float64Array(corners.length * size);
  for (let c = 0; c < corners.length; c++) {
    let at: number;
    if (mapping === 'ByPolygonVertex') at = c;
    else if (mapping === 'ByVertice' || mapping === 'ByVertex' || mapping === 'ByControlPoint') at = corners[c];
    else if (mapping === 'ByPolygon') at = faceOfCorner[c];
    else if (mapping === 'AllSame') at = 0;
    else return fail(`${FN}: ${where}: mapping '${mapping}' of ${values} is not supported`);
    if (indirect && list.length > 0) at = list[at];
    if (!(Number.isInteger(at) && at >= 0 && (at + 1) * size <= data.length)) fail(`${FN}: ${where}: ${values} has no element ${at}`);
    for (let k = 0; k < size; k++) out[c * size + k] = data[at * size + k];
  }
  return out;
}

interface Geometric { readonly t: Vec3; readonly q: Quat; readonly s: Vec3 }

/** Work that many models can ask of one geometry, bounded over the whole file. */
interface Budget { work: number }

function addMesh(out: SceneOut, geometry: Obj, materials: number[], g: Geometric | null, limits: Limits, budget: Budget): number | null {
  const node = geometry.node, where = `geometry '${geometry.name}'`;
  const vertices = array(node, 'Vertices');
  const packed = array(node, 'PolygonVertexIndex');
  checkVertices(FN, Math.floor(vertices.length / 3), limits, where);
  if (packed.length > 3 * limits.triangles) fail(`${FN}: ${where}: ${packed.length} polygon corners, more than three per triangle of limits.triangles (${limits.triangles})`);
  let records = node.children.length;
  for (const c of node.children) records += c.children.length;
  // Charged before the work: a mesh whose faces all drop out adds nothing that the vertex and triangle limits count.
  if ((budget.work -= packed.length + vertices.length / 3 + records + 64) < 0) {
    fail(`${FN}: ${where}: the models repeat too much geometry (limits.vertices and limits.triangles bound the whole scene)`);
  }
  const points = Float64Array.from(vertices);
  // The last corner of each polygon is stored as its bitwise complement.
  const corners = new Int32Array(packed.length);
  const faceOfCorner = new Int32Array(packed.length);
  const faceSizes: number[] = [];
  let size = 0;
  for (let c = 0; c < packed.length; c++) {
    corners[c] = packed[c] < 0 ? ~packed[c] : packed[c];
    faceOfCorner[c] = faceSizes.length;
    size++;
    if (packed[c] < 0) { faceSizes.push(size); size = 0; }
  }
  if (size > 0) fail(`${FN}: ${where}: the last polygon is not closed`);

  const elements = (name: string): FbxNode | undefined => {
    const all = node.children.filter((c) => c.name === name);
    if (all.length > 1) out.losses.add(`${where}.${name}`, 'only the first layer is converted', all.length - 1);
    return all[0];
  };
  for (const c of node.children) {
    if (!KNOWN_RECORDS.test(c.name)) out.losses.add(`${where}.${c.name.slice(0, 64)}`, 'not converted');
  }
  const normalLayer = elements('LayerElementNormal');
  const uvLayer = elements('LayerElementUV');
  const colorLayer = elements('LayerElementColor');
  const materialLayer = elements('LayerElementMaterial');
  if (child(node, 'LayerElementTangent')) out.losses.add(`${where}.tangents`, 'tangents are generated again from the UVs');
  if (child(node, 'LayerElementSmoothing') && !normalLayer) out.losses.add(`${where}.smoothing`, 'smoothing groups are not read');

  const normals = normalLayer ? layer(normalLayer, 'Normals', 'NormalsIndex', 3, corners, faceOfCorner, where) : undefined;
  const uvs = uvLayer ? layer(uvLayer, 'UV', 'UVIndex', 2, corners, faceOfCorner, where) : undefined;
  // FBX puts the UV origin at the bottom left.
  if (uvs) for (let i = 1; i < uvs.length; i += 2) uvs[i] = 1 - uvs[i];
  const colors = colorLayer ? layer(colorLayer, 'Colors', 'ColorIndex', 4, corners, faceOfCorner, where) : undefined;

  const faceMaterials = new Int32Array(faceSizes.length);
  const slots = materialLayer ? array(materialLayer, 'Materials') : [];
  const byPolygon = text(child(materialLayer, 'MappingInformationType')?.props[0]) === 'ByPolygon';
  for (let f = 0; f < faceSizes.length; f++) {
    const slot = Number((byPolygon ? slots[f] : slots[0]) ?? 0);
    faceMaterials[f] = materials[slot] ?? materials[0] ?? out.defaultMaterial();
  }

  let flip = false;
  if (g) {
    // The geometric transform moves this model's mesh only, so it is applied to the vertices.
    for (let i = 0; i + 2 < points.length; i += 3) {
      const p = rotate(g.q, [points[i] * g.s[0], points[i + 1] * g.s[1], points[i + 2] * g.s[2]]);
      for (let k = 0; k < 3; k++) points[i + k] = p[k] + g.t[k];
    }
    if (g.s.includes(0)) fail(`${FN}: ${where}: a geometric scale of zero`);
    for (let i = 0; normals && i < normals.length; i += 3) {
      const n = rotate(g.q, [normals[i] / g.s[0], normals[i + 1] / g.s[1], normals[i + 2] / g.s[2]]);
      const length = Math.hypot(...n) || 1;
      for (let k = 0; k < 3; k++) normals[i + k] = n[k] / length;
    }
    flip = g.s[0] * g.s[1] * g.s[2] < 0;
  }
  const mesh = buildPolygons(FN, {
    name: geometry.name || 'mesh', points, faceSizes, corners, normals, uvs, colors, faceMaterials, flip,
  }, limits, out.losses, out.ears);
  if (!mesh) return null;
  // The engine holds UVs as 16-bit fractions of their range in the mesh, so a far-tiled mesh loses precision.
  const tiles = Math.max(mesh.uvMax[0] - mesh.uvMin[0], mesh.uvMax[1] - mesh.uvMin[1]);
  if (tiles > WIDE_UV) out.losses.add(`${where}.uvs`, `the UVs span ${Math.round(tiles)} tiles and are held in 16 bits, exact to 1/${Math.floor(65535 / tiles)} of a tile`);
  out.count(FN, mesh, limits);
  return out.meshes.push(mesh) - 1;
}

type Usage = 'color' | 'emissive' | 'normal';

/**
 * The textures of the result. An image is held once per use, however many texture objects name it, so the file written
 * cannot grow with the number of objects.
 */
class Textures {
  private readonly out: SceneOut;
  private readonly options: FbxOptions;
  private readonly limits: Limits;
  private readonly known = new Map<string, number | null>();
  private readonly embedded = new Map<FbxNode, Uint8Array | null>();
  private readonly files = new Map<string, Uint8Array | null>();
  private readonly held = new Map<Uint8Array, Map<Usage, number>>();
  private bytes = 0;

  constructor(out: SceneOut, options: FbxOptions, limits: Limits) {
    this.out = out;
    this.options = options;
    this.limits = limits;
  }

  private content(video: Obj, where: string): Uint8Array | null {
    let bytes = this.embedded.get(video.node);
    if (bytes !== undefined) return bytes;
    const content = child(video.node, 'Content')?.props;
    bytes = content?.[0] instanceof Uint8Array ? content[0] : null;
    // ASCII files hold embedded media as base64 text.
    if (!bytes && typeof content?.[0] === 'string') {
      try {
        bytes = Uint8Array.from(atob(content.join('')), (c) => c.charCodeAt(0));
      } catch {
        this.out.losses.add(where, 'embedded content is not base64');
      }
    }
    this.embedded.set(video.node, bytes);
    return bytes;
  }

  private file(path: string): Uint8Array | null {
    let bytes = this.files.get(path);
    if (bytes === undefined) this.files.set(path, bytes = this.options.resolve?.(path) ?? null);
    return bytes;
  }

  add(object: Obj, usage: Usage): number | undefined {
    const key = `${object.id}/${usage}`;
    const known = this.known.get(key);
    if (known !== undefined) return known ?? undefined;
    const where = `texture '${object.name}'`;
    const video = object.inputs.find((i) => i.from.node.name === 'Video')?.from;
    let bytes = video ? this.content(video, where) : null;
    const path = text(child(object.node, 'RelativeFilename')?.props[0] ?? child(object.node, 'FileName')?.props[0], 4096).replaceAll('\\', '/');
    if (!bytes?.length) bytes = path ? this.file(path) : null;
    const mime = bytes ? imageType(bytes) : null;
    let index: number | null = null;
    if (!bytes || !mime) {
      this.out.losses.add(where, bytes ? 'the image is neither PNG nor JPEG' : 'the image file is not available');
    } else {
      let uses = this.held.get(bytes);
      if (!uses) this.held.set(bytes, uses = new Map());
      index = uses.get(usage) ?? null;
      if (index === null) {
        if (this.bytes + bytes.length > this.limits.bytes) {
          this.out.losses.add(where, `left out: the textures are more than limits.bytes (${this.limits.bytes}) in all`);
        } else {
          this.bytes += bytes.length;
          uses.set(usage, index = this.out.textures.push({ name: object.name || path.slice(-MAX_NAME), bytes, mime, usage }) - 1);
        }
      }
    }
    this.known.set(key, index);
    return index ?? undefined;
  }
}

function material(out: SceneOut, object: Obj, textures: Textures): MaterialDesc {
  const p = object.props, where = `material '${object.name}'`;
  const shading = text(child(object.node, 'ShadingModel')?.props[0]).toLowerCase();
  if (shading !== 'lambert' && shading !== 'phong') out.losses.add(`${where}.ShadingModel`, `'${shading}' is read as Phong`);
  const color = (name: string, factor: string, fallback: number): Vec3 => {
    const k = number(p, factor, 1);
    return vector(p, name, fallback).map((v) => v * k) as Vec3;
  };
  const shininess = p.has('Shininess') ? number(p, 'Shininess', 0) : p.has('ShininessExponent') ? number(p, 'ShininessExponent', 0) : null;
  const roughness = shading === 'lambert' || shininess === null ? 1 : Math.sqrt(2 / (Math.max(0, shininess) + 2));
  if (shading !== 'lambert' && vector(p, 'SpecularColor', 0).some((v) => v > 0)) {
    out.losses.add(`${where}.SpecularColor`, 'not converted; shininess becomes roughness');
  }
  if (vector(p, 'AmbientColor', 0).some((v) => v * number(p, 'AmbientFactor', 1) > 0)) {
    out.losses.add(`${where}.AmbientColor`, 'ambient colour is not converted');
  }
  if (number(p, 'ReflectionFactor', 0) > 0) out.losses.add(`${where}.ReflectionFactor`, 'reflection is not converted');
  const alpha = Math.min(1, Math.max(0, number(p, 'Opacity', 1)));
  if (alpha === 1 && number(p, 'TransparencyFactor', 0) > 0 && vector(p, 'TransparentColor', 0).some((v) => v > 0)) {
    out.losses.add(`${where}.TransparencyFactor`, 'transparency without Opacity is not converted');
  }
  const desc: { -readonly [K in keyof MaterialDesc]: MaterialDesc[K] } = {
    name: object.name || 'material', color: color('DiffuseColor', 'DiffuseFactor', 0.8),
    emissive: color('EmissiveColor', 'EmissiveFactor', 0), roughness, metallic: 0,
    ...(alpha < 1 ? { alpha, alphaMode: 'blend' as const } : {}),
  };
  for (const { from, property } of object.inputs) {
    if (from.node.name === 'LayeredTexture') out.losses.add(`${where}.${property}`, 'layered textures are not converted');
    if (from.node.name !== 'Texture') continue;
    const settings = from.props;
    const uv = vector(settings, 'Scaling', 1);
    if (uv[0] !== 1 || uv[1] !== 1 || vector(settings, 'Translation', 0).some((v) => v !== 0)) {
      out.losses.add(`texture '${from.name}'`, 'UV translation and scale are not converted');
    }
    if (number(settings, 'WrapModeU', 0) !== 0 || number(settings, 'WrapModeV', 0) !== 0) {
      out.losses.add(`texture '${from.name}'.WrapMode`, 'clamping is not converted; the texture repeats');
    }
    if (property === 'DiffuseColor') {
      desc.colorTexture = textures.add(from, 'color');
      // A connected texture replaces the colour property; the factor still scales it.
      if (desc.colorTexture !== undefined) desc.color = color('', 'DiffuseFactor', 1);
    } else if (property === 'EmissiveColor') {
      desc.emissiveTexture = textures.add(from, 'emissive');
      if (desc.emissiveTexture !== undefined) desc.emissive = color('', 'EmissiveFactor', 1);
    } else if (property === 'NormalMap') {
      desc.normalTexture = textures.add(from, 'normal');
    } else {
      out.losses.add(`${where}.${property}`, 'this texture slot is not converted');
    }
  }
  return desc;
}

/** The root node's rotation and scale from the unit and axis settings, or null for metres and Y up. */
function rootTransform(settings: Props): { rotation: number[]; scale: number[] } | null {
  const unit = number(settings, 'UnitScaleFactor', 1) / 100;
  if (!(unit > 0)) fail(`${FN}: UnitScaleFactor must be positive`);
  const m = new Float32Array(16);
  m[15] = 1;
  const used = new Set<number>();
  // Engine +X is the file's coordinate axis, +Y its up axis, +Z its front axis.
  [['CoordAxis', 0], ['UpAxis', 1], ['FrontAxis', 2]].forEach(([name, fallback], row) => {
    const axis = number(settings, name as string, fallback as number);
    const sign = number(settings, `${name}Sign`, 1) < 0 ? -1 : 1;
    if (axis !== 0 && axis !== 1 && axis !== 2) fail(`${FN}: ${name} is ${axis}`);
    used.add(axis);
    m[axis * 4 + row] = sign;
  });
  if (used.size !== 3) fail(`${FN}: the axis settings name one axis twice`);
  const det = m[0] * (m[5] * m[10] - m[9] * m[6]) - m[4] * (m[1] * m[10] - m[9] * m[2]) + m[8] * (m[1] * m[6] - m[5] * m[2]);
  // A left-handed system: the mirror goes into the scale, the rest is a rotation.
  if (det < 0) { m[0] = -m[0]; m[1] = -m[1]; m[2] = -m[2]; }
  const rotation = Array.from(quat.fromMat4(quat.create(), m));
  const scale = [det < 0 ? -unit : unit, unit, unit];
  return unit === 1 && det > 0 && Math.abs(rotation[3]) > 0.999999 ? null : { rotation, scale };
}

/** What a static model cannot hold, counted over all objects. */
function missingOf(objects: Iterable<Obj>): FbxMissing {
  const out = { skins: 0, bones: 0, animations: 0, blendShapes: 0, cameras: 0, lights: 0 };
  let stacks = 0, curves = 0, shapes = 0;
  for (const o of objects) {
    const kind = o.node.name, sub = text(o.node.props[2]);
    if (kind === 'Deformer' && sub === 'Skin') out.skins++;
    else if (kind === 'Deformer' && sub === 'BlendShape') out.blendShapes++;
    else if (kind === 'Geometry' && sub === 'Shape') shapes++;
    else if (kind === 'AnimationStack') stacks++;
    else if (kind === 'AnimationCurve') curves++;
    else if (kind === 'Model' && (sub === 'LimbNode' || sub === 'Limb' || sub === 'Root')) out.bones++;
    else if (kind === 'Model' && (sub === 'Camera' || sub === 'CameraStereo')) out.cameras++;
    else if (kind === 'Model' && sub === 'Light') out.lights++;
  }
  // Some exporters write an empty take into a static file: without a curve nothing moves.
  if (curves > 0) out.animations = Math.max(1, stacks);
  out.blendShapes ||= shapes;
  return out;
}

/** @experimental Converts a static FBX scene. Throws EngineError on malformed input; what is not converted is in `losses`. */
export function importFbx(input: Uint8Array, options: FbxOptions = {}): FbxConverted {
  const limits = limitsOf(FN, { ...FBX_DEFAULT_LIMITS, ...options.limits });
  checkInput(FN, input, limits);
  const file = readFbx(input, limits);
  const out = new SceneOut(new BoundedLosses());

  const templates = new Map<string, Values>();
  for (const type of child(file.root, 'Definitions')?.children ?? []) {
    const template = child(type, 'PropertyTemplate');
    if (template) templates.set(text(type.props[0]), ownProperties(template));
  }
  const objects = new Map<string, Obj>();
  for (const node of child(file.root, 'Objects')?.children ?? []) {
    const id = text(node.props[0]);
    objects.set(id, { id, name: objectName(node.props[1]), node, props: new Props(node, templates.get(node.name)), inputs: [] });
  }
  if (objects.size === 0) fail(`${FN}: the file has no objects`);

  const parentOf = new Map<Obj, Obj>();
  const seen = new Set<string>();
  for (const c of child(file.root, 'Connections')?.children ?? []) {
    const from = objects.get(text(c.props[1])), to = objects.get(text(c.props[2]));
    if (!from || !to) continue;
    const property = text(c.props[0]) === 'OP' ? text(c.props[3]) : '';
    const key = `${from.id}\n${to.id}\n${property}`;
    if (seen.has(key)) continue;
    seen.add(key);
    to.inputs.push({ from, property });
    if (from.node.name === 'Model' && to.node.name === 'Model' && text(c.props[0]) === 'OO') {
      if (parentOf.has(from)) out.losses.add(`model '${from.name}'`, 'a second parent connection was ignored');
      else parentOf.set(from, to);
    }
  }

  const missing = missingOf(objects.values());
  for (const o of objects.values()) {
    if (!KNOWN_OBJECTS.has(o.node.name)) out.losses.add(o.node.name.slice(0, 64), 'objects of this kind are not converted');
  }
  const count = (kind: string, element: string, detail: string): void => {
    let n = 0;
    for (const o of objects.values()) if (o.node.name === kind) n++;
    if (n > 0) out.losses.add(element, detail, n);
  };
  count('Deformer', 'deformers', 'skins, clusters and blend shape channels are not converted');
  if (missing.animations > 0) out.losses.add('animation', 'animation takes are not converted', missing.animations);
  count('Constraint', 'constraints', 'constraints are not converted');
  listUnread(objects.values(), out.losses);

  const settings = new Props(child(file.root, 'GlobalSettings'), templates.get('GlobalSettings'));
  if (vector(settings, 'AmbientColor', 0).some((v) => v !== 0)) out.losses.add('GlobalSettings.AmbientColor', 'the scene\'s ambient light is not converted');
  const root = rootTransform(settings);
  const rootId = root ? out.node({ name: 'fbx-root', ...root }) : null;

  const textures = new Textures(out, options, limits);
  const budget: Budget = { work: 8 * (limits.vertices + limits.triangles) };
  const materialOf = new Map<Obj, number>();
  const meshOf = new Map<string, number | null>();
  /** What a geometry is, read once: many models may share one, and its records and inputs may be many. */
  const geometries = new Map<Obj, { mesh: boolean; skin: boolean }>();
  const geometryOf = (o: Obj): { mesh: boolean; skin: boolean } => {
    let g = geometries.get(o);
    if (!g) {
      geometries.set(o, g = {
        mesh: child(o.node, 'Vertices') !== undefined,
        skin: o.inputs.some((i) => i.from.node.name === 'Deformer' && text(i.from.node.props[2]) === 'Skin'),
      });
    }
    return g;
  };
  const nodeOf = new Map<Obj, number>();
  /** The model's own `Lcl Scaling`, whether any scale above or on it is uneven, and how deep it sits. */
  const above = new Map<Obj, { local: Vec3; uneven: boolean; depth: number }>();

  const visit = (model: Obj, open: Set<Obj>): number => {
    let id = nodeOf.get(model);
    if (id !== undefined) return id;
    if (open.has(model)) fail(`${FN}: model '${model.name}' is in a parent cycle`);
    const tooDeep = (): never => fail(`${FN}: models nest deeper than ${MAX_MODEL_DEPTH}`);
    if (open.size >= MAX_MODEL_DEPTH) tooDeep();
    open.add(model);
    const parent = parentOf.get(model);
    const parentId = parent ? visit(parent, open) : rootId;
    open.delete(model);

    const p = model.props, kind = text(model.node.props[2]);
    if (kind === 'Camera' || kind === 'Light') out.losses.add(kind.toLowerCase(), 'not converted; its node stays');
    if (kind === 'NurbsCurve' || kind === 'NurbsSurface' || kind === 'Line') out.losses.add(kind, 'curve and surface geometry is not converted');
    // Without RotationActive the FBX SDK turns by `Lcl Rotation` alone, in XYZ order.
    const active = number(p, 'RotationActive', 0) !== 0;
    const order = active ? number(p, 'RotationOrder', 0) : 0;
    if (order > 5) out.losses.add(`model '${model.name}'.RotationOrder`, 'spheric order is read as XYZ');
    const local = eulerQuat(vector(p, 'Lcl Rotation', 0), ORDERS[order] ?? 'XYZ');
    const q = active
      ? quatMul(quatMul(eulerQuat(vector(p, 'PreRotation', 0), 'XYZ'), local), conjugate(eulerQuat(vector(p, 'PostRotation', 0), 'XYZ')))
      : local;
    const own = vector(p, 'Lcl Scaling', 1);
    let s = own;
    const t = vector(p, 'Lcl Translation', 0), roff = vector(p, 'RotationOffset', 0), rp = vector(p, 'RotationPivot', 0);
    const soff = vector(p, 'ScalingOffset', 0), sp = vector(p, 'ScalingPivot', 0);
    const inner = rotate(q, [0, 1, 2].map((k) => soff[k] + sp[k] - rp[k] - s[k] * sp[k]) as Vec3);
    const position = [0, 1, 2].map((k) => t[k] + roff[k] + rp[k] + inner[k]);

    const up = parent ? above.get(parent)! : { local: [1, 1, 1] as Vec3, uneven: false, depth: 0 };
    if (up.depth >= MAX_MODEL_DEPTH) tooDeep();
    const inherit = number(p, 'InheritType', 1);
    if (inherit !== 1 && up.uneven) {
      out.losses.add(`model '${model.name}'.InheritType`, `type ${inherit} under a non-uniform scale is converted as RSrs`);
    } else if (inherit === 2 && parent) {
      // Rrs: the parent's own `Lcl Scaling` does not reach the child's axes, but still moves it.
      s = s.map((v) => (up.local[0] === 0 ? v : v / up.local[0])) as Vec3;
    }
    const uneven = up.uneven || Math.abs(own[0] - own[1]) > 1e-5 * Math.abs(own[0]) || Math.abs(own[0] - own[2]) > 1e-5 * Math.abs(own[0]);
    above.set(model, { local: own, uneven, depth: up.depth + 1 });

    let mesh: number | null = null;
    const geometry = model.inputs.find((i) => i.from.node.name === 'Geometry' && geometryOf(i.from).mesh)?.from;
    if (geometry) {
      if (geometryOf(geometry).skin) out.losses.add(`model '${model.name}'.skin`, 'placed by its node, not by the bones: it may differ from the posed file');
      const materials: number[] = [];
      for (const { from, property } of model.inputs) {
        if (from.node.name !== 'Material' || property !== '') continue;
        let index = materialOf.get(from);
        if (index === undefined) materialOf.set(from, index = out.materials.push(material(out, from, textures)) - 1);
        materials.push(index);
      }
      const gt = vector(p, 'GeometricTranslation', 0), gr = vector(p, 'GeometricRotation', 0), gs = vector(p, 'GeometricScaling', 1);
      const moved = gt.some((v) => v !== 0) || gr.some((v) => v !== 0) || gs.some((v) => v !== 1);
      // Models that share a geometry, its materials and its geometric transform share the mesh.
      const key = `${geometry.id}/${materials.join()}/${moved ? [gt, gr, gs].join() : ''}`;
      const known = meshOf.get(key);
      mesh = known !== undefined ? known
        : addMesh(out, geometry, materials, moved ? { t: gt, q: eulerQuat(gr, 'XYZ'), s: gs } : null, limits, budget);
      meshOf.set(key, mesh);
    }
    // `Show` hides a node outright; `Visibility` is the animatable value beside it.
    const show = Math.min(number(p, 'Show', 1), number(p, 'Visibility', 1));
    id = out.node({
      name: model.name, parent: parentId, position, rotation: q, scale: s,
      ...(show <= 0 ? { visible: false } : {}), ...(mesh === null ? {} : { mesh }),
    });
    nodeOf.set(model, id);
    return id;
  };
  for (const model of objects.values()) if (model.node.name === 'Model') visit(model, new Set());
  return { ...out.converted(), version: file.version, ascii: file.ascii, missing };
}

const conjugate = (q: Quat): Quat => [-q[0], -q[1], -q[2], q[3]];
