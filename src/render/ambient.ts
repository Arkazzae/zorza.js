// Hemisphere ambient light and the scene's ambient cube (ARCHITECTURE §23, decisions 1 and 2).
//
// Every scene has a live record, Scene.ambient: a hemisphere light with three.js's HemisphereLight formula and
// units, E(n) = intensity × mix(ground, sky, ½·(n·d) + ½), intensity in the units of a directional light's (E =
// intensity at the pole), colours linear, diffuse only, no shadows. It reaches the forward text through the scene's
// ambient cube (group 0 binding 10): 16² per face, rgba16float, no mips, each texel envIntensity × the environment's
// irradiance at its centre direction plus the hemisphere's E/π. The forward text samples that cube by the shading
// normal in place of the environment cube's last level, so it has no hemisphere code, branch, uniform or feature bit.
//
// The cube is made by the ambient pass (six render passes, one per face, shaders/ambient.wgsl.ts) on the frames where
// envIntensity, a field of the record or the environment's version changed since it was last made: eleven numbers and
// a counter compared per frame, nothing else. SceneOptions.ambient is checked at createScene, which throws naming the
// field; the live record cannot check its own writes, and a frame never throws (ARCHITECTURE §1), so a frame that finds
// it bad keeps the cube's last valid light and reports the problem once through the engine's onError. A scene whose cube would be black (envIntensity 0 and a hemisphere of
// intensity 0 or black colours) makes no pass at all, and the frame word time.w = 0 tells the forward text to skip
// both environment lookups, as it did before the cube existed.

import ambientWgsl from '../../shaders/ambient.wgsl.ts';
import { bindGroupLayout, pipelineLayout, renderPipeline, shaderModule, type PipelineCache } from '../gpu/pipeline-cache.ts';
import { createBuffer, createTexture, type GpuMemory } from '../gpu/resources.ts';
import { fail } from '../core/assert.ts';
import { IRRADIANCE_SIZE } from './environment.ts';

/** Face size of a scene's ambient cube: the irradiance cube's, so the pass reads one texel per texel. */
export const AMBIENT_SIZE = IRRADIANCE_SIZE;
export const AMBIENT_FORMAT: GPUTextureFormat = 'rgba16float';
/** Floats of the pass's uniform: sky × intensity / π and envIntensity, ground × intensity / π, the unit direction. */
export const AMBIENT_UNIFORM_FLOATS = 12;
/** What prepareAmbient compares: envIntensity, sky, ground, intensity, direction. */
const SEEN = 11;
/** Labels of the six passes, in the face order of cubeDirection (environment.ts). */
export const AMBIENT_PASS_LABELS: readonly string[] = ['ambient +X', 'ambient -X', 'ambient +Y', 'ambient -Y', 'ambient +Z', 'ambient -Z'];

// GPUShaderStage and the usage flags are read when a device exists; the stage is a literal so this module loads in Node.
const FRAGMENT = 2;

/** The hemisphere a scene is built with (SceneOptions.ambient). */
export interface AmbientDesc {
  /** Linear RGB towards `direction` (default 1, 1, 1, three.js's). Colours given in sRGB (hex, CSS) must be converted first. */
  readonly sky?: ArrayLike<number>;
  /** Linear RGB away from `direction` (default 1, 1, 1, three.js's). */
  readonly ground?: ArrayLike<number>;
  /** Irradiance at the pole, in a directional light's units (default 0: no hemisphere). */
  readonly intensity?: number;
  /** Towards the sky (default 0, 1, 0); normalised. */
  readonly direction?: ArrayLike<number>;
}

/**
 * The live hemisphere of a scene (Scene.ambient): write `intensity` and the components of the arrays at any time; the
 * next frame applies them. The arrays themselves cannot be replaced.
 */
export interface Ambient {
  /** Linear RGB (three numbers ≥ 0; write the components). */
  readonly sky: Float64Array;
  readonly ground: Float64Array;
  /** ≥ 0; 0 turns the hemisphere off. */
  intensity: number;
  /** Towards the sky: three finite numbers, not all 0 (normalised when the cube is made). */
  readonly direction: Float64Array;
}

/** The engine's part of the pass: one pipeline, its layout and a nearest sampler, made at engine creation. */
export interface AmbientPass {
  readonly pipeline: GPURenderPipeline;
  readonly layout: GPUBindGroupLayout;
  readonly sampler: GPUSampler;
}

