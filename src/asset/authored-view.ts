// The mesh stream already contains the world transform. Only camera and lamp attachments need it here.
import { mul } from '../core/math/mat4.ts';
import type { CameraOptions } from '../scene-contract/camera.ts';
import type { LightDesc } from '../scene-contract/content-types.ts';
import type { TocAuthoredScene, Vec3 } from './pack-toc.ts';
import { PackError } from './pack-format.ts';

function worlds(scene: TocAuthoredScene): Map<number, Float32Array> {
  const transforms = new Map<number, Float32Array>();
  for (const { source, local, parent } of scene.nodes) {
    const world = new Float32Array(local);
    if (parent !== -1) mul(world, transforms.get(parent)!, world);
    transforms.set(source, world);
  }
  return transforms;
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
  const transforms = worlds(scene);
  for (const { source: node, camera } of scene.nodes) {
    if (camera === undefined) continue;
    const desc = scene.cameras[camera];
    const m = transforms.get(node)!;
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
  }
  return result;
}

/** One light per referring node. Source names can repeat and therefore cannot be scene keys. */
export function authoredLights(scene: TocAuthoredScene, defaultRange = 100): { node: number; light: LightDesc }[] {
  const result: { node: number; light: LightDesc }[] = [];
  if (!scene.lights.length) return result;
  const transforms = worlds(scene);
  for (const { source: node, light } of scene.nodes) {
    if (light === undefined) continue;
    const { color, intensity, type, range, spot } = scene.lights[light];
    const m = transforms.get(node)!;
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
  }
  return result;
}
