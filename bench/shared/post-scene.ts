import { builder, finish, grid } from './geometry.ts';
import type { CameraPose, MaterialData, Scene } from './types.ts';

export interface PostEffects {
  readonly bloom: boolean;
  readonly dof: boolean;
  /** `distort=1`, with bloom and depth of field off: the screen distortion (HAZE_AMPLITUDE), each engine's own way. */
  readonly distort?: boolean;
  readonly point?: boolean;
  readonly shared?: boolean;
}

export const POST_BLOOM = 0.075;
export const POST_BLOOM_RADIUS = 0.7;
export const POST_BLOOM_SCENE_WEIGHT = 1 - POST_BLOOM;
// three's radius shifts weight between its five Gaussian mips.
export const THREE_POST_BLOOM_RADIUS = 0.3;
export const POST_FOCUS = 12;
export const POST_APERTURE = 0.12;
export const POST_MAX_BLUR = 0.016;
export const POST_FOV = 50 * Math.PI / 180;

/**
 * The `distort=1` variant (RFC 20 screen hooks): the pixel at canvas uv (x, y), origin top left, shows the scene at
 * (x + HAZE_AMPLITUDE · y · sin(HAZE_FREQUENCY · y + phase), y), the phase set from the frame index each frame. The
 * shift grows towards the bottom, so an engine that reads uv with its origin at the bottom fails parity.
 */
export const HAZE_AMPLITUDE = 0.006;
export const HAZE_FREQUENCY = 60;

/** The distortion's phase at a frame, in [0, 2π). */
export function hazePhase(frame: number): number {
  return (frame * 0.05) % (2 * Math.PI);
}

const EYE_Y = 8;
const EYE_Z = 14;
const TAN_HALF_FOV = Math.tan(POST_FOV / 2);
const EMITTERS = [-1.12, -0.8, -0.48, -0.16, 0.16, 0.48, 0.8, 1.12];
const EDGES = [
  { x: -0.8, distance: 6 },
  { x: 0, distance: POST_FOCUS },
  { x: 0.8, distance: 24 },
] as const;
const EMITTER_Y = 0.4;
const EDGE_Y = -0.25;
const EDGE_HALF_HEIGHT = 0.13;

/** Unclamped circle of confusion in full-resolution pixels at the near step. */
export function postBlurPixels(height: number): number {
  return POST_APERTURE / POST_FOCUS * height / (2 * TAN_HALF_FOV);
}

function eyeX(frame: number): number {
  return Math.sin(frame / 74) * 0.3;
}

export function postCamera(frame: number, out: CameraPose): void {
  out.eye[0] = out.target[0] = eyeX(frame);
  out.eye[1] = out.target[1] = EYE_Y;
  out.eye[2] = EYE_Z;
  out.target[2] = 0;
}

export function postEffects(params: URLSearchParams): PostEffects {
  const flag = (name: string, fallback = '1'): boolean => {
    const value = params.get(name) ?? fallback;
    if (value !== '0' && value !== '1') throw new Error(`post ${name} expects 0 or 1`);
    return value === '1';
  };
  const optics = params.get('optics') ?? 'native';
  if (optics !== 'native' && optics !== 'shared') throw new Error('post optics expects native or shared');
  const distort = flag('distort', '0');
  if (distort && (flag('bloom') || flag('dof') || optics !== 'native')) throw new Error('post distort=1 runs with bloom=0, dof=0 and native optics');
  return {
    bloom: flag('bloom'), dof: flag('dof'),
    ...(distort ? { distort: true } : {}),
    ...(flag('point', '0') ? { point: true } : {}),
    ...(optics === 'shared' ? { shared: true } : {}),
  };
}

/** Project the same world-space marks the mesh builder draws. Distances are along the view axis. */
export function postProbePixels(frame: number, width: number, height: number) {
  const x = (n: number, distance: number): number =>
    width / 2 + (n - eyeX(frame) / (distance * TAN_HALF_FOV)) * height / 2;
  const y = (n: number): number => (1 - n) * height / 2;
  return {
    emitters: EMITTERS.map(n => ({ x: x(n, POST_FOCUS), y: y(EMITTER_Y) })),
    edges: EDGES.map(edge => ({ x: x(edge.x, edge.distance), y: y(EDGE_Y), distance: edge.distance })),
  };
}

/** The same field and lighting as static10k, with fixed test geometry above the props. */
export function buildPostScene(base: Scene, post: PostEffects): Scene {
  const meshes = [...base.meshes], materials = [...base.materials];
  const meshIndices = Array.from(base.statics.mesh), materialIndices = Array.from(base.statics.material);
  const placements = Array.from(base.statics.trs);
  const addMaterial = (name: string, emissive: MaterialData['emissive']): number =>
    materials.push({ name, color: [0, 0, 0], roughness: 1, metallic: 1, emissive }) - 1;
  let triangles = base.triangles;
  const panel = (name: string, material: number, x: number, y: number, depth: number, halfWidth: number, halfHeight: number): void => {
    const b = builder();
    const unit = depth * TAN_HALF_FOV;
    grid(b, 1, 1, (u, v, out) => {
      out.p = [(u * 2 - 1) * halfWidth * unit, (1 - 2 * v) * halfHeight * unit, 0];
      out.n = [0, 0, 1];
    });
    const mesh = finish(b, name);
    meshIndices.push(meshes.push(mesh) - 1);
    materialIndices.push(material);
    placements.push(x * unit, EYE_Y + y * unit, EYE_Z - depth, 1, 0, 0, 0, 1);
    triangles += mesh.indices.length / 3;
  };

  const black = addMaterial('black background', undefined);
  const sourceRadius = 0.017;
  const markRadius = post.point ? 2 / 1080 : sourceRadius;
  // Keep the emitted area × radiance constant for the 2 px impulse variant.
  const markPower = (sourceRadius / markRadius) ** 2;
  const emitter = addMaterial('bloom emitter', [5 * markPower, 4 * markPower, 3 * markPower]);
  // The backing extends past all four rings, including after the camera moves.
  panel('bloom backing', black, 0, EMITTER_Y, POST_FOCUS + 0.04, 1.35, 0.20);
  for (const [i, x] of EMITTERS.entries()) panel(`emitter ${i + 1}`, emitter, x, EMITTER_Y, POST_FOCUS, markRadius, markRadius);

  const dark = addMaterial('dark step', [0.025, 0.025, 0.025]);
  const light = addMaterial('light step', [0.42, 0.42, 0.42]);
  const half = 0.10;
  for (const { x, distance } of EDGES) {
    panel(`dark at ${distance} m`, dark, x - half, EDGE_Y, distance, half, EDGE_HALF_HEIGHT);
    panel(`light at ${distance} m`, light, x + half, EDGE_Y, distance, half, EDGE_HALF_HEIGHT);
  }
  const statics = { count: meshIndices.length, mesh: Int32Array.from(meshIndices), material: Int32Array.from(materialIndices), trs: Float32Array.from(placements) };
  return { ...base, name: 'post', fovY: POST_FOV, meshes, materials, statics, post, camera: postCamera, triangles };
}
