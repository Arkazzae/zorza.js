interface TextureBlock {
  width: number;
  height: number;
  bytes: number;
}

type CountedTexture = Pick<GPUTexture, 'format' | 'dimension' | 'width' | 'height' | 'depthOrArrayLayers' | 'mipLevelCount' | 'sampleCount'>;

const packedTexelBytes: Partial<Record<GPUTextureFormat, number>> = {
  'bgra8unorm': 4,
  'bgra8unorm-srgb': 4,
  'rgb9e5ufloat': 4,
  'rgb10a2uint': 4,
  'rgb10a2unorm': 4,
  'rg11b10ufloat': 4,
  'stencil8': 1,
  'depth16unorm': 2,
  'depth24plus': 4,
  'depth24plus-stencil8': 4,
  'depth32float': 4,
  'depth32float-stencil8': 5,
};

/** Logical sizes. Drivers can choose different allocation layouts for depth and stencil. */
function textureBlock(format: GPUTextureFormat): TextureBlock | null {
  const packed = packedTexelBytes[format];
  if (packed !== undefined) return { width: 1, height: 1, bytes: packed };

  const channels = /^(r|rg|rgba)(8|16|32)(?:unorm|snorm|uint|sint|float)(?:-srgb)?$/.exec(format);
  if (channels) return { width: 1, height: 1, bytes: channels[1].length * Number(channels[2]) / 8 };
  if (/^bc(?:[1-5]|6h|7)-/.test(format) || /^(etc2|eac)-/.test(format)) {
    const eightBytes = /^(bc[14]-|etc2-rgb8(?:a1)?-|eac-r11-)/.test(format);
    return { width: 4, height: 4, bytes: eightBytes ? 8 : 16 };
  }
  const astc = /^astc-(\d+)x(\d+)-/.exec(format);
  return astc ? { width: Number(astc[1]), height: Number(astc[2]), bytes: 16 } : null;
}

function rowBytes(width: number, block: TextureBlock): number {
  return Math.ceil(width / block.width) * block.bytes;
}

/** Includes every mip and sample. Array layers stay fixed, and volume depth mips with width and height. */
export function textureLogicalBytes(texture: CountedTexture): number | null {
  const block = textureBlock(texture.format);
  if (!block) return null;
  let { width, height, depthOrArrayLayers: layers } = texture;
  let bytes = 0;
  for (let mip = 0; mip < texture.mipLevelCount; mip++) {
    bytes += rowBytes(width, block) * Math.ceil(height / block.height) * layers;
    width = Math.max(1, Math.floor(width / 2));
    height = Math.max(1, Math.floor(height / 2));
    if (texture.dimension === '3d') layers = Math.max(1, Math.floor(layers / 2));
  }
  return bytes * texture.sampleCount;
}

/** writeBuffer offset and size use source elements for typed arrays and bytes for other sources. */
export function bufferUploadBytes(data: ArrayBufferLike | ArrayBufferView, offset = 0, size?: number): number {
  const elementBytes = ArrayBuffer.isView(data) && 'BYTES_PER_ELEMENT' in data ? Number(data.BYTES_PER_ELEMENT) : 1;
  const available = data.byteLength - offset * elementBytes;
  const requested = size === undefined ? available : size * elementBytes;
  return requested >= 0 && requested <= available ? requested : 0;
}

/** Source byte span consumed by writeTexture, including padding between copied rows/images. */
export function textureUploadBytes(
  format: GPUTextureFormat,
  extent: GPUExtent3DDict,
  layout: Pick<GPUTexelCopyBufferLayout, 'bytesPerRow' | 'rowsPerImage'>,
): number | null {
  const block = textureBlock(format);
  if (!block) return null;
  const { width, height = 1, depthOrArrayLayers: depth = 1 } = extent;
  if (width === 0 || height === 0 || depth === 0) return 0;
  const rows = Math.ceil(height / block.height);
  const lastRow = rowBytes(width, block);
  const stride = layout.bytesPerRow ?? lastRow;
  const image = (layout.rowsPerImage ?? rows) * stride;
  return (depth - 1) * image + (rows - 1) * stride + lastRow;
}

interface LiveResource {
  device: WeakRef<GPUDevice>;
  kind: 'buffer' | 'texture';
  bytes: number | null;
  format?: GPUTextureFormat;
  references: WeakRef<object>[];
}

export interface ResourceCensus {
  gpuBytes: number | null;
  bufferBytes: number;
  textureBytes: number;
  buffers: number;
  textures: number;
  unknownFormats: string[];
}

