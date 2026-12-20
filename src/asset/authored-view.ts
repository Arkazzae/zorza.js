// The mesh stream already contains the world transform. Only camera and lamp attachments need it here.
import { mul } from '../core/math/mat4.ts';
import type { CameraOptions } from '../scene-contract/camera.ts';
import type { LightDesc } from '../scene-contract/content-types.ts';
import type { TocAuthoredScene, Vec3 } from './pack-toc.ts';
import { PackError } from './pack-format.ts';

function attachments(
  scene: TocAuthoredScene, field: 'camera' | 'light', visit: (node: number, index: number, world: Float32Array) => void,
): void {
  // Parents precede children. Mark only ancestors of the requested attachments, including shared paths once.
  const parents = new Map<number, Float32Array | undefined>();
  const nodes = scene.nodes;
  for (let i = nodes.length - 1; i >= 0; i--) {
    const node = nodes[i];
    if (node.parent !== -1 && (node[field] !== undefined || parents.has(node.source))) parents.set(node.parent, undefined);
  }
  // Each visit copies the pose to its result, so siblings can reuse one matrix for terminal attachments.
  const scratch = new Float32Array(16);
  for (const node of nodes) {
    const index = node[field], keep = parents.has(node.source);
    if (index === undefined && !keep) continue;
    const world = keep ? new Float32Array(16) : scratch;
    world.set(node.local);
    if (node.parent !== -1) mul(world, parents.get(node.parent)!, world);
    if (keep) parents.set(node.source, world);
    if (index !== undefined) visit(node.source, index, world);
  }
}

function axis(m: Float32Array, offset: number, sign: number): Vec3 {
  const x = m[offset], y = m[offset + 1], z = m[offset + 2];
  const length = Math.hypot(x, y, z);
  if (!(length > 0 && length < Infinity)) throw new PackError('authored view has a degenerate axis');
  return [sign * x / length, sign * y / length, sign * z / length];
}

/** Camera options in node order, directly usable with engine.createCamera. The source projection stays in scene.cameras. */
export function authoredCameras(scene: TocAuthoredScene): (CameraOptions & { node: number })[] {
  const result: (CameraOptions & { node: number })[] = [];
  if (!scene.cameras.length) return result;
  attachments(scene, 'camera', (node, camera, m) => {
    const desc = scene.cameras[camera];
    const position: Vec3 = [m[12], m[13], m[14]];
    const [x, y, z] = axis(m, 8, -1);
    // The camera stores both endpoints in float32. At large coordinates a unit step can
    // round back to the eye or skew the axis. Looking farther along the same ray preserves it.
    const distance = Math.max(1, Math.abs(m[12]) / 128, Math.abs(m[13]) / 128, Math.abs(m[14]) / 128);
    const target: Vec3 = [m[12] + x * distance, m[13] + y * distance, m[14] + z * distance];
    const pose = { node, position, target, up: axis(m, 4, 1) };
    if (desc.type === 'perspective') {
      const { yfov, znear } = desc.perspective;
      result.push({ ...pose, projection: desc.type, fovY: yfov, near: znear });
    } else {
      const { ymag, znear, zfar } = desc.orthographic;
      // The reverse-Z projection needs a positive near plane even for a glTF zero near.
      const near = znear > 0 ? znear : Math.min(1e-5, zfar / 2);
      result.push({ ...pose, projection: desc.type, height: 2 * Math.abs(ymag), near, far: zfar });
    }
  });
  return result;
}

/** One light per referring node. Source names can repeat and therefore cannot be scene keys. */
export function authoredLights(scene: TocAuthoredScene, defaultRange = 100): { node: number; light: LightDesc }[] {
  const result: { node: number; light: LightDesc }[] = [];
  if (!scene.lights.length) return result;
  attachments(scene, 'light', (node, light, m) => {
    const { color, intensity, type, range, spot } = scene.lights[light];
    if (type === 'directional') {
      result.push({ node, light: { kind: type, color, intensity, direction: axis(m, 8, -1) } });
    } else {
      const position: Vec3 = [m[12], m[13], m[14]];
      const local = { color, intensity, position, range: range ?? defaultRange };
      result.push({ node, light: type === 'point' ? { ...local, kind: type } : {
        ...local, kind: type, direction: axis(m, 8, -1),
        innerAngle: spot?.innerConeAngle ?? 0, outerAngle: spot?.outerConeAngle ?? Math.PI / 4,
      } });
    }
  });
  return result;
}
