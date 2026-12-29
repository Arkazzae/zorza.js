// The default studio environment and the scenes' ambient cubes on the WebGL 2 renderer: what environment.ts and
// ambient-pass.ts make on WebGPU, from the same data. The studio's prefiltered cube is environment.ts
// buildEnvironmentData, uploaded as it is (RGBA16F, ENV_MIPS levels, half floats, which WebGL 2 filters without an
// extension). A scene's ambient cube is made on the CPU instead of by six render passes: 16² texels per face, each
// ambientTexel of the studio's irradiance texel at the same place (environment.ts studioIrradianceTexels,
// the cube the WebGPU pass reads) and the hemisphere, remade on the frames environment.ts updateAmbient marks. Cube faces
// are uploaded in cubeDirection's order and orientation, which are GL's too (+X −X +Y −Y +Z −Z, rows top to bottom).

import { fail } from '../../core/assert.ts';
import type { Gl } from '../../gpu/gl.ts';
import { toHalf, type GlTexture, type GpuMemory } from '../../gpu/resources.ts';
import { createGlTexture } from '../../gpu/resources-gl.ts';
import { createAmbientState, updateAmbient, type Ambient, type AmbientState } from '../environment.ts';
import { AMBIENT_GROUND, AMBIENT_SKY, AMBIENT_UP } from '../material-layout.ts';
import { buildEnvironmentData, cubeDirection, ENV_MIPS, ENV_SIZE, IRRADIANCE_SIZE, studioIrradianceTexels } from '../environment.ts';

/** The engine's studio environment on WebGL 2: the prefiltered cube and the sampler both cubes are read through. */
export interface GlStudio {
  readonly cube: GlTexture;
  /** Linear, mipmapped, clamped: environment.ts envSampler. */
  readonly sampler: WebGLSampler;
  /** The cube's last level (frame word exposure.z). */
  readonly maxMip: number;
}

