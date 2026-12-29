// The adapter of the upscaler comparison (plan 0.9.0): it gives the pinned reference (fetch.sh) the frames Zorza's
// temporal upscaler gets, from outside the engine. It watches the engine's own WebGPU calls by their labels: the views
// bound to 'upscale prepare' and 'upscale accumulate' are the frame's depth, velocity and colour, and the parameters
// written for them hold the raster size and the jitter. Before Zorza's compute pass it copies them into textures of the
// raster's size (the conversion, timed apart) and runs the reference; after Zorza's copy back it draws the reference's
// output over the scene colour, so both pictures go through the same post chain. No engine source is changed.
//
// Conventions converted: velocity is in raster pixels, current minus previous, y down (motionScale 1/size, the invalid
// mark becomes zero); depth is reverse-Z with an infinite far plane (reversedDepth, far set to a distance nothing
// reaches); jitter is the engine's own, handed to the reference with the sign its sample position uses.

/** The part of the reference's UpscalerCore this file uses. */
interface Core {
  settings: { sharpness: number };
  readonly output: GPUTexture;
  configure(config: Record<string, unknown>): void;
  prepare(): Promise<void>;
  beginFrame(): unknown;
  encode(encoder: GPUCommandEncoder, inputs: Record<string, unknown>, camera: Record<string, unknown>): void;
  resetHistory(): void;
  _jitter: unknown;
}

export interface Gpu {
  device: GPUDevice | null;
  /** 'ours' keeps the engine's picture; 'reference' replaces it and skips the engine's compute. */
  mode: 'ours' | 'reference';
  /** Nanoseconds of the timed passes, one entry per frame: the resolver's own, and the conversion. */
  times: number[];
  /** The pass that writes the upscaled picture into the scene colour: the engine's copy, or the reference's. */
  copyTimes: number[];
  conversionTimes: number[];
  /**
   * Bytes each side makes: textures and buffers of the engine's upscaler and of the reference, their outputs
   * included; the velocity target the engine draws for both; the reference's exact-size copies of its inputs.
   */
  bytes: { zorza: number; zorzaVelocity: number; reference: number; conversion: number };
  errors: string[];
  core: Core | null;
}

const TEXEL: Record<string, number> = {
  r8unorm: 1, r16float: 2, rg8unorm: 2, r32float: 4, r32uint: 4, rg16float: 4, rgba8unorm: 4, rg11b10ufloat: 4,
  depth32float: 4, rg32float: 8, rgba16float: 8, rgba32uint: 16, rgba32float: 16,
};

function textureBytes(d: GPUTextureDescriptor): number {
  const s = d.size as number[] | { width: number; height?: number };
  const [w, h] = Array.isArray(s) ? [s[0], s[1] ?? 1] : [s.width, s.height ?? 1];
  const texel = TEXEL[d.format];
  if (texel === undefined) throw new Error(`upscaler comparison: no size known for ${d.format}`);
  let total = 0;
  for (let level = 0; level < (d.mipLevelCount ?? 1); level++) total += Math.max(1, w >> level) * Math.max(1, h >> level) * texel;
  return total * (d.sampleCount ?? 1);
}

