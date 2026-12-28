/**
 * The GPU route of bakeLightmaps: the same content, options and result, with the paths traced in compute, then texels
 * inside solids refilled, noise filtered within charts and seams blended.
 */
import { pathBakeWgsl } from '../../../shaders/path-bake.wgsl.ts';
import { createBuffer } from '../../gpu/resources-webgpu.ts';
import { diffuseGiMeshes, type DiffuseGiContentSource, type DiffuseGiContentStaticSource } from '../content.ts';
import {
  bakeSettings, dilate, lightmapAtlas, lightmapStatics, radianceBits, rasterizeReceiver,
  type LightmapBake, type LightmapBakeOptions,
} from '../lightmaps.ts';
import { createDiffuseGi } from '../producer.ts';
import { replayLight } from '../protocol.ts';
import { PathBakeStruct, PATH_WORKGROUP } from './bake-records.ts';
import { blendSeams, fillEmbedded, filterTile, findSeams, seamStep, type LightmapTile } from './lightmap-filter.ts';
import { bindBuffers, computePipeline, PathTransport, storageLayout } from './transport.ts';

export interface GpuLightmapBakeOptions extends LightmapBakeOptions {
  /** Filter noise within each chart. @default true */
  readonly denoise?: boolean;
  /** Blend the texels along seams, so both sides read alike. @default true */
  readonly blendSeams?: boolean;
  /**
   * Weigh every reflection by the (1 − (1 − V·H)^5) of the raster path and the path tracer. False leaves it out, as the
   * CPU bake does. @default true
   */
  readonly viewFresnel?: boolean;
}

export interface GpuLightmapBake<T extends DiffuseGiContentStaticSource> extends LightmapBake<T> {
  /**
   * The points compared across seams, and the largest difference between their two sides before and after blending, in
   * 8-bit steps of the neutral tone mapping of a white surface.
   */
  readonly seams: { readonly samples: number; readonly stepBefore: number; readonly stepAfter: number };
  /** Covered texels inside a solid, filled from their neighbours. */
  readonly embeddedTexels: number;
}

/**
 * Texels traced together, and paths and samples of one dispatch: bounds on the memory and time of one submission. A
 * chart of few texels has few paths for many samples, and one invocation traces its samples one after another.
 */
const CHUNK = 1 << 18, PATHS_PER_DISPATCH = 1 << 21, SAMPLES_PER_DISPATCH = 256;
/** A texel whose paths more often start on the back of a single-sided surface lies inside a solid. */
const INSIDE_SHARE = 0.25;

