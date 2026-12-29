// zorzajs/pack (experimental in 0.7.2): the asset packer as a library. buildPack turns GLB files into one pack in a
// browser, a worker or Node, with nothing to configure and no WASM: it decodes PNG textures with its own inflate and
// Zstandard-supercompressed KTX2 levels with its own Zstandard decompressor, and compresses sections and impostor
// atlases with its own deflate, unless the caller gives other codecs (PackCodecs).
// The CLI (`zorzajs pack`, tools/pack.ts) runs the same packer with Node's zlib. The pack opens with zorzajs/asset.
// createPackWorkers runs it on workers the application makes (each importing zorzajs/pack/worker), off the calling
// thread, with texture block encoding spread over all of them. loadGlb fetches a .glb, packs it on a worker it starts
// and stops itself, and opens the pack.
//
// BuildOptions is exported as PackBuildOptions: zorzajs/geometry already exports a BuildOptions of its own.

export { buildPack } from './build.ts';
export type { BuildOptions as PackBuildOptions, PackInput, PackResult, PackStatic, PackStaticNode, PackStats } from './build.ts';
export type { DeflateSettings, PackCodecs } from './codecs.ts';
export { encodeJob } from './texture-variants.ts';
export type { EncodeJob, EncodeRunner } from './texture-variants.ts';
export { createPackWorkers } from './workers.ts';
export { glbFromGltf, type GltfOptions } from './gltf.ts';
export { loadGlb } from './load-glb.ts';
export type { LoadGlbOptions } from './load-glb.ts';
export type { LoadedModel, ModelEvent } from '../asset/loaded-model.ts';
export type { PackWorkerPort, PackWorkers, PackWorkersBuildOptions, PackWorkersOptions } from './workers.ts';
export { GlbError } from './limits.ts';
export type { PackBudget } from './limits.ts';
export { PackError } from '../asset/pack-format.ts';
