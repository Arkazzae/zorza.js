import { OPTICAL_BLOOM_DOWNSAMPLE } from './optical-reference.ts';
import { referenceBloomWgsl, referenceComposeWgsl, type OpticalDepthInput } from './optical-wgsl.ts';

export interface OpticalWebGpu {
  readonly output: GPUTexture;
  encode(encoder: GPUCommandEncoder, color: GPUTextureView, depth?: GPUTextureView): void;
  destroy(): void;
}

/** The caller submits the encoder and presents the linear result with its normal output pass. */
export async function createOpticalWebGpu(
  device: GPUDevice, width: number, height: number, bloom: boolean, depth?: OpticalDepthInput, flipY = false,
): Promise<OpticalWebGpu> {
  const label = 'S6 optics';
  const lowWidth = Math.ceil(width / OPTICAL_BLOOM_DOWNSAMPLE);
  const lowHeight = Math.ceil(height / OPTICAL_BLOOM_DOWNSAMPLE);
  const sampled = (binding: number, sampleType: GPUTextureSampleType): GPUBindGroupLayoutEntry =>
    ({ binding, visibility: GPUShaderStage.COMPUTE, texture: { sampleType } });
  const storage: GPUBindGroupLayoutEntry = {
    binding: 1, visibility: GPUShaderStage.COMPUTE, storageTexture: { format: 'rgba16float', access: 'write-only' },
  };
  const colorRead = sampled(0, 'unfilterable-float');
  const createLayout = (entries: GPUBindGroupLayoutEntry[]) => device.createBindGroupLayout({ label, entries });
  const composeEntries = [colorRead, storage];
  if (bloom) composeEntries.push(sampled(2, 'unfilterable-float'));
  if (depth) composeEntries.push(sampled(3, depth.mode.endsWith('-z') ? 'depth' : 'unfilterable-float'));
  const composeLayout = createLayout(composeEntries);
  const bloomLayout = bloom ? createLayout([colorRead, storage]) : null;
  const compile = (module: GPUShaderModule, entryPoint: string, bindLayout: GPUBindGroupLayout) => device.createComputePipelineAsync({
    label: `${label} ${entryPoint}`, layout: device.createPipelineLayout({ bindGroupLayouts: [bindLayout] }),
    compute: { module, entryPoint },
  });
  const composeModule = device.createShaderModule({ label, code: referenceComposeWgsl(height, bloom, depth, flipY) });
  const bloomModule = bloomLayout ? device.createShaderModule({ label, code: referenceBloomWgsl(height, flipY) }) : null;
  const [compose, bloomPipelines] = await Promise.all([
    compile(composeModule, 'compose', composeLayout),
    bloomModule && bloomLayout
      ? Promise.all(['downsample', 'horizontal', 'vertical'].map(entry => compile(bloomModule, entry, bloomLayout)))
      : Promise.resolve(null),
  ]);
  const texture = (w: number, h: number): GPUTexture => device.createTexture({
    label, size: [w, h], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
  });
  const output = device.createTexture({
    label, size: [width, height], format: 'rgba16float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
  });
  const outputView = output.createView();
  const workA = bloom ? texture(lowWidth, lowHeight) : null, workB = bloom ? texture(lowWidth, lowHeight) : null;
  const workAView = workA?.createView(), workBView = workB?.createView();
  const group = (layout: GPUBindGroupLayout, entries: GPUBindGroupEntry[]) => device.createBindGroup({ label, layout, entries });
  const views = (src: GPUTextureView, dst: GPUTextureView): GPUBindGroupEntry[] =>
    [{ binding: 0, resource: src }, { binding: 1, resource: dst }];
  const horizontal = bloomLayout && workAView && workBView ? group(bloomLayout, views(workAView, workBView)) : null;
  const vertical = bloomLayout && workAView && workBView ? group(bloomLayout, views(workBView, workAView)) : null;
  let colorSource: GPUTextureView | undefined, depthSource: GPUTextureView | undefined;
  let reduce: GPUBindGroup | null = null, mix: GPUBindGroup | null = null;
  let destroyed = false;
  const lowGroupsX = Math.ceil(lowWidth / 8), lowGroupsY = Math.ceil(lowHeight / 8);
  const groupsX = Math.ceil(width / 8), groupsY = Math.ceil(height / 8);
  const dispatch = (encoder: GPUCommandEncoder, pipeline: GPUComputePipeline, bindings: GPUBindGroup, x: number, y: number): void => {
    const pass = encoder.beginComputePass({ label: pipeline.label });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindings);
    pass.dispatchWorkgroups(x, y);
    pass.end();
  };
  return {
    output,
    encode(encoder, color, depthView) {
      if (destroyed) throw new Error('S6 optics is destroyed');
      if (depth && !depthView) throw new Error('S6 depth of field needs the adapter depth view');
      if (colorSource !== color || depthSource !== depthView) {
        const bindings = views(color, outputView);
        if (bloomLayout && workAView) {
          reduce = group(bloomLayout, views(color, workAView));
          bindings.push({ binding: 2, resource: workAView });
        }
        if (depth && depthView) bindings.push({ binding: 3, resource: depthView });
        mix = group(composeLayout, bindings);
        colorSource = color;
        depthSource = depthView;
      }
      if (bloomPipelines && reduce && horizontal && vertical) {
        dispatch(encoder, bloomPipelines[0], reduce, lowGroupsX, lowGroupsY);
        dispatch(encoder, bloomPipelines[1], horizontal, lowGroupsX, lowGroupsY);
        dispatch(encoder, bloomPipelines[2], vertical, lowGroupsX, lowGroupsY);
      }
      dispatch(encoder, compose, mix!, groupsX, groupsY);
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      output.destroy();
      workA?.destroy();
      workB?.destroy();
      colorSource = depthSource = undefined;
      reduce = mix = null;
    },
  };
}