const CONVERT = /* wgsl */ `
@group(0) @binding(0) var colorIn: texture_2d<f32>;
@group(0) @binding(1) var velocityIn: texture_2d<f32>;
@group(0) @binding(2) var colorOut: texture_storage_2d<rgba16float, write>;
@group(0) @binding(3) var velocityOut: texture_storage_2d<rgba16float, write>;
@compute @workgroup_size(8, 8) fn cs(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(colorOut);
  if (id.x >= size.x || id.y >= size.y) { return; }
  textureStore(colorOut, id.xy, textureLoad(colorIn, id.xy, 0));
  let v = textureLoad(velocityIn, id.xy, 0).xy;
  textureStore(velocityOut, id.xy, vec4f(select(v, vec2f(0.0), v.x > 1.0e4), 0.0, 0.0));
}`;
const FULLSCREEN = /* wgsl */ `
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return vec4f(f32((i << 1u) & 2u) * 2.0 - 1.0, f32(i & 2u) * 2.0 - 1.0, 0.0, 1.0);
}`;
const DEPTH = `${FULLSCREEN}
@group(0) @binding(0) var depthIn: texture_depth_2d;
@fragment fn fs(@builtin(position) p: vec4f) -> @builtin(frag_depth) f32 { return textureLoad(depthIn, vec2i(p.xy), 0); }`;
const COPY = `${FULLSCREEN}
@group(0) @binding(0) var source: texture_2d<f32>;
// Rounded to the mantissas of rg11b10ufloat as the engine's own copy does (shaders/taa-velocity.wgsl.ts): a store that
// cuts the low bits instead darkens the picture.
fn roundMantissa(x: f32, drop: u32) -> f32 {
  let b = bitcast<u32>(max(x, 0.0));
  return bitcast<f32>((b + (1u << (drop - 1u))) & ~((1u << drop) - 1u));
}
@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
  let c = textureLoad(source, vec2i(p.xy), 0);
  return vec4f(roundMantissa(c.r, 17u), roundMantissa(c.g, 17u), roundMantissa(c.b, 18u), c.a);
}`;

interface Frame {
  params: GPUBuffer;
  data: Float32Array;
  depth: GPUTextureView | null;
  velocity: GPUTextureView | null;
  color: GPUTextureView | null;
}

/**
 * Wraps the page's WebGPU objects; call before createEngine. `near` answers the camera's near plane, `bundle` is the
 * URL of the reference's bundled core.
 */
export async function install(bundle: string, near: () => number): Promise<Gpu> {
  const { UpscalerCore } = await import(bundle) as { UpscalerCore: new (options: Record<string, unknown>) => Core };
  const gpu: Gpu = {
    device: null, mode: 'ours', times: [], copyTimes: [], conversionTimes: [], errors: [], core: null,
    bytes: { zorza: 0, zorzaVelocity: 0, reference: 0, conversion: 0 },
  };
  const request = GPUAdapter.prototype.requestDevice;
  GPUAdapter.prototype.requestDevice = async function (this: GPUAdapter, d: GPUDeviceDescriptor = {}) {
    const features = new Set(d.requiredFeatures);
    if (this.features.has('timestamp-query')) features.add('timestamp-query');
    const device = await request.call(this, { ...d, requiredFeatures: [...features] });
    wrap(gpu, device, new UpscalerCore({ device, motionScale: [0, 0] }), near);
    return device;
  };
  return gpu;
}

