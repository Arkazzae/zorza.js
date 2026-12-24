# Clean-room implementations and specifications

Zorza.js ships zero runtime dependencies and uses no WebAssembly ([`ARCHITECTURE.md`](../../ARCHITECTURE.md) §1). Every codec, solver, compiler, rasterizer, and container reader in the published package and repository toolchain is implemented from scratch in TypeScript directly from public specifications and published papers, without porting third-party source code.

## Why clean-room TypeScript

- **Strict CSP and opaque sandboxes.** Games and asset pipelines run inside opaque-origin iframes without `wasm-unsafe-eval`, external CDN fetches, or separate `.wasm` binaries to host and version (§14).
- **Unencumbered MIT licensing and supply-chain safety.** Every line in the published tarball is first-party MIT code with zero transitive runtime dependencies or third-party attribution clauses.
- **Cross-engine determinism.** Physics and replay paths avoid engine-dependent `Math` transcendentals so V8, SpiderMonkey, and JavaScriptCore produce bit-identical state (§12).
- **Tree-shakeable pay-for-what-you-use.** Subsystems live behind separate package entries and dynamic imports, so unused codecs, renderers, and solvers add zero bytes to startup (§3).

## Asset, texture, and compression codecs (`src/pack/`, `src/asset/`)

| Subsystem | Module | Specification / Reference |
| --- | --- | --- |
| `ZRZ1` binary pack & streaming reader | `src/asset/pack-format.ts` (`pack-codec.ts`, `pack-toc.ts`, `pack-clip-codec.ts`, `pack-toc-check.ts`), `src/asset/pack-reader.ts` | [`docs/reference/pack-format.md`](../reference/pack-format.md) (§8) |
| glTF 2.0 / GLB parser & validator | `src/pack/glb.ts`, `src/pack/build.ts`, `src/pack/build-model.ts` | Khronos glTF 2.0 Specification |
| Draco mesh decoder | `src/pack/draco.ts`, `src/pack/draco-*.ts` | Khronos `KHR_draco_mesh_compression` (Edgebreaker, rANS, parallelogram prediction) |
| Meshopt buffer decoder | `src/pack/meshopt.ts` | Khronos `EXT_meshopt_compression` & `KHR_meshopt_compression` |
| Post-transform vertex cache optimizer | `src/pack/vcache.ts` | Forsyth 2006, *Linear-Speed Vertex Cache Optimisation* |
| ASTC LDR encoder & decoder (all 14 2D footprints) | `src/pack/astc.ts`, `src/pack/astc-decode.ts` | Khronos Data Format Specification 1.4 (ASTC, ISE trits & quints) |
| ETC2 / EAC encoder & decoder | `src/pack/etc2.ts`, `src/pack/etc2-decode.ts` | Khronos Data Format Specification 1.4 (ETC2 & EAC) |
| BC7 / BC5 encoder & decoder | `src/pack/bc.ts`, `src/pack/bc-decode.ts` | Khronos Data Format Specification 1.4 (BPTC & RGTC) |
| BC7, BC5 and ASTC 4 × 4 encoders on the GPU | `shaders/block-*.wgsl.ts`, `shaders/gl/block-*.glsl.ts` | Khronos Data Format Specification 1.3 (BPTC, RGTC & ASTC) |
| Basis Universal (`ETC1S` & `UASTC`) + KTX 2.0 | `src/pack/etc1s.ts`, `src/pack/uastc.ts`, `src/pack/ktx2.ts`, `src/pack/basis.ts` | Khronos KTX 2.0 & Data Format Specification 1.4 |
| Octahedral impostor software rasterizer | `src/pack/impostor.ts` | 3×3 supersampled orthographic CPU rasterizer with alpha test & dilation |
| Zstandard decoder | `src/pack/zstd.ts` | RFC 8878 (Zstandard Compression, FSE & Huffman) |
| Deflate & Inflate | `src/pack/deflate.ts`, `src/pack/inflate.ts` | RFC 1951 (DEFLATE Compressed Data Format) |
| PNG reader & writer | `src/pack/png-pixels.ts`, `src/pack/png-write.ts` | W3C PNG Specification (ISO/IEC 15948) |
| Radiance HDR (`.hdr`) reader | `src/asset/rgbe.ts` | Ward, *Radiance Picture Format* (RGBE + RLE) |
| SHA-256 content hashing | `src/pack/sha256.ts` | NIST FIPS 180-4 |
| 2D polygon triangulation & 3D extrusion | `src/asset/outline.ts` | Eberly, *Triangulation by Ear Clipping* |
| Conforming mesh subdivision & displacement | `src/asset/tessellate.ts` | Edge-local midpoint subdivision & height-map displacement |

