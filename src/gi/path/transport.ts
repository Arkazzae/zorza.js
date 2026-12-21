/**
 * The scene the path kernels trace: the GI meshes on the ray scene of zorzajs/gi/rays, with their lights, materials and
 * sky in uniform buffers. It takes the producer's mesh, light and sky descriptions and mutations.
 */
import { fail } from '../../core/assert.ts';
import { createBuffer } from '../../gpu/resources-webgpu.ts';
import { createMemory, releaseScope, type GpuMemory } from '../../gpu/resources.ts';
import { checkShader } from '../../gpu/pipeline-compile.ts';
import { DiffuseMesh, FLOAT32_LIMIT } from '../geometry.ts';
import { checkMeshes, MAX_LIGHTS, MAX_MESHES, newLight, readSky, writeLight, type Light } from '../producer.ts';
import { ProbeScene } from '../trace/probe.ts';
import { createRayHost, type GpuRays } from '../rays/host.ts';
import type { DiffuseGiLight, DiffuseGiOptions } from '../types.ts';
import { PathLightStruct, PathMaterialStruct, PathSceneStruct } from './records.ts';

/** The meshes, lights and sky of the diffuse producer (DiffuseGiOptions), which diffuseGiMeshes builds from content. */
export interface PathSceneDescription {
  readonly meshes: DiffuseGiOptions['meshes'];
  readonly lights?: DiffuseGiOptions['lights'];
  /** Linear radiance of a ray that leaves the scene: one RGB triplet or six (+X, −X, +Y, −Y, +Z, −Z). */
  readonly sky?: ArrayLike<number>;
}

/** Changes to a traced scene. Each takes what the producer setter of the same name takes. */
export interface PathSceneSetters {
  setMeshTransform(index: number, position: ArrayLike<number>, rotation?: ArrayLike<number>): void;
  setLight(index: number, light: DiffuseGiLight): void;
  setSky(radiance: ArrayLike<number>): void;
  setMeshEmission(index: number, emission: ArrayLike<number>): void;
}

export async function computePipeline(device: GPUDevice, key: string, code: string,
  layouts: readonly GPUBindGroupLayout[], entryPoint: string): Promise<GPUComputePipeline> {
  const module = device.createShaderModule({ label: key, code });
  await checkShader(module, key, code);
  return device.createComputePipelineAsync({
    label: key,
    layout: device.createPipelineLayout({ bindGroupLayouts: [...layouts] }),
    compute: { module, entryPoint },
  });
}

export function storageLayout(device: GPUDevice, label: string,
  types: readonly GPUBufferBindingType[]): GPUBindGroupLayout {
  return device.createBindGroupLayout({
    label, entries: types.map((type, binding) => ({ binding, visibility: GPUShaderStage.COMPUTE, buffer: { type } })),
  });
}

export function bindBuffers(device: GPUDevice, label: string, layout: GPUBindGroupLayout, buffers: readonly GPUBuffer[]): GPUBindGroup {
  return device.createBindGroup({ label, layout, entries: buffers.map((buffer, binding) => ({ binding, resource: { buffer } })) });
}

export class PathTransport implements PathSceneSetters {
  readonly device: GPUDevice;
  /** Owns every buffer of the transport and of the kernels built on it. */
  readonly memory: GpuMemory = createMemory();
  readonly meshes: DiffuseMesh[];
  readonly lights: Light[];
  readonly sky = new Float64Array(18);
  /** Counts changes: a kernel compares it to restart. */
  version = 0;
  rays!: GpuRays;
  layout!: GPUBindGroupLayout;
  bindGroup!: GPUBindGroup;
  readonly #probe: ProbeScene;
  readonly #nextSky = new Float64Array(18);
  readonly #sceneData = new ArrayBuffer(PathSceneStruct.size);
  readonly #lightData = new ArrayBuffer(MAX_LIGHTS * PathLightStruct.size);
  readonly #materialData = new ArrayBuffer(MAX_MESHES * PathMaterialStruct.size);
  readonly #lambert: boolean;
  readonly #bias: number;
  #buffers: GPUBuffer[] = [];
  #dirty = true;
  #destroyed = false;

  private constructor(device: GPUDevice, description: PathSceneDescription, lambert: boolean, bias: number) {
    this.device = device;
    checkMeshes(description.meshes);
    const inputs = description.lights ?? [];
    if (inputs.length > MAX_LIGHTS) fail('GI supports up to 32 lights');
    this.meshes = description.meshes.map(mesh => new DiffuseMesh(mesh));
    this.lights = inputs.map(input => {
      const light = newLight();
      writeLight(light, input);
      return light;
    });
    this.#setSkyValues(description.sky ?? [0, 0, 0]);
    this.#probe = new ProbeScene(this.meshes, description.meshes);
    if (!(bias > 0 && bias < FLOAT32_LIMIT)) fail('GI ray bias must be finite and positive');
    this.#lambert = lambert;
    this.#bias = bias;
  }