function wrap(gpu: Gpu, device: GPUDevice, first: Core, near: () => number): void {
  gpu.device = device;
  device.addEventListener('uncapturederror', (e) => gpu.errors.push((e as GPUUncapturedErrorEvent).error.message.slice(0, 300)));
  const createTexture = device.createTexture.bind(device);
  const createBuffer = device.createBuffer.bind(device);
  const createBindGroup = device.createBindGroup.bind(device);
  const writeBuffer = device.queue.writeBuffer.bind(device.queue);
  let inReference = false, sceneFormat: GPUTextureFormat = 'rgba16float';
  device.createTexture = (d) => {
    const label = d.label ?? '';
    if (inReference) gpu.bytes.reference += textureBytes(d);
    else if (label === 'upscale velocity') gpu.bytes.zorzaVelocity += textureBytes(d);
    else if (label.startsWith('upscale ') && label !== 'upscale probe') gpu.bytes.zorza += textureBytes(d);
    if (label === 'scene colour') sceneFormat = d.format;
    return createTexture(d);
  };
  device.createBuffer = (d) => {
    if (inReference) gpu.bytes.reference += d.size;
    else if (d.label?.startsWith('upscale ')) gpu.bytes.zorza += d.size;
    return createBuffer(d);
  };
  const frame: Frame = { params: null as unknown as GPUBuffer, data: new Float32Array(16), depth: null, velocity: null, color: null };
  device.createBindGroup = (d) => {
    const entries = [...d.entries];
    const at = (binding: number): GPUBindingResource | undefined => entries.find((e) => e.binding === binding)?.resource;
    if (d.label === 'upscale prepare') {
      frame.params = (at(0) as GPUBufferBinding).buffer;
      frame.depth = at(1) as GPUTextureView; frame.velocity = at(2) as GPUTextureView;
    } else if (d.label === 'upscale accumulate') frame.color = at(1) as GPUTextureView;
    return createBindGroup(d);
  };
  device.queue.writeBuffer = (buffer, offset, data, dataOffset, size) => {
    // The raster and output sizes, last frame's, and this frame's jitter: the first twelve floats.
    if (buffer === frame.params) frame.data.set(new Float32Array(data as ArrayBuffer, 0, 12));
    writeBuffer(buffer, offset, data, dataOffset, size);
  };

  // The reference and its exact-size inputs, made once the raster's size is known.
  let core = first, sized = '', ready = false;
  let color: GPUTexture, velocity: GPUTexture, depth: GPUTexture;
  const jitter = { current: [0, 0], previous: [0, 0], phaseCount: 32, phaseIndex: 0, advance() {}, retreat() {}, reset() {}, setRatio() {} };
  const convert = device.createComputePipeline({ layout: 'auto', compute: { module: device.createShaderModule({ code: CONVERT }), entryPoint: 'cs' } });
  const fullscreen = (code: string, target: GPUTextureFormat | null): GPURenderPipeline => {
    const module = device.createShaderModule({ code });
    return device.createRenderPipeline({
      layout: 'auto', vertex: { module, entryPoint: 'vs' },
      fragment: { module, entryPoint: 'fs', targets: target === null ? [] : [{ format: target }] },
      ...(target === null ? { depthStencil: { format: 'depth32float' as const, depthWriteEnabled: true, depthCompare: 'always' as const } } : {}),
    });
  };
  const depthCopy = fullscreen(DEPTH, null);
  let back: GPURenderPipeline | null = null;

  const configure = async (rw: number, rh: number, ow: number, oh: number): Promise<void> => {
    const Core = first.constructor as new (options: Record<string, unknown>) => Core;
    inReference = true;
    core = new Core({ device, motionScale: [1 / rw, 1 / rh] });
    core.settings.sharpness = 0;
    core.configure({ displayWidth: ow, displayHeight: oh, renderWidth: rw, renderHeight: rh, path: 'temporal' });
    inReference = false;
    await core.prepare();
    core._jitter = jitter;
    const make = (format: GPUTextureFormat, usage: number): GPUTexture => {
      const d: GPUTextureDescriptor = { size: [rw, rh], format, usage };
      gpu.bytes.conversion += textureBytes(d);
      return createTexture(d);
    };
    color = make('rgba16float', GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING);
    velocity = make('rgba16float', GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING);
    depth = make('depth32float', GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING);
    gpu.core = core;
    ready = true;
  };

  // Timestamps: two queries a pass, resolved and read after the frame.
  const timed = device.features.has('timestamp-query');
  const queries = timed ? device.createQuerySet({ type: 'timestamp', count: 64 }) : null;
  const resolved = createBuffer({ size: 512, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
  const read = createBuffer({ size: 512, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  let used = 0, conversionSlots: number[] = [], resolverSlots: number[] = [], copySlots: number[] = [], busy = false;
  const stamp = (slots: number[]): GPUComputePassTimestampWrites | undefined => {
    if (queries === null || busy || used + 2 > 64) return undefined;
    slots.push(used);
    used += 2;
    return { querySet: queries, beginningOfPassWriteIndex: used - 2, endOfPassWriteIndex: used - 1 };
  };

  const createEncoder = device.createCommandEncoder.bind(device);
  device.createCommandEncoder = (d) => {
    const encoder = createEncoder(d);
    const compute = encoder.beginComputePass.bind(encoder), render = encoder.beginRenderPass.bind(encoder);
    encoder.beginRenderPass = (desc) => {
      if (desc.label !== 'upscale copy') return render(desc);
      // The engine's copy is timed when its picture is the one shown; with the reference's, the pass that draws it is.
      const pass = render(gpu.mode === 'ours' ? { ...desc, timestampWrites: stamp(copySlots) } : desc);
      const end = pass.end.bind(pass);
      pass.end = () => {
        end();
        if (gpu.mode === 'reference' && ready) {
          back ??= fullscreen(COPY, sceneFormat);
          const target = [...desc.colorAttachments][0]!;
          const over = render({ colorAttachments: [target], timestampWrites: stamp(copySlots) });
          over.setPipeline(back);
          over.setBindGroup(0, createBindGroup({ layout: back.getBindGroupLayout(0), entries: [{ binding: 0, resource: core.output.createView() }] }));
          over.draw(3);
          over.end();
        }
        if (queries === null || busy || used === 0) return;
        encoder.resolveQuerySet(queries, 0, used, resolved, 0);
        encoder.copyBufferToBuffer(resolved, 0, read, 0, used * 8);
        const resolver = resolverSlots, conversion = conversionSlots, copies = copySlots;
        busy = true;
        // Mapped after the engine has submitted this encoder.
        queueMicrotask(() => {
          read.mapAsync(GPUMapMode.READ).then(() => {
            const t = new BigUint64Array(read.getMappedRange().slice(0));
            const sum = (slots: number[]): number => slots.reduce((s, i) => s + Number(t[i + 1] - t[i]), 0);
            gpu.times.push(sum(resolver));
            if (copies.length > 0) gpu.copyTimes.push(sum(copies));
            if (conversion.length > 0) gpu.conversionTimes.push(sum(conversion));
            read.unmap();
            used = 0; resolverSlots = []; conversionSlots = []; copySlots = []; busy = false;
          }, (error: unknown) => {
            // The engine of a finished run destroys its device with a read still pending.
            if (!(error instanceof DOMException && error.name === 'AbortError')) gpu.errors.push(String(error));
          });
        });
      };
      return pass;
    };
    encoder.beginComputePass = (desc) => {
      if (desc?.label !== 'upscale prepare and accumulate') return compute(desc);
      if (gpu.mode === 'ours') return compute({ ...desc, timestampWrites: stamp(resolverSlots) });
      const [rw, rh, ow, oh] = frame.data;
      const size = `${rw} ${rh} ${ow} ${oh}`;
      // The first frame's parameters are written before the bind group that names their buffer: nothing is known yet.
      if (rw > 0 && size !== sized) {
        sized = size; ready = false;
        configure(rw, rh, ow, oh).catch((error: unknown) => gpu.errors.push(String(error)));
      }
      if (ready) {
        const copy = compute({ timestampWrites: stamp(conversionSlots) });
        copy.setPipeline(convert);
        copy.setBindGroup(0, createBindGroup({ layout: convert.getBindGroupLayout(0), entries: [
          { binding: 0, resource: frame.color! }, { binding: 1, resource: frame.velocity! },
          { binding: 2, resource: color.createView() }, { binding: 3, resource: velocity.createView() },
        ] }));
        copy.dispatchWorkgroups(Math.ceil(rw / 8), Math.ceil(rh / 8));
        copy.end();
        const z = render({ colorAttachments: [], depthStencilAttachment: { view: depth.createView(), depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: 0 } });
        z.setPipeline(depthCopy);
        z.setBindGroup(0, createBindGroup({ layout: depthCopy.getBindGroupLayout(0), entries: [{ binding: 0, resource: frame.depth! }] }));
        z.draw(3);
        z.end();
        // The engine's sample for texel i is at i + 0.5 - its jitter; the reference's is at i + 0.5 + its own.
        jitter.previous = jitter.current;
        jitter.current = [-frame.data[8], -frame.data[9]];
        const mine = encoder.beginComputePass;
        encoder.beginComputePass = (inner) => compute({ ...inner, timestampWrites: stamp(resolverSlots) });
        inReference = true;
        core.beginFrame();
        core.encode(encoder, { color, depth, velocity, deltaTime: 1 / 60 }, { near: near(), far: 1e6, perspective: true, reversedDepth: true });
        inReference = false;
        encoder.beginComputePass = mine;
      }
      // The engine's own dispatches are left out: its pass runs empty, so the two never share the timing.
      const pass = compute({ ...desc, timestampWrites: undefined });
      pass.dispatchWorkgroups = () => {};
      return pass;
    };
    return encoder;
  };
}