/** A scene's ambient cube and what makes it. */
export interface AmbientCube {
  readonly texture: GPUTexture;
  /** The cube view group 0 binds (binding 10). */
  readonly view: GPUTextureView;
  readonly uniform: GPUBuffer;
  readonly bindGroup: GPUBindGroup;
  /** One render pass per face (AMBIENT_PASS_LABELS), made at the scene's build. */
  readonly passes: readonly GPURenderPassDescriptor[];
  /** The uniform's floats (AMBIENT_UNIFORM_FLOATS). */
  readonly data: Float32Array;
  /** What the cube was last checked against: envIntensity (≥ 0), sky, ground, intensity, direction as given. */
  readonly seen: Float64Array;
  /** The environment's version at that time; −1 before the first frame. */
  seenVersion: number;
  /** Set by prepareAmbient: the passes run this frame. */
  dirty: boolean;
  /** The cube holds light (frame word time.w); false: the forward text skips both environment lookups. */
  lit: boolean;
  /** Frames on which the passes ran. */
  builds: number;
  /** The record holds values that are not a hemisphere, already reported: the cube keeps its last valid light. */
  bad: boolean;
  /** The record's ten numbers when that was reported (a different bad record is reported again). */
  readonly badSeen: Float64Array;
  /** Bad records reported (for tests and tools). */
  reports: number;
}

/** The record of a scene built with `desc`; fails at load, naming the field, on what is not a hemisphere. */
export function createAmbient(desc: AmbientDesc = {}): Ambient {
  if (typeof desc !== 'object' || desc === null) fail('SceneOptions.ambient must be an object');
  const a: Ambient = {
    sky: Float64Array.from(desc.sky ?? [1, 1, 1]),
    ground: Float64Array.from(desc.ground ?? [1, 1, 1]),
    intensity: desc.intensity ?? 0,
    direction: Float64Array.from(desc.direction ?? [0, 1, 0]),
  };
  checkAmbient(a, 'SceneOptions.ambient');
  const d = a.direction, l = Math.sqrt(d[0] * d[0] + d[1] * d[1] + d[2] * d[2]);
  d[0] /= l; d[1] /= l; d[2] /= l;
  // The arrays cannot be replaced (an assignment throws at the game's line, in a module's strict mode): their
  // components are numbers, so a frame's check reads only numbers and never throws.
  for (const key of ['sky', 'ground', 'direction'] as const) Object.defineProperty(a, key, { value: a[key], writable: false, enumerable: true });
  return a;
}

function colorOk(c: ArrayLike<number>): boolean {
  return c !== null && typeof c === 'object' && c.length === 3 && Number.isFinite(c[0]) && Number.isFinite(c[1]) && Number.isFinite(c[2])
    && c[0] >= 0 && c[1] >= 0 && c[2] >= 0;
}

