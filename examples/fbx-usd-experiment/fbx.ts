// FBX to scene: connections, the model transform chain, polygon meshes, Lambert and Phong materials and textures.
// The subset is written in docs/development/experiments/fbx-usd.md. The transform chain is the one the FBX SDK
// documentation gives under "Computing transformation matrices":
// T · Roff · Rp · Rpre · R · Rpost⁻¹ · Rp⁻¹ · Soff · Sp · S · Sp⁻¹. It holds one scale, so it is exactly a
// translation, a rotation and a scale.

import { fail } from '../../src/core/assert.ts';
import * as quat from '../../src/core/math/quat.ts';
import { checkInput, limitsOf, type ExchangeLimits, type Limits } from '../../src/exchange/common.ts';
import type { MaterialDesc } from '../../src/scene-contract/content-types.ts';
import { readFbx, type FbxNode, type FbxValue } from './fbx-read.ts';
import {
  buildPolygons, eulerQuat, imageType, quatMul, rotate, SceneOut, type Converted, type Quat, type Vec3,
} from './scene.ts';

export interface FbxOptions {
  readonly limits?: ExchangeLimits;
  /** The bytes of a texture the file names but does not embed. The path is as written, with forward slashes. */
  readonly resolve?: (path: string) => Uint8Array | null | Promise<Uint8Array | null>;
}

const FN = 'importFbx';
/** Object kinds that are converted, or reported by a line of their own. */
const KNOWN_OBJECTS = new Set([
  'Model', 'Geometry', 'Material', 'Texture', 'Video', 'Deformer', 'AnimationStack', 'AnimationLayer', 'AnimationCurveNode',
  'AnimationCurve', 'Constraint', 'NodeAttribute', 'Pose',
]);
/** Geometry records that are read, or that hold nothing a picture needs: edges, binormals and the layer index. */
const KNOWN_RECORDS = /^(Vertices|PolygonVertexIndex|Edges|GeometryVersion|Layer|Properties70|LayerElement(Normal|UV|Color|Material|Tangent|Binormal|Smoothing))$/;
const ORDERS = ['XYZ', 'XZY', 'YZX', 'YXZ', 'ZXY', 'ZYX'];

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
  const s = String(value ?? '');
  const zero = s.indexOf('\0');
  if (zero >= 0) return s.slice(0, zero);
  const colons = s.indexOf('::');
  return colons >= 0 ? s.slice(colons + 2) : s;
};

type Props = Map<string, FbxValue[]>;