export async function bakeOnGpu<T extends DiffuseGiContentStaticSource>(device: GPUDevice,
  content: Omit<DiffuseGiContentSource, 'statics'> & { readonly statics: readonly T[] },
  options: GpuLightmapBakeOptions): Promise<GpuLightmapBake<T>> {
  const atlas = lightmapAtlas(content, options), { tile, pad, ids, width, pixels, atlasCount } = atlas;
  options.signal?.throwIfAborted();
  const sources = await diffuseGiMeshes(content, { clusterProxy: false });
  const settings = bakeSettings(options), { samples, bounces, seed } = settings;
  const lights = settings.lights.map(light => replayLight(light.raw));
  const probes = options.probes;
  const solver = probes && createDiffuseGi({ ...probes, sky: settings.hasSky ? settings.sky : undefined, meshes: sources,
    lights: bounces ? lights : [], bounces: Math.max(0, bounces - 1) });
  const transport = await PathTransport.create(device, { meshes: sources, lights, sky: settings.sky },
    { lambert: options.viewFresnel === false, bias: settings.bias });
  try {
    const layout = storageLayout(device, 'path.bake', ['uniform', 'read-only-storage', 'storage']);
    const pipeline = await computePipeline(device, 'path.bake', pathBakeWgsl(),
      [transport.rays.bindGroupLayout, transport.layout, layout], 'bake');
    const mem = transport.memory, capacity = Math.min(CHUNK, tile * tile);
    const uniform = createBuffer(device, mem, 'path.bake', PathBakeStruct.size, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    const texelBuffer = createBuffer(device, mem, 'path.texels', capacity * 32, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
    const sumBuffer = createBuffer(device, mem, 'path.texel-sums', capacity * 32,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC);
    const staging = createBuffer(device, mem, 'path.texel-read', capacity * 32, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
    const group = bindBuffers(device, 'path.bake', layout, [uniform, texelBuffer, sumBuffer]);

    const light = new Float32Array(pixels * 8 * atlasCount), filled = new Uint8Array(pixels * atlasCount);
    const statics = lightmapStatics(content.statics);
    const state: LightmapTile = {
      size: tile, coverage: new Uint16Array(tile * tile), positions: new Float32Array(tile * tile * 3),
      normals: new Float32Array(tile * tile * 3), light: new Float32Array(tile * tile * 6),
      variance: new Float32Array(tile * tile), embedded: new Uint8Array(tile * tile),
    };
    const texels = new Float32Array(tile * tile * 8), texelWords = new Uint32Array(texels.buffer);
    const where = new Int32Array(tile * tile);
    let coveredTexels = 0, embeddedTexels = 0;

    for (let slot = 0; slot < ids.length; slot++) {
      options.signal?.throwIfAborted();
      let count = 0;
      state.light.fill(0); state.variance.fill(0); state.embedded.fill(0);
      const { start, covered } = rasterizeReceiver(atlas, content, statics, slot, state.coverage, options.signal,
        (x, y, at, px, py, pz, nx, ny, nz) => {
          const i = y * tile + x, o = count * 8;
          state.positions.set([px, py, pz], i * 3);
          state.normals.set([nx, ny, nz], i * 3);
          texels.set([px, py, pz, 0, nx, ny, nz, 0], o);
          texelWords[o + 3] = at;
          where[count++] = i;
        });
      coveredTexels += covered;
      for (let first = 0; first < count; first += capacity) {
        const size = Math.min(capacity, count - first);
        device.queue.writeBuffer(texelBuffer, 0, texels.buffer, first * 32, size * 32);
        const step = Math.min(SAMPLES_PER_DISPATCH, Math.max(1, Math.floor(PATHS_PER_DISPATCH / size)));
        for (let sample = 0; sample < samples; sample += step) {
          options.signal?.throwIfAborted();
          device.queue.writeBuffer(uniform, 0, new Uint32Array([sample, Math.min(step, samples - sample), samples,
            bounces, seed, size, 0, 0]));
          transport.flush();
          const encoder = device.createCommandEncoder({ label: 'path.bake' });
          if (sample === 0) encoder.clearBuffer(sumBuffer);
          const pass = encoder.beginComputePass({ label: 'path.bake' });
          pass.setPipeline(pipeline);
          pass.setBindGroup(0, transport.rays.bindGroup);
          pass.setBindGroup(1, transport.bindGroup);
          pass.setBindGroup(2, group);
          pass.dispatchWorkgroups(Math.ceil(size / PATH_WORKGROUP));
          pass.end();
          if (sample + step >= samples) encoder.copyBufferToBuffer(sumBuffer, 0, staging, 0, size * 32);
          device.queue.submit([encoder.finish()]);
          await device.queue.onSubmittedWorkDone();
        }
        await staging.mapAsync(GPUMapMode.READ, 0, size * 32);
        const sums = new Float32Array(staging.getMappedRange(0, size * 32));
        for (let k = 0; k < size; k++) {
          const i = where[first + k], o = k * 8;
          let y = 0;
          for (let c = 0; c < 3; c++) {
            state.light[i * 6 + c] = sums[o + c] / samples;
            state.light[i * 6 + 3 + c] = sums[o + 4 + c] / samples;
            y += [0.2126, 0.7152, 0.0722][c] * (sums[o + c] + sums[o + 4 + c]) / samples;
          }
          state.variance[i] = samples > 1 ? Math.max(0, sums[o + 3] / samples - y * y) / (samples - 1) : 1;
          state.embedded[i] = sums[o + 7] > INSIDE_SHARE * samples ? 1 : 0;
        }
        staging.unmap();
      }
      embeddedTexels += fillEmbedded(state);
      if (options.denoise !== false) filterTile(state);
      const layer = Math.floor(start / (2 * pixels));
      for (let i = 0; i < tile * tile; i++) {
        if (!state.coverage[i]) continue;
        const at = start + Math.floor(i / tile) * width + i % tile;
        for (let l = 0; l < 2; l++) {
          const o = (at + l * pixels) * 4;
          for (let c = 0; c < 3; c++) light[o + c] = state.light[i * 6 + l * 3 + c];
          light[o + 3] = 1;
        }
      }
      dilate(light, state.coverage, tile, pad, start, width);
      const origin = start - layer * 2 * pixels + layer * pixels;
      for (let i = 0; i < tile * tile; i++) {
        if (state.coverage[i]) filled[origin + Math.floor(i / tile) * width + i % tile] = 1;
      }
      options.onProgress?.(slot + 1, ids.length);
    }
    options.signal?.throwIfAborted();
    const seams = findSeams(atlas, content, statics, filled);
    const stepBefore = seamStep(light, pixels, seams);
    if (options.blendSeams !== false) blendSeams(light, pixels, seams);
    const data = new Uint16Array(light.length);
    for (let i = 0; i < light.length; i++) data[i] = radianceBits(light[i]);
    const grid = solver?.bake();
    return {
      statics, lightmaps: { width, height: width, atlasCount, layersPerAtlas: 2, data }, grid, coveredTexels,
      paths: coveredTexels * samples, embeddedTexels,
      seams: { samples: seams.length, stepBefore, stepAfter: seamStep(light, pixels, seams) },
    };
  } finally {
    transport.destroy();
  }
}
