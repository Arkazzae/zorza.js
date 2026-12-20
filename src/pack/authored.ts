// The glTF scene at rest. Source ids identify nodes even when names repeat. A node points to a single
// copy of its camera/light definition, so reusing a lens costs one index per instance.

import { tocFields } from '../asset/pack-toc-check.ts';
import { checkAuthoredCamera, checkAuthoredLight } from '../asset/pack-toc-authored.ts';
import type { TocAuthoredCamera, TocAuthoredExtras, TocAuthoredLight, TocAuthoredNode, TocAuthoredScene } from '../asset/pack-format.ts';
import type { SceneOptions } from './build-arguments.ts';
import { chargeBytes, chargeSteps, GlbError, type Glb, type GltfJson, type NodeInfo } from './glb.ts';

function object(glb: Glb, value: unknown, path: string): GltfJson {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new GlbError(`${glb.file}: expected an authored object at ${path}`);
  return value;
}

function nameOf(value: GltfJson): string {
  return typeof value.name === 'string' ? value.name : '';
}

function copyExtras(glb: Glb, target: TocAuthoredNode | TocAuthoredScene, value: unknown, keys: Set<string>): void {
  if (!keys.size || !value || typeof value !== 'object' || Array.isArray(value)) return;
  // Iterate the file's keys rather than trying every requested key on every node.
  const kept: TocAuthoredExtras = {};
  for (const [key, v] of Object.entries(value)) {
    if (!keys.has(key)) continue;
    if (v === null || typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) {
      chargeBytes(glb, 16, 'authored extras');
      kept[key] = v;
    }
  }
  if (Object.keys(kept).length) target.extras = kept;
}

/** Project only declared fields. In particular a projection's extras never bypass the allowlist. */
function camera(glb: Glb, source: number): TocAuthoredCamera {
  const path = `cameras[${source}]`;
  const c = object(glb, glb.json.cameras[source], path);
  checkAuthoredCamera(tocFields, c, path);
  const name = nameOf(c);
  if (c.type === 'perspective') {
    const { yfov, znear, zfar, aspectRatio } = c.perspective;
    return {
      source, name, type: 'perspective',
      perspective: { yfov, znear, ...(zfar !== undefined ? { zfar } : {}), ...(aspectRatio !== undefined ? { aspectRatio } : {}) },
    };
  }
  const { xmag, ymag, znear, zfar } = c.orthographic;
  return { source, name, type: 'orthographic', orthographic: { xmag, ymag, znear, zfar } };
}

function light(glb: Glb, source: number): TocAuthoredLight {
  const path = `extensions.KHR_lights_punctual.lights[${source}]`;
  const l = object(glb, glb.json.extensions.KHR_lights_punctual.lights[source], path);
  const { type, color = [1, 1, 1], intensity = 1, range } = l;
  const out: TocAuthoredLight = { source, name: nameOf(l), type, color, intensity };
  if (range !== undefined) out.range = range;
  if (type === 'spot' || l.spot !== undefined) {
    const { innerConeAngle = 0, outerConeAngle = Math.PI / 4 } = object(glb, l.spot === undefined ? {} : l.spot, `${path}.spot`);
    out.spot = { innerConeAngle, outerConeAngle };
  }
  checkAuthoredLight(tocFields, out, path);
  return out;
}

function instance<T>(
  glb: Glb, path: string, source: number, definitions: unknown, seen: Map<number, number>,
  records: T[], read: (glb: Glb, source: number) => T,
): number {
  if (!Array.isArray(definitions) || !Number.isInteger(source) || source < 0 || source >= definitions.length) {
    throw new GlbError(`${glb.file}: ${path} does not refer to an existing definition`);
  }
  const index = seen.get(source);
  if (index !== undefined) return index;
  chargeBytes(glb, 96, 'authored camera and light records');
  seen.set(source, records.length);
  return records.push(read(glb, source)) - 1;
}

export function readAuthored(glb: Glb, nodes: NodeInfo, selection: SceneOptions, warn: (message: string) => void): TocAuthoredScene | undefined {
  const { file, json } = glb;
  const scenes = json.scenes ?? [], cameras = json.cameras ?? [];
  const selected = scenes.length ? json.scene ?? 0 : -1;
  for (let i = 0; i < scenes.length; i++) {
    if (i !== selected) warn(`${file}: omits scenes[${i}] (selected scenes[${selected}])`);
  }
  const omitted = (i: number): void => {
    if (selected === -1) warn(`${file}: omits cameras[${i}] (no instance in the node hierarchy)`);
    else warn(`${file}: omits cameras[${i}] (no instance in scenes[${selected}])`);
  };
  if (!selection.authored) {
    // Enabling authored alone will not recover a camera that belongs to a different scene.
    if (!cameras.length) return;
    const referenced = new Set<number>();
    for (const id of nodes.order) {
      const source = json.nodes[id].camera;
      if (Number.isInteger(source) && source >= 0 && source < cameras.length) referenced.add(source);
    }
    for (let i = 0; i < cameras.length; i++) {
      if (referenced.has(i)) warn(`${file}: omits cameras[${i}] (enable authored to preserve cameras)`);
      else omitted(i);
    }
    return;
  }

  const scene = selected === -1 ? {} : object(glb, scenes[selected], `scenes[${selected}]`);
  const out: TocAuthoredScene = { source: selected, name: nameOf(scene), nodes: [], cameras: [], lights: [] };
  const keys = new Set(selection.extras);
  copyExtras(glb, out, scene.extras, keys);
  const cameraIds = new Map<number, number>(), lightIds = new Map<number, number>();
  const punctual = json.extensions?.KHR_lights_punctual;
  const lights = punctual === undefined ? undefined : object(glb, punctual, 'extensions.KHR_lights_punctual').lights;
  if (punctual !== undefined && (!Array.isArray(lights) || !lights.length)) {
    throw new GlbError(`${file}: extensions.KHR_lights_punctual.lights must be a nonempty array`);
  }
  chargeSteps(glb, nodes.order.length + cameras.length, 'authored scene traversal');
  chargeBytes(glb, nodes.order.length * (16 * 8 + 64), 'authored local transforms and node records');
  for (const source of nodes.order) {
    const path = `nodes[${source}]`, n = object(glb, json.nodes[source], path);
    const v = n.extensions?.KHR_node_visibility;
    const { visible = true } = v === undefined ? {} : object(glb, v, `${path}.extensions.KHR_node_visibility`);
    if (typeof visible !== 'boolean') throw new GlbError(`${file}: ${path}.extensions.KHR_node_visibility.visible is not a boolean`);
    const local = Array.from(nodes.local[source]);
    if (local[3] !== 0 || local[7] !== 0 || local[11] !== 0 || local[15] !== 1 || !nodes.world[source]?.every(Number.isFinite)) {
      throw new GlbError(`${file}: ${path} has no finite affine transform`);
    }
    const node: TocAuthoredNode = { source, name: nameOf(n), parent: nodes.parent[source], local, visible };
    copyExtras(glb, node, n.extras, keys);
    if (n.camera !== undefined) node.camera = instance(glb, `${path}.camera`, n.camera, cameras, cameraIds, out.cameras, camera);
    const l = n.extensions?.KHR_lights_punctual;
    if (l !== undefined) {
      const key = `${path}.extensions.KHR_lights_punctual`;
      node.light = instance(glb, `${key}.light`, object(glb, l, key).light, lights, lightIds, out.lights, light);
    }
    out.nodes.push(node);
  }
  for (let i = 0; i < cameras.length; i++) {
    if (!cameraIds.has(i)) omitted(i);
  }
  return out;
}