function intensityOk(v: unknown): boolean {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

function directionOk(d: ArrayLike<number>): boolean {
  return d !== null && typeof d === 'object' && d.length === 3 && Number.isFinite(d[0]) && Number.isFinite(d[1]) && Number.isFinite(d[2])
    && (d[0] !== 0 || d[1] !== 0 || d[2] !== 0);
}

/** Whether the record is a hemisphere. Allocation-free. */
export function ambientValid(a: Ambient): boolean {
  return colorOk(a.sky) && colorOk(a.ground) && intensityOk(a.intensity) && directionOk(a.direction);
}

const shown = (v: unknown): string => (Array.isArray(v) || ArrayBuffer.isView(v) ? Array.from(v as ArrayLike<number>).join(', ') : String(v));

/** What is wrong with the record, naming the field (`where`.sky …) and its value, or null when it is a hemisphere. */
export function ambientProblem(a: Ambient, where: string): string | null {
  if (!colorOk(a.sky)) return `${where}.sky must be three finite numbers ≥ 0 (linear RGB), got ${shown(a.sky)}`;
  if (!colorOk(a.ground)) return `${where}.ground must be three finite numbers ≥ 0 (linear RGB), got ${shown(a.ground)}`;
  if (!intensityOk(a.intensity)) return `${where}.intensity must be a finite number ≥ 0, got ${String(a.intensity)}`;
  if (!directionOk(a.direction)) return `${where}.direction must be three finite numbers, not all 0, got ${shown(a.direction)}`;
  return null;
}

/** Fails (EngineError), naming the field, when the record is not a hemisphere. Load time. */
export function checkAmbient(a: Ambient, where: string): void {
  const problem = ambientProblem(a, where);
  if (problem !== null) fail(problem);
}

/** The pipeline (compiled with the engine's, before the first frame), its layout and sampler. */
export async function initAmbientPass(cache: PipelineCache): Promise<AmbientPass> {
  const module = shaderModule(cache, 'ambient', ambientWgsl);
  const layout = bindGroupLayout(cache, 'ambient.group0', [
    { binding: 0, visibility: FRAGMENT, buffer: { type: 'uniform' } },
    { binding: 1, visibility: FRAGMENT, texture: { sampleType: 'float', viewDimension: 'cube' } },
    { binding: 2, visibility: FRAGMENT, sampler: { type: 'filtering' } },
  ]);
  const sampler = cache.device.createSampler({ label: 'ambient', magFilter: 'nearest', minFilter: 'nearest', mipmapFilter: 'nearest' });
  const pipeline = await renderPipeline(cache, 'ambient', {
    layout: pipelineLayout(cache, 'ambient', [layout]),
    vertex: { module, entryPoint: 'vs_ambient' },
    fragment: { module, entryPoint: 'fs_ambient', targets: [{ format: AMBIENT_FORMAT }] },
    primitive: { topology: 'triangle-list' },
  });
  return { pipeline, layout, sampler };
}

/**
 * A scene's cube (12 288 B), its uniform (48 B), bind group and six pass descriptors, in the scene's scope. The cube is
 * made by the scene's first lit frame. `timestampWrites` is the timer slot of the passes (renderer.ts PASS_AMBIENT):
 * the first face writes its beginning, the last its end.
 */
export function createAmbientCube(
  device: GPUDevice, mem: GpuMemory, pass: AmbientPass, irradiance: GPUTextureView,
  timestampWrites: GPURenderPassTimestampWrites | undefined,
): AmbientCube {
  const texture = createTexture(device, mem, {
    label: 'ambient', size: [AMBIENT_SIZE, AMBIENT_SIZE, 6], format: AMBIENT_FORMAT,
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
  });
  const uniform = createBuffer(device, mem, 'ambient', AMBIENT_UNIFORM_FLOATS * 4, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
  const bindGroup = device.createBindGroup({
    label: 'ambient', layout: pass.layout,
    entries: [
      { binding: 0, resource: { buffer: uniform } },
      { binding: 1, resource: irradiance },
      { binding: 2, resource: pass.sampler },
    ],
  });
  const passes: GPURenderPassDescriptor[] = [];
  for (let face = 0; face < 6; face++) {
    const view = texture.createView({ dimension: '2d', baseArrayLayer: face, arrayLayerCount: 1 });
    const desc: GPURenderPassDescriptor = {
      label: AMBIENT_PASS_LABELS[face],
      colorAttachments: [{ view, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } }],
    };
    if (timestampWrites) {
      if (face === 0) desc.timestampWrites = { querySet: timestampWrites.querySet, beginningOfPassWriteIndex: timestampWrites.beginningOfPassWriteIndex };
      if (face === 5) desc.timestampWrites = { querySet: timestampWrites.querySet, endOfPassWriteIndex: timestampWrites.endOfPassWriteIndex };
    }
    passes.push(desc);
  }
  return {
    texture, view: texture.createView({ dimension: 'cube' }), uniform, bindGroup, passes,
    data: new Float32Array(AMBIENT_UNIFORM_FLOATS), seen: new Float64Array(SEEN), seenVersion: -1, dirty: false, lit: false, builds: 0,
    bad: false, badSeen: new Float64Array(SEEN - 1), reports: 0,
  };
}

/** A field's value as a number: anything else written to it counts as NaN (no coercion, which could throw). */
const num = (v: unknown): number => (typeof v === 'number' ? v : NaN);

/**
 * Whether the record still holds the bad values last reported, NaN equal to NaN (a bad record holding a NaN is the same
 * bad record next frame). Written out, not through a helper: a double passed to a call V8 does not inline is boxed.
 */
function sameBad(b: Float64Array, a: Ambient): boolean {
  const sky = a.sky, ground = a.ground, dir = a.direction;
  const v = a.intensity, i = typeof v === 'number' ? v : NaN;
  let x = sky[0], y = b[0];
  if (!(x === y || (x !== x && y !== y))) return false;
  x = sky[1]; y = b[1];
  if (!(x === y || (x !== x && y !== y))) return false;
  x = sky[2]; y = b[2];
  if (!(x === y || (x !== x && y !== y))) return false;
  x = ground[0]; y = b[3];
  if (!(x === y || (x !== x && y !== y))) return false;
  x = ground[1]; y = b[4];
  if (!(x === y || (x !== x && y !== y))) return false;
  x = ground[2]; y = b[5];
  if (!(x === y || (x !== x && y !== y))) return false;
  y = b[6];
  if (!(i === y || (i !== i && y !== y))) return false;
  x = dir[0]; y = b[7];
  if (!(x === y || (x !== x && y !== y))) return false;
  x = dir[1]; y = b[8];
  if (!(x === y || (x !== x && y !== y))) return false;
  x = dir[2]; y = b[9];
  return x === y || (x !== x && y !== y);
}

/**
 * The frame's check (at the start of renderFrame, before anything is uploaded). Compares envIntensity (a NaN or one
 * ≤ 0 counts as 0, as the forward text's `exposure.y > 0` does), the record's numbers and the environment's version
 * with what the cube was last made from. Unchanged: nothing happens (`dirty` false, `lit` as it was). Changed and not
 * a hemisphere (a negative or non-finite value, a zero direction): never throws; the cube keeps its last valid light,
 * and `report` gets one message naming the field and value, once per bad record (a different bad record is reported
 * again, the same one never twice in a row). Changed and valid: when the cube holds light, writes the uniform and sets
 * `dirty`, so the passes run this frame. A black cube is not made: the forward text does not read it, and a later
 * change that lights it again differs from what was seen, so it is made then. Allocation-free but for the one report.
 */
export function prepareAmbient(
  device: GPUDevice, cube: AmbientCube, a: Ambient, envIntensity: number, envVersion: number, report: (message: string) => void,
): void {
  cube.dirty = false;
  const e = envIntensity > 0 ? envIntensity : 0;
  const s = cube.seen, sky = a.sky, ground = a.ground, dir = a.direction;
  if (envVersion === cube.seenVersion && e === s[0] && a.intensity === s[7]
    && sky[0] === s[1] && sky[1] === s[2] && sky[2] === s[3] && ground[0] === s[4] && ground[1] === s[5] && ground[2] === s[6]
    && dir[0] === s[8] && dir[1] === s[9] && dir[2] === s[10]) {
    cube.bad = false;
    return;
  }
  // A held invalid record was validated and reported on its first frame.
  if (cube.bad && sameBad(cube.badSeen, a)) return;
  if (!ambientValid(a)) {
    const b = cube.badSeen;
    b[0] = sky[0]; b[1] = sky[1]; b[2] = sky[2]; b[3] = ground[0]; b[4] = ground[1]; b[5] = ground[2];
    b[6] = num(a.intensity); b[7] = dir[0]; b[8] = dir[1]; b[9] = dir[2];
    cube.bad = true;
    cube.reports++;
    report(`${ambientProblem(a, 'scene.ambient')}; the ambient light keeps its last valid values until it is corrected`);
    return;
  }
  cube.bad = false;
  s[0] = e; s[1] = sky[0]; s[2] = sky[1]; s[3] = sky[2]; s[4] = ground[0]; s[5] = ground[1]; s[6] = ground[2];
  s[7] = a.intensity; s[8] = dir[0]; s[9] = dir[1]; s[10] = dir[2];
  cube.seenVersion = envVersion;
  const k = a.intensity / Math.PI;
  const hemisphere = k > 0 && (sky[0] > 0 || sky[1] > 0 || sky[2] > 0 || ground[0] > 0 || ground[1] > 0 || ground[2] > 0);
  cube.lit = e > 0 || hemisphere;
  if (!cube.lit) return;
  const f = cube.data, l = Math.sqrt(dir[0] * dir[0] + dir[1] * dir[1] + dir[2] * dir[2]);
  f[0] = sky[0] * k; f[1] = sky[1] * k; f[2] = sky[2] * k; f[3] = e;
  f[4] = ground[0] * k; f[5] = ground[1] * k; f[6] = ground[2] * k; f[7] = 0;
  f[8] = dir[0] / l; f[9] = dir[1] / l; f[10] = dir[2] / l; f[11] = 0;
  device.queue.writeBuffer(cube.uniform, 0, f.buffer, 0, AMBIENT_UNIFORM_FLOATS * 4);
  cube.dirty = true;
}

/** The six passes, on a frame prepareAmbient marked; after the shadow passes, before the main pass reads the cube. */
export function encodeAmbient(pass: AmbientPass, cube: AmbientCube, encoder: GPUCommandEncoder): void {
  for (let face = 0; face < 6; face++) {
    const p = encoder.beginRenderPass(cube.passes[face]);
    p.setPipeline(pass.pipeline);
    p.setBindGroup(0, cube.bindGroup);
    p.draw(3, 1, 0, face);
    p.end();
  }
  cube.builds++;
}