## Runtime subsystems (`src/`)

| Subsystem | Module | Specification / Reference |
| --- | --- | --- |
| Portable WGSL subset & GLSL ES 3.00 translator | `src/gpu/hooks/wgsl-subset.ts`, `src/gpu/hooks/wgsl-types.ts`, `src/gpu/hooks/wgsl-lex.ts`, `src/gpu/hooks/wgsl-builtins.ts`, `src/gpu/hooks/wgsl-glsl.ts` | W3C WGSL & Khronos OpenGL ES Shading Language 3.00 (§20) |
| Forward PBR, refraction & multi-scatter BRDF | `src/render/`, `shaders/pbr.wgsl.ts`, `tools/brdf-fit.ts` | glTF 2.0 PBR, Heitz 2018 (VNDF), Turquin 2019 (§7) |
| Deterministic 3D rigid-body physics | `src/physics/` | GJK/EPA, Quickhull, dynamic AABB trees, soft-constraint block TGS, CCD, water buoyancy (§12) |
| Deterministic 2D rigid-body physics | `src/physics2d/` | Convex XY rigid bodies, manifolds, sensors, queries, CCD |
| Deterministic IEEE-754 trigonometry | `src/core/math/deterministic-angle.ts`, `src/physics/math.ts` | Cody & Waite 1980 range reduction, Horner Taylor kernels |
| Allocation-free linear algebra & triangle BVH | `src/core/math/`, `src/core/triangle-bvh.ts` | Column-major `Float32Array` math & flat triangle BVH (§4) |
| CPU diffuse global illumination | `src/gi/` | Two-level BVH ray traversal & incremental irradiance probe solver |
| Skeletal animation, IK & clip compression | `src/anim/` | Layered state graphs, analytic two-bone IK, lever-arm keyframe reduction |
| Standalone 2D renderer & Unicode text layout | `src/2d/` | UTF-16 & Unicode line-break tables, glyph atlas batching, Veltkamp–Dekker fixed-point formatting |
| Navigation meshes & shortest routes | `src/navigation/` | Lozano-Pérez & Wesley 1979 (visibility graph), Hart, Nilsson & Raphael 1968 (A*), Bungiu et al. 2014 (triangular expansion) |
| Web Audio middleware & procedural reverb | `src/audio/` | Buses, ducking, snapshots, voice virtualization, synthetic IR convolution (§13) |
| Frame-snapshotted input & binary replay | `src/input/` | Coalesced DOM event queue, action maps, touch gestures, deterministic replay stream |
| Cluster LOD DAG *(in development)* | `bench/cluster-lod/` | Garland & Heckbert 1997 QEM, Hoppe 1999 wedge attribute quadrics, Hausdorff error bounds |

## Repository toolchain (`tools/`)

Repository checks and package builds depend only on `typescript` and `@types/node` in `devDependencies`.

| Tool | Module | Purpose |
| --- | --- | --- |
| Type-stripping builder & package assembler | `tools/build.ts`, `tools/build-package.ts` | Browser/npm ES module builds and `.d.ts` specifier rewrites without external bundlers |
| Production error coder & shader minifier | `tools/error-codes.ts`, `tools/shader-comments.ts` | Line-preserving `ZE*****` error hashing and anchor-safe shader comment stripping |
| Architecture & determinism guard | `tools/check-architecture.ts` | AST enforcement of module boundaries, lazy backend splits, erasable TS, and deterministic math |
| Package & startup-budget verifier | `tools/check-package.ts` | Tarball audit, multi-TS consumer checks, Vite chunk verification, and Brotli ceiling ratchets |
| Browser & Android CDP harness | `tools/cdp.ts`, `tools/shot.ts`, `tools/device/adb.ts` | Raw WebSocket Chrome DevTools driver, Firefox smoke runner, and USB `adb` tunnel |
| Restrictive-embed development server | `tools/serve.ts` | Opaque-origin iframe, partitioned-cookie, strict CSP, and RFC 9110 `Range` simulator |
| Project generator CLI | `tools/init/cli.ts`, `tools/init/templates.ts` | `npx zorzajs init` scaffolding for six JS and TS templates |
| Audio loudness analyzer | `tools/audio/loudness.ts` | EBU R128 integrated LUFS normalization via FFmpeg |