/** Install only in a dedicated census page, before any adapter creates its device. */
export function trackGpuResources(): () => ResourceCensus | null {
  const live = new Set<LiveResource>();
  const byObject = new WeakMap<object, LiveResource>();
  const bindGroupResources = new WeakMap<GPUBindGroup, Set<LiveResource>>();
  const bundleResources = new WeakMap<GPURenderBundleEncoder, Set<LiveResource>>();
  let hasDevice = false;
  const requestDevice = GPUAdapter.prototype.requestDevice;
  GPUAdapter.prototype.requestDevice = async function (this: GPUAdapter, desc?: GPUDeviceDescriptor) {
    const device = await requestDevice.call(this, desc);
    hasDevice = true;
    return device;
  };
  const remember = (object: GPUBuffer | GPUTexture, device: GPUDevice, kind: LiveResource['kind'], bytes: number | null, format?: GPUTextureFormat): void => {
    const record = { device: new WeakRef(device), kind, bytes, format, references: [new WeakRef(object)] };
    live.add(record);
    byObject.set(object, record);
  };
  const forget = (object: GPUBuffer | GPUTexture): void => {
    const record = byObject.get(object);
    if (record) live.delete(record);
  };

  const createBuffer = GPUDevice.prototype.createBuffer;
  GPUDevice.prototype.createBuffer = function (this: GPUDevice, desc: GPUBufferDescriptor) {
    const buffer = createBuffer.call(this, desc);
    remember(buffer, this, 'buffer', buffer.size);
    return buffer;
  };
  const createTexture = GPUDevice.prototype.createTexture;
  GPUDevice.prototype.createTexture = function (this: GPUDevice, desc: GPUTextureDescriptor) {
    const texture = createTexture.call(this, desc);
    remember(texture, this, 'texture', textureLogicalBytes(texture), texture.format);
    return texture;
  };

  const createView = GPUTexture.prototype.createView;
  GPUTexture.prototype.createView = function (this: GPUTexture, desc?: GPUTextureViewDescriptor) {
    const view = createView.call(this, desc);
    const parent = byObject.get(this);
    if (parent) {
      byObject.set(view, parent);
      parent.references.push(new WeakRef(view));
    }
    return view;
  };
  const createBindGroup = GPUDevice.prototype.createBindGroup;
  GPUDevice.prototype.createBindGroup = function (this: GPUDevice, desc: GPUBindGroupDescriptor) {
    const entries: GPUBindGroupEntry[] = Array.isArray(desc.entries) ? desc.entries : [...desc.entries];
    const group = createBindGroup.call(this, entries === desc.entries ? desc : { ...desc, entries });
    const retained = new Set<LiveResource>();
    for (const { resource } of entries) {
      const object = 'buffer' in resource ? resource.buffer : resource;
      const parent = byObject.get(object);
      if (parent) retained.add(parent);
    }
    for (const parent of retained) parent.references.push(new WeakRef(group));
    bindGroupResources.set(group, retained);
    return group;
  };
  const retainInBundle = (encoder: GPURenderBundleEncoder, resources: Iterable<LiveResource>): void => {
    let parents = bundleResources.get(encoder);
    if (!parents) {
      parents = new Set();
      bundleResources.set(encoder, parents);
    }
    for (const resource of resources) parents.add(resource);
  };
  const retainBuffer = (encoder: GPURenderBundleEncoder, buffer: GPUBuffer | null): void => {
    const parent = buffer ? byObject.get(buffer) : undefined;
    if (parent) retainInBundle(encoder, [parent]);
  };
  const bundleEncoder = GPURenderBundleEncoder.prototype;
  const setGroup = bundleEncoder.setBindGroup;
  bundleEncoder.setBindGroup = function (this: GPURenderBundleEncoder, index: number, group: GPUBindGroup | null, ...offsets: unknown[]) {
    Reflect.apply(setGroup, this, [index, group, ...offsets]);
    const parents = group ? bindGroupResources.get(group) : undefined;
    if (parents) retainInBundle(this, parents);
  };
  const setVertexBuffer = bundleEncoder.setVertexBuffer;
  bundleEncoder.setVertexBuffer = function (this: GPURenderBundleEncoder, slot: number, buffer: GPUBuffer | null, offset?: number, size?: number) {
    setVertexBuffer.call(this, slot, buffer, offset, size);
    retainBuffer(this, buffer);
  };
  const setIndexBuffer = bundleEncoder.setIndexBuffer;
  bundleEncoder.setIndexBuffer = function (this: GPURenderBundleEncoder, buffer: GPUBuffer, format: GPUIndexFormat, offset?: number, size?: number) {
    setIndexBuffer.call(this, buffer, format, offset, size);
    retainBuffer(this, buffer);
  };
  for (const method of ['drawIndirect', 'drawIndexedIndirect'] as const) {
    const draw = bundleEncoder[method];
    bundleEncoder[method] = function (this: GPURenderBundleEncoder, buffer: GPUBuffer, offset: number) {
      draw.call(this, buffer, offset);
      retainBuffer(this, buffer);
    };
  }
  const finishBundle = bundleEncoder.finish;
  bundleEncoder.finish = function (this: GPURenderBundleEncoder, desc?: GPURenderBundleDescriptor) {
    const bundle = finishBundle.call(this, desc);
    for (const resource of bundleResources.get(this) ?? []) resource.references.push(new WeakRef(bundle));
    return bundle;
  };

  const destroyBuffer = GPUBuffer.prototype.destroy;
  GPUBuffer.prototype.destroy = function (this: GPUBuffer) { destroyBuffer.call(this); forget(this); };
  const destroyTexture = GPUTexture.prototype.destroy;
  GPUTexture.prototype.destroy = function (this: GPUTexture) { destroyTexture.call(this); forget(this); };
  const destroyDevice = GPUDevice.prototype.destroy;
  GPUDevice.prototype.destroy = function (this: GPUDevice) {
    destroyDevice.call(this);
    for (const record of live) if (record.device.deref() === this) live.delete(record);
  };

  return () => {
    if (!hasDevice) return null;
    let buffers = 0, textures = 0, bufferBytes = 0, textureBytes = 0;
    const unknownFormats = new Set<string>();
    for (const record of live) {
      record.references = record.references.filter(ref => ref.deref() !== undefined);
      if (!record.references.length) { live.delete(record); continue; }
      if (record.kind === 'buffer') {
        buffers++;
        bufferBytes += record.bytes ?? 0;
      } else {
        textures++;
        if (record.bytes === null) unknownFormats.add(record.format ?? '(unknown)');
        else textureBytes += record.bytes;
      }
    }
    return {
      buffers, textures, bufferBytes, textureBytes,
      gpuBytes: unknownFormats.size === 0 ? bufferBytes + textureBytes : null,
      unknownFormats: [...unknownFormats].sort(),
    };
  };
}