function properties(node: FbxNode | undefined, into: Props = new Map()): Props {
  for (const p of child(node, 'Properties70')?.children ?? []) if (p.name === 'P') into.set(String(p.props[0]), p.props.slice(4));
  return into;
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

/** Looks a layer element up for every corner: `size` numbers each. */
function layer(
  element: FbxNode, values: string, index: string, size: number,
  corners: ArrayLike<number>, faceOfCorner: Int32Array, where: string,
): Float64Array {
  const data = array(element, values), list = array(element, index);
  const mapping = String(child(element, 'MappingInformationType')?.props[0]);
  const indirect = String(child(element, 'ReferenceInformationType')?.props[0]) !== 'Direct';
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

function addMesh(out: SceneOut, geometry: Obj, materials: number[], g: Geometric | null, limits: Limits): number | null {
  const node = geometry.node, where = `geometry '${geometry.name}'`;
  const vertices = array(node, 'Vertices');
  const points = Float64Array.from(vertices);
  const packed = array(node, 'PolygonVertexIndex');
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
    if (!KNOWN_RECORDS.test(c.name)) out.losses.add(`${where}.${c.name}`, 'not converted');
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
  const byPolygon = String(child(materialLayer, 'MappingInformationType')?.props[0]) === 'ByPolygon';
  for (let f = 0; f < faceSizes.length; f++) {
    const slot = (byPolygon ? slots[f] : slots[0]) ?? 0;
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
  }, limits, out.losses);
  if (!mesh) return null;
  out.count(FN, mesh, limits);
  return out.meshes.push(mesh) - 1;
}

async function texture(out: SceneOut, object: Obj, usage: 'color' | 'emissive' | 'normal', options: FbxOptions, known: Map<string, number | null>): Promise<number | undefined> {
  const key = `${object.id}/${usage}`;
  let index = known.get(key);
  if (index === undefined) {
    const video = object.inputs.find((i) => i.from.node.name === 'Video')?.from;
    const content = child(video?.node, 'Content')?.props;
    let bytes: Uint8Array | null = content?.[0] instanceof Uint8Array ? content[0] : null;
    // ASCII files hold embedded media as base64 text.
    if (!bytes && typeof content?.[0] === 'string') {
      try {
        bytes = Uint8Array.from(atob(content.join('')), (c) => c.charCodeAt(0));
      } catch {
        out.losses.add(`texture '${object.name}'`, 'embedded content is not base64');
      }
    }
    const path = String(child(object.node, 'RelativeFilename')?.props[0] ?? child(object.node, 'FileName')?.props[0] ?? '').replaceAll('\\', '/');
    if (!bytes?.length) bytes = (await options.resolve?.(path)) ?? null;
    const mime = bytes ? imageType(bytes) : null;
    if (mime) {
      index = out.textures.push({ name: object.name || path, bytes: bytes!, mime, usage }) - 1;
    } else {
      index = null;
      out.losses.add(`texture '${object.name}'`, bytes ? 'the image is neither PNG nor JPEG' : 'the image file is not available');
    }
    known.set(key, index);
  }
  return index ?? undefined;
}

async function material(out: SceneOut, object: Obj, options: FbxOptions, textures: Map<string, number | null>): Promise<MaterialDesc> {
  const p = object.props, where = `material '${object.name}'`;
  const shading = String(child(object.node, 'ShadingModel')?.props[0] ?? '').toLowerCase();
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
    const uv = vector(properties(from.node), 'Scaling', 1);
    if (uv[0] !== 1 || uv[1] !== 1 || vector(properties(from.node), 'Translation', 0).some((v) => v !== 0)) {
      out.losses.add(`texture '${from.name}'`, 'UV translation and scale are not converted');
    }
    const settings = properties(from.node);
    if (number(settings, 'WrapModeU', 0) !== 0 || number(settings, 'WrapModeV', 0) !== 0) {
      out.losses.add(`texture '${from.name}'.WrapMode`, 'clamping is not converted; the texture repeats');
    }
    if (property === 'DiffuseColor') {
      desc.colorTexture = await texture(out, from, 'color', options, textures);
      // A connected texture replaces the colour property; the factor still scales it.
      if (desc.colorTexture !== undefined) desc.color = color('', 'DiffuseFactor', 1);
    } else if (property === 'EmissiveColor') {
      desc.emissiveTexture = await texture(out, from, 'emissive', options, textures);
      if (desc.emissiveTexture !== undefined) desc.emissive = color('', 'EmissiveFactor', 1);
    } else if (property === 'NormalMap') {
      desc.normalTexture = await texture(out, from, 'normal', options, textures);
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

/** Converts a static FBX scene. Throws EngineError on malformed input; what is not converted is in `losses`. */
export async function importFbx(input: Uint8Array, options: FbxOptions = {}): Promise<Converted> {
  const limits = limitsOf(FN, options.limits);
  checkInput(FN, input, limits);
  const file = await readFbx(input, limits);
  const out = new SceneOut();

  const templates = new Map<string, Props>();
  for (const type of child(file.root, 'Definitions')?.children ?? []) {
    const template = child(type, 'PropertyTemplate');
    if (template) templates.set(String(type.props[0]), properties(template));
  }
  const objects = new Map<string, Obj>();
  for (const node of child(file.root, 'Objects')?.children ?? []) {
    const id = String(node.props[0]);
    objects.set(id, { id, name: objectName(node.props[1]), node, props: properties(node, new Map(templates.get(node.name))), inputs: [] });
  }
  if (objects.size === 0) fail(`${FN}: the file has no objects`);

  const parentOf = new Map<Obj, Obj>();
  for (const c of child(file.root, 'Connections')?.children ?? []) {
    const from = objects.get(String(c.props[1])), to = objects.get(String(c.props[2]));
    if (!from || !to) continue;
    to.inputs.push({ from, property: c.props[0] === 'OP' ? String(c.props[3]) : '' });
    if (from.node.name === 'Model' && to.node.name === 'Model' && c.props[0] === 'OO') {
      if (parentOf.has(from)) out.losses.add(`model '${from.name}'`, 'a second parent connection was ignored');
      else parentOf.set(from, to);
    }
  }

  const count = (node: string, element: string, detail: string): void => {
    const n = [...objects.values()].filter((o) => o.node.name === node).length;
    if (n > 0) out.losses.add(element, detail, n);
  };
  for (const o of objects.values()) {
    if (!KNOWN_OBJECTS.has(o.node.name)) out.losses.add(o.node.name, 'objects of this kind are not converted');
  }
  count('Deformer', 'deformers', 'skins, clusters and blend shape channels are not converted');
  count('AnimationStack', 'animation', 'animation takes are not converted');
  count('Constraint', 'constraints', 'constraints are not converted');

  const settings = properties(child(file.root, 'GlobalSettings'), new Map(templates.get('GlobalSettings')));
  const root = rootTransform(settings);
  const rootId = root ? out.node({ name: 'fbx-root', ...root }) : null;

  const textures = new Map<string, number | null>();
  const materialOf = new Map<Obj, number>();
  const meshOf = new Map<string, number | null>();
  const nodeOf = new Map<Obj, number>();
  /** The model's own `Lcl Scaling` and whether any scale above or on it is uneven. */
  const scaleOf = new Map<Obj, { local: Vec3; uneven: boolean }>();
  const models = [...objects.values()].filter((o) => o.node.name === 'Model');

  const visit = async (model: Obj, open: Set<Obj>): Promise<number> => {
    let id = nodeOf.get(model);
    if (id !== undefined) return id;
    if (open.has(model)) fail(`${FN}: model '${model.name}' is in a parent cycle`);
    if (open.size > 256) fail(`${FN}: models nest deeper than 256`);
    open.add(model);
    const parent = parentOf.get(model);
    const parentId = parent ? await visit(parent, open) : rootId;
    open.delete(model);

    const p = model.props, kind = String(model.node.props[2]);
    if (kind === 'Camera' || kind === 'Light') out.losses.add(kind.toLowerCase(), 'not converted; its node stays');
    if (kind === 'NurbsCurve' || kind === 'NurbsSurface' || kind === 'Line') out.losses.add(kind, 'curve and surface geometry is not converted');
    const order = number(p, 'RotationOrder', 0);
    if (order > 5) out.losses.add(`model '${model.name}'.RotationOrder`, 'spheric order is read as XYZ');
    const q = quatMul(
      quatMul(eulerQuat(vector(p, 'PreRotation', 0), 'XYZ'), eulerQuat(vector(p, 'Lcl Rotation', 0), ORDERS[order] ?? 'XYZ')),
      conjugate(eulerQuat(vector(p, 'PostRotation', 0), 'XYZ')),
    );
    const own = vector(p, 'Lcl Scaling', 1);
    let s = own;
    const t = vector(p, 'Lcl Translation', 0), roff = vector(p, 'RotationOffset', 0), rp = vector(p, 'RotationPivot', 0);
    const soff = vector(p, 'ScalingOffset', 0), sp = vector(p, 'ScalingPivot', 0);
    const inner = rotate(q, [0, 1, 2].map((k) => soff[k] + sp[k] - rp[k] - s[k] * sp[k]) as Vec3);
    const position = [0, 1, 2].map((k) => t[k] + roff[k] + rp[k] + inner[k]);

    const above = parent ? scaleOf.get(parent)! : { local: [1, 1, 1] as Vec3, uneven: false };
    const inherit = number(p, 'InheritType', 1);
    if (inherit !== 1 && above.uneven) {
      out.losses.add(`model '${model.name}'.InheritType`, `type ${inherit} under a non-uniform scale is converted as RSrs`);
    } else if (inherit === 2 && parent) {
      // Rrs: the parent's own `Lcl Scaling` does not reach the child's axes, but still moves it.
      s = s.map((v) => (above.local[0] === 0 ? v : v / above.local[0])) as Vec3;
    }
    const uneven = above.uneven || Math.abs(own[0] - own[1]) > 1e-5 * Math.abs(own[0]) || Math.abs(own[0] - own[2]) > 1e-5 * Math.abs(own[0]);
    scaleOf.set(model, { local: own, uneven });

    let mesh: number | null = null;
    const geometry = model.inputs.find((i) => i.from.node.name === 'Geometry' && child(i.from.node, 'Vertices'))?.from;
    if (geometry) {
      if (geometry.inputs.some((i) => i.from.node.name === 'Deformer' && i.from.node.props[2] === 'Skin')) {
        out.losses.add(`model '${model.name}'.skin`, 'placed by its node, not by the bones: it may differ from the posed file');
      }
      const materials: number[] = [];
      for (const { from, property } of model.inputs) {
        if (from.node.name !== 'Material' || property !== '') continue;
        let index = materialOf.get(from);
        if (index === undefined) materialOf.set(from, index = out.materials.push(await material(out, from, options, textures)) - 1);
        materials.push(index);
      }
      const gt = vector(p, 'GeometricTranslation', 0), gr = vector(p, 'GeometricRotation', 0), gs = vector(p, 'GeometricScaling', 1);
      const moved = gt.some((v) => v !== 0) || gr.some((v) => v !== 0) || gs.some((v) => v !== 1);
      // Models that share a geometry, its materials and its geometric transform share the mesh.
      const key = `${geometry.id}/${materials.join()}/${moved ? [gt, gr, gs].join() : ''}`;
      const known = meshOf.get(key);
      mesh = known !== undefined ? known
        : addMesh(out, geometry, materials, moved ? { t: gt, q: eulerQuat(gr, 'XYZ'), s: gs } : null, limits);
      meshOf.set(key, mesh);
    }
    const show = number(p, 'Visibility', 1);
    id = out.node({
      name: model.name, parent: parentId, position, rotation: q, scale: s,
      ...(show <= 0 ? { visible: false } : {}), ...(mesh === null ? {} : { mesh }),
    });
    nodeOf.set(model, id);
    return id;
  };
  for (const model of models) await visit(model, new Set());
  return out.converted();
}

const conjugate = (q: Quat): Quat => [-q[0], -q[1], -q[2], q[3]];