  static async create(device: GPUDevice, description: PathSceneDescription, options: { lambert?: boolean; bias?: number } = {}): Promise<PathTransport> {
    const transport = new PathTransport(device, description, options.lambert === true, options.bias ?? 1e-4);
    transport.rays = await createRayHost(device, transport.#probe.scene, {});
    const uniform = GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST;
    transport.#buffers = [transport.#sceneData, transport.#lightData, transport.#materialData]
      .map(data => createBuffer(device, transport.memory, 'path.scene', data.byteLength, uniform));
    transport.layout = storageLayout(device, 'path.scene', ['uniform', 'uniform', 'uniform']);
    transport.bindGroup = bindBuffers(device, 'path.scene', transport.layout, transport.#buffers);
    return transport;
  }

  /** Uploads what changed. Call it before submitting a kernel. */
  flush(): void {
    if (this.#destroyed) fail('The traced scene was destroyed');
    this.rays.update();
    if (!this.#dirty) return;
    this.#dirty = false;
    const scene = new Float32Array(this.#sceneData), sceneWords = new Uint32Array(this.#sceneData);
    for (let face = 0; face < 6; face++) {
      for (let c = 0; c < 3; c++) scene[face * 4 + c] = this.sky[face * 3 + c];
    }
    sceneWords[24] = this.lights.length;
    sceneWords[25] = this.#lambert ? 1 : 0;
    scene[26] = this.#bias;
    const floats = new Float32Array(this.#lightData), words = new Uint32Array(this.#lightData);
    this.lights.forEach((light, i) => {
      const o = i * PathLightStruct.size / 4;
      for (let k = 0; k < 3; k++) {
        floats[o + k] = light.vector[k];
        floats[o + 4 + k] = light.color[k];
        floats[o + 8 + k] = light.axis[k];
      }
      words[o + 3] = light.point ? 1 : 0;
      floats[o + 7] = light.intensity;
      floats[o + 11] = 1 / (light.range * light.range);
      floats[o + 12] = light.inner;
      floats[o + 13] = light.outer;
    });
    const material = new Float32Array(this.#materialData), materialWords = new Uint32Array(this.#materialData);
    this.meshes.forEach((mesh, i) => {
      const o = i * PathMaterialStruct.size / 4;
      for (let k = 0; k < 3; k++) {
        material[o + k] = mesh.albedo[k];
        material[o + 4 + k] = mesh.emission[k];
      }
      materialWords[o + 3] = mesh.doubleSided ? 1 : 0;
    });
    [this.#sceneData, this.#lightData, this.#materialData].forEach((data, i) => {
      this.device.queue.writeBuffer(this.#buffers[i], 0, data);
    });
  }

  setMeshTransform(index: number, position: ArrayLike<number>, rotation?: ArrayLike<number>): void {
    this.#mesh(index).setTransform(position, rotation);
    this.#probe.move(index);
    this.version++;
  }

  setLight(index: number, light: DiffuseGiLight): void {
    if (!Number.isInteger(index) || index < 0 || index >= this.lights.length) fail('GI light index is outside the scene');
    writeLight(this.lights[index], light);
    this.#changed();
  }

  setSky(radiance: ArrayLike<number>): void {
    this.#setSkyValues(radiance);
    this.#changed();
  }

  setMeshEmission(index: number, emission: ArrayLike<number>): void {
    const mesh = this.#mesh(index);
    if (emission.length !== 3) fail('GI emission must have three components');
    const red = emission[0], green = emission[1], blue = emission[2];
    if (!(red >= 0 && red < FLOAT32_LIMIT && green >= 0 && green < FLOAT32_LIMIT && blue >= 0 && blue < FLOAT32_LIMIT)) {
      fail('GI emission contains an invalid component');
    }
    mesh.emission[0] = red; mesh.emission[1] = green; mesh.emission[2] = blue;
    this.#changed();
  }

  destroy(): void {
    if (this.#destroyed) return;
    this.#destroyed = true;
    this.rays.destroy();
    releaseScope(this.memory);
  }

  #mesh(index: number): DiffuseMesh {
    if (!Number.isInteger(index) || index < 0 || index >= this.meshes.length) fail('GI mesh index is outside the scene');
    return this.meshes[index];
  }

  #setSkyValues(radiance: ArrayLike<number>): void {
    const count = readSky(this.#nextSky, radiance);
    for (let i = 0; i < 18; i++) this.sky[i] = this.#nextSky[i % count];
  }

  #changed(): void {
    this.#dirty = true;
    this.version++;
  }
}
