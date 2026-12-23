// Counts the uploads and the held bytes of the panels' textures from outside the engine, by wrapping the two APIs.
// Import before an engine is created. Panel textures are told apart by their label on WebGPU ('panel-<i>') and by a
// BC7 or sRGB8 storage on WebGL 2, which nothing else in this scene allocates above 4 × 4.

export const meter = {
  /** Bytes uploaded to panel textures since the caller last set it to 0. */
  uploaded: 0,
  /** Bytes the panels' textures hold now, and the most they held. */
  held: 0,
  peak: 0,
};

const blockBytes = (w: number, h: number, levels: number, block: number, perBlock: number): number => {
  let n = 0;
  for (let l = 0; l < levels; l++) n += Math.ceil(Math.max(1, w >> l) / block) * Math.ceil(Math.max(1, h >> l) / block) * perBlock;
  return n;
};
const textureSize = (w: number, h: number, levels: number, compressed: boolean): number =>
  compressed ? blockBytes(w, h, levels, 4, 16) : blockBytes(w, h, levels, 1, 4);

function hold(bytes: number): void {
  meter.held += bytes;
  if (meter.held > meter.peak) meter.peak = meter.held;
}

type AnyMethod = (this: unknown, ...args: any[]) => any;
function wrap(proto: object | undefined, name: string, make: (original: AnyMethod) => AnyMethod): void {
  if (proto === undefined) return;
  const target = proto as Record<string, AnyMethod>;
  target[name] = make(target[name]);
}

const sizes = new WeakMap<object, number>();
const track = (object: object, bytes: number): void => { sizes.set(object, bytes); hold(bytes); };
const drop = (object: object | null): void => {
  if (object === null) return;
  meter.held -= sizes.get(object) ?? 0;
  sizes.delete(object);
};

const gpu = globalThis as unknown as { GPUDevice?: { prototype: object }; GPUQueue?: { prototype: object }; GPUTexture?: { prototype: object } };
wrap(gpu.GPUDevice?.prototype, 'createTexture', (original) => function (desc: GPUTextureDescriptor) {
  const texture = original.call(this, desc) as object;
  if (desc.label?.startsWith('panel-')) {
    const [w, h] = desc.size as number[];
    track(texture, textureSize(w, h, desc.mipLevelCount ?? 1, desc.format.startsWith('bc')));
  }
  return texture;
});
wrap(gpu.GPUTexture?.prototype, 'destroy', (original) => function () { drop(this as object); original.call(this); });
const panel = (object: object | null): boolean => object !== null && sizes.has(object);
wrap(gpu.GPUQueue?.prototype, 'writeTexture', (original) => function (...args) {
  if (panel(args[0].texture)) meter.uploaded += (args[1] as ArrayBufferView).byteLength;
  return original.apply(this, args);
});
wrap(gpu.GPUQueue?.prototype, 'copyExternalImageToTexture', (original) => function (...args) {
  const [w, h] = args[2] as number[];
  if (panel(args[1].texture)) meter.uploaded += w * h * 4;
  return original.apply(this, args);
});

const gl = WebGL2RenderingContext.prototype;
let bound: object | null = null;
wrap(gl, 'bindTexture', (original) => function (target: number, texture: object | null) {
  if (target === gl.TEXTURE_2D) bound = texture;
  return original.call(this, target, texture);
});
wrap(gl, 'texStorage2D', (original) => function (...args) {
  const [target, levels, format, w, h] = args as number[];
  const compressed = format === 0x8e8d; // COMPRESSED_SRGB_ALPHA_BPTC_UNORM
  if (target === gl.TEXTURE_2D && bound !== null && (compressed || format === gl.SRGB8_ALPHA8)) {
    track(bound, textureSize(w, h, levels, compressed));
  }
  return original.apply(this, args);
});
wrap(gl, 'deleteTexture', (original) => function (texture: object | null) { drop(texture); original.call(this, texture); });
wrap(gl, 'compressedTexSubImage2D', (original) => function (...args) {
  if (panel(bound)) meter.uploaded += (args[7] as ArrayBufferView).byteLength;
  return original.apply(this, args);
});
wrap(gl, 'texSubImage2D', (original) => function (...args) {
  // A panel's image: (target, level, x, y, format, type, image).
  if (panel(bound)) {
    const image = args[args.length - 1] as { width: number; height: number };
    meter.uploaded += image.width * image.height * 4;
  }
  return original.apply(this, args);
});