/** Makes and fills the studio's cube (engine creation: CPU work, about as long as on WebGPU). */
export function createGlStudio(record: Gl, mem: GpuMemory): GlStudio {
  const gl = record.gl;
  const cube = createGlTexture(record, mem, {
    label: 'environment', width: ENV_SIZE, height: ENV_SIZE, internalFormat: gl.RGBA16F, bytesPerTexel: 8, levels: ENV_MIPS,
    target: gl.TEXTURE_CUBE_MAP,
  });
  const levels = buildEnvironmentData();
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  for (let level = 0; level < ENV_MIPS; level++) {
    const size = ENV_SIZE >> level, face = size * size * 4;
    for (let f = 0; f < 6; f++) {
      gl.texSubImage2D(gl.TEXTURE_CUBE_MAP_POSITIVE_X + f, level, 0, 0, size, size, gl.RGBA, gl.HALF_FLOAT, levels[level], f * face);
    }
  }
  gl.bindTexture(gl.TEXTURE_CUBE_MAP, null);
  const sampler = gl.createSampler() ?? fail('WebGL could not create the environment sampler (context lost?)');
  gl.samplerParameteri(sampler, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.samplerParameteri(sampler, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
  return { cube, sampler, maxMip: ENV_MIPS - 1 };
}

/** Face size of the ambient cube: the irradiance cube's, one texel each. */
const SIZE = IRRADIANCE_SIZE;
const TEXELS = SIZE * SIZE * 6;

/** A scene's ambient cube (ambient-pass.ts AmbientCube's state) and what it is filled from. */
export interface GlAmbientCube extends AmbientState {
  readonly texture: GlTexture;
  /** The cube's texels as uploaded (rgba16float). */
  readonly texels: Uint16Array;
}

/** A half float's value. */
function halfValue(h: number): number {
  const e = (h >> 10) & 0x1f, m = h & 0x3ff, s = h & 0x8000 ? -1 : 1;
  if (e === 0) return s * m * 2 ** -24;
  if (e === 31) return m ? NaN : s * Infinity;
  return s * (1 + m / 1024) * 2 ** (e - 15);
}

/** The studio's basis, computed once per page. */
let basis: Float32Array | null = null;

function ambientBasis(): Float32Array {
  return basis ??= ambientBasisOf(studioIrradianceTexels());
}

/**
 * Per texel: its unit direction and an environment's E/π there as the GPU reads it (`irradiance`: its 16² irradiance
 * cube's half floats, faces in cube order): what the ambient cube is filled from. The studio's, or a custom
 * environment's read back from its bake (gl/environment-bake.ts).
 */
export function ambientBasisOf(irradiance: Uint16Array): Float32Array {
  const out = new Float32Array(TEXELS * 6), d = new Float64Array(3);
  for (let face = 0, t = 0; face < 6; face++) {
    for (let y = 0; y < SIZE; y++) {
      for (let x = 0; x < SIZE; x++, t++) {
        cubeDirection(d, face, ((x + 0.5) / SIZE) * 2 - 1, ((y + 0.5) / SIZE) * 2 - 1);
        const o = t * 6;
        out[o] = d[0]; out[o + 1] = d[1]; out[o + 2] = d[2];
        out[o + 3] = halfValue(irradiance[t * 4]); out[o + 4] = halfValue(irradiance[t * 4 + 1]); out[o + 5] = halfValue(irradiance[t * 4 + 2]);
      }
    }
  }
  return out;
}

/** A scene's cube (12 288 B), in the scene's scope; made by the scene's first lit frame. */
export function createGlAmbientCube(record: Gl, mem: GpuMemory): GlAmbientCube {
  const gl = record.gl;
  const texture = createGlTexture(record, mem, {
    label: 'ambient', width: SIZE, height: SIZE, internalFormat: gl.RGBA16F, bytesPerTexel: 8, target: gl.TEXTURE_CUBE_MAP,
  });
  gl.bindTexture(gl.TEXTURE_CUBE_MAP, null);
  ambientBasis();
  return { ...createAmbientState(), texture, texels: new Uint16Array(TEXELS * 4) };
}

const texel = new Float32Array(3);

/**
 * The frame's check (ambient-pass.ts prepareAmbient): environment.ts updateAmbient, and on a frame it marks, the cube
 * filled and uploaded from the scene's environment's basis (the studio's by default; an environment never changes,
 * so its version is 0). Allocation-free but for updateAmbient's one report.
 */
export function prepareGlAmbient(
  gl: WebGL2RenderingContext, cube: GlAmbientCube, a: Ambient, envIntensity: number, report: (message: string) => void,
  environmentBasis: Float32Array | null = null,
): void {
  updateAmbient(cube, a, envIntensity, 0, report);
  if (!cube.dirty) return;
  const b = environmentBasis ?? ambientBasis(), out = cube.texels, data = cube.data, one = toHalf(1);
  for (let t = 0; t < TEXELS; t++) {
    const o = t * 6;
    ambientTexel(texel, 0, data, b[o], b[o + 1], b[o + 2], b[o + 3], b[o + 4], b[o + 5]);
    out[t * 4] = toHalf(texel[0]); out[t * 4 + 1] = toHalf(texel[1]); out[t * 4 + 2] = toHalf(texel[2]); out[t * 4 + 3] = one;
  }
  gl.bindTexture(gl.TEXTURE_CUBE_MAP, cube.texture.handle);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  for (let f = 0; f < 6; f++) {
    gl.texSubImage2D(gl.TEXTURE_CUBE_MAP_POSITIVE_X + f, 0, 0, 0, SIZE, SIZE, gl.RGBA, gl.HALF_FLOAT, out, f * SIZE * SIZE * 4);
  }
  gl.bindTexture(gl.TEXTURE_CUBE_MAP, null);
  cube.builds++;
}

/**
 * One texel of the ambient cube from its unit direction (dx, dy, dz) and the environment's E/π there (er, eg, eb), into
 * out[o..o+2]: shaders/ambient.wgsl.ts ambientTexel on `data` (AmbientState.data), in float32 steps as the GPU takes them.
 */
export function ambientTexel(
  out: Float32Array, o: number, data: Float32Array, dx: number, dy: number, dz: number, er: number, eg: number, eb: number,
): void {
  const fr = Math.fround;
  const w = fr(fr(0.5 * fr(fr(fr(dx * data[AMBIENT_UP]) + fr(dy * data[AMBIENT_UP + 1])) + fr(dz * data[AMBIENT_UP + 2]))) + 0.5);
  const e = data[AMBIENT_SKY + 3];
  out[o] = fr(fr(fr(er * e) + data[AMBIENT_GROUND]) + fr(fr(data[AMBIENT_SKY] - data[AMBIENT_GROUND]) * w));
  out[o + 1] = fr(fr(fr(eg * e) + data[AMBIENT_GROUND + 1]) + fr(fr(data[AMBIENT_SKY + 1] - data[AMBIENT_GROUND + 1]) * w));
  out[o + 2] = fr(fr(fr(eb * e) + data[AMBIENT_GROUND + 2]) + fr(fr(data[AMBIENT_SKY + 2] - data[AMBIENT_GROUND + 2]) * w));
}