interface FrameCensus {
  frame: number;
  renderPasses: number;
  computePasses: number;
  directDraws: number;
  bundleExecutions: number;
  bundledDraws: number;
  uploadBytes: number;
}

interface UploadCensus {
  writeBuffer: number;
  writeTexture: number;
  mappedBuffer: number;
  externalImage: number;
}

const drawMethods = ['draw', 'drawIndexed', 'drawIndirect', 'drawIndexedIndirect'] as const;
type DrawEncoder = Pick<GPURenderPassEncoder, typeof drawMethods[number]>;

function countDraws<T extends DrawEncoder>(prototype: T, count: (encoder: T) => void): void {
  for (const method of drawMethods) {
    const draw = prototype[method];
    prototype[method] = function (this: T, ...args: unknown[]) {
      Reflect.apply(draw, this, args);
      count(this);
    };
  }
}

function extentObject(size: GPUExtent3DDict | Iterable<number>): GPUExtent3DDict {
  if ('width' in size) return size;
  const [width, height, depthOrArrayLayers] = size;
  return { width, height, depthOrArrayLayers };
}

/** Counts WebGPU work submitted by the adapter while the dedicated page advances frames. */
export function trackGpuWork() {
  const uploads: UploadCensus = { writeBuffer: 0, writeTexture: 0, mappedBuffer: 0, externalImage: 0 };
  let frame: FrameCensus | null = null;
  let lastFrame: FrameCensus | null = null;
  const uploaded = (source: keyof UploadCensus, bytes: number | null): void => {
    if (bytes === null) return;
    uploads[source] += bytes;
    if (frame) frame.uploadBytes += bytes;
  };

  const renderPass = GPUCommandEncoder.prototype.beginRenderPass;
  GPUCommandEncoder.prototype.beginRenderPass = function (this: GPUCommandEncoder, desc: GPURenderPassDescriptor) {
    const pass = renderPass.call(this, desc);
    if (frame) frame.renderPasses++;
    return pass;
  };
  const computePass = GPUCommandEncoder.prototype.beginComputePass;
  GPUCommandEncoder.prototype.beginComputePass = function (this: GPUCommandEncoder, desc?: GPUComputePassDescriptor) {
    const pass = computePass.call(this, desc);
    if (frame) frame.computePasses++;
    return pass;
  };
  countDraws(GPURenderPassEncoder.prototype, () => { if (frame) frame.directDraws++; });

  const bundleBuilds = new WeakMap<GPURenderBundleEncoder, number>();
  const bundleDraws = new WeakMap<GPURenderBundle, number>();
  countDraws(GPURenderBundleEncoder.prototype, encoder => {
    bundleBuilds.set(encoder, (bundleBuilds.get(encoder) ?? 0) + 1);
  });
  const finishBundle = GPURenderBundleEncoder.prototype.finish;
  GPURenderBundleEncoder.prototype.finish = function (this: GPURenderBundleEncoder, desc?: GPURenderBundleDescriptor) {
    const bundle = finishBundle.call(this, desc);
    bundleDraws.set(bundle, bundleBuilds.get(this) ?? 0);
    return bundle;
  };
  const executeBundles = GPURenderPassEncoder.prototype.executeBundles;
  GPURenderPassEncoder.prototype.executeBundles = function (this: GPURenderPassEncoder, bundles: Iterable<GPURenderBundle>) {
    if (!frame) return executeBundles.call(this, bundles);
    const list: GPURenderBundle[] = Array.isArray(bundles) ? bundles : [...bundles];
    executeBundles.call(this, list);
    frame.bundleExecutions += list.length;
    for (const bundle of list) frame.bundledDraws += bundleDraws.get(bundle) ?? 0;
  };

  const writeBuffer = GPUQueue.prototype.writeBuffer;
  GPUQueue.prototype.writeBuffer = function (buffer, destinationOffset, data, sourceOffset, size) {
    writeBuffer.call(this, buffer, destinationOffset, data, sourceOffset, size);
    uploaded('writeBuffer', bufferUploadBytes(data, sourceOffset, size));
  };
  const writeTexture = GPUQueue.prototype.writeTexture;
  GPUQueue.prototype.writeTexture = function (destination, data, layout, size) {
    const extent = extentObject(size);
    writeTexture.call(this, destination, data, layout, [extent.width, extent.height ?? 1, extent.depthOrArrayLayers ?? 1]);
    uploaded('writeTexture', textureUploadBytes(destination.texture.format, extent, layout));
  };
  const copyExternalImage = GPUQueue.prototype.copyExternalImageToTexture;
  if (typeof copyExternalImage === 'function') {
    GPUQueue.prototype.copyExternalImageToTexture = function (source, destination, size) {
      const extent = extentObject(size);
      copyExternalImage.call(this, source, destination, [extent.width, extent.height ?? 1, extent.depthOrArrayLayers ?? 1]);
      uploaded('externalImage', textureUploadBytes(destination.texture.format, extent, {}));
    };
  }

  const writing = new WeakMap<GPUBuffer, number>();
  const createBuffer = GPUDevice.prototype.createBuffer;
  GPUDevice.prototype.createBuffer = function (this: GPUDevice, desc: GPUBufferDescriptor) {
    const buffer = createBuffer.call(this, desc);
    if (desc.mappedAtCreation) writing.set(buffer, 0);
    return buffer;
  };
  const mapAsync = GPUBuffer.prototype.mapAsync;
  GPUBuffer.prototype.mapAsync = async function (this: GPUBuffer, mode: GPUMapModeFlags, offset?: number, size?: number) {
    await mapAsync.call(this, mode, offset, size);
    if (mode === GPUMapMode.WRITE) writing.set(this, 0);
  };
  const getMappedRange = GPUBuffer.prototype.getMappedRange;
  GPUBuffer.prototype.getMappedRange = function (this: GPUBuffer, offset?: number, size?: number) {
    const range = getMappedRange.call(this, offset, size);
    const previous = writing.get(this);
    if (previous !== undefined) writing.set(this, previous + range.byteLength);
    return range;
  };
  const unmap = GPUBuffer.prototype.unmap;
  GPUBuffer.prototype.unmap = function (this: GPUBuffer) {
    unmap.call(this);
    const bytes = writing.get(this);
    if (bytes !== undefined) {
      uploaded('mappedBuffer', bytes);
      writing.delete(this);
    }
  };

  return {
    beginFrame(frameNumber: number) {
      frame = { frame: frameNumber, renderPasses: 0, computePasses: 0, directDraws: 0, bundleExecutions: 0, bundledDraws: 0, uploadBytes: 0 };
    },
    endFrame() { lastFrame = frame; frame = null; },
    read: () => ({ frame: lastFrame, uploads: { ...uploads } }),
  };
}
