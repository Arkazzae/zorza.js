// Architecture guard: reads the sources and fails, naming file, line and rule,
// where they break what ARCHITECTURE.md states (§1, §3, §12):
//
//   direction    an import between modules that the table below does not allow (§3)
//   type-only    a runtime import where the table allows `import type` only (§3)
//   cycle        a cycle of runtime imports between files, or a cycle in the table itself
//   node         a `node:` import in browser code: src/, shaders/, examples/ (§3)
//   package      a bare specifier that is not a `node:` builtin, outside bench/ or the declared development dependencies (§1)
//   browser      a browser-only global in tools/, or a module tools/ reaches that uses one (§3)
//   backend      a package entry (package.json "exports") or WebGL 2 code that loads a WGSL module through static
//                imports (§3: the WebGPU renderers and their shaders arrive by dynamic import once chosen)
//   lazy         a start (START: the package's main entry, engine.ts, the backends) that loads an opt-in subsystem
//                (LAZY) through static imports, or the other backend's own code
//   erasable     TypeScript that type stripping cannot erase (enum, namespace, parameter properties, …), or a decorator (§1)
//   extension    a relative import that does not end in `.ts`, or names no file (§1)
//   shader-edit  a string replacement in shader or render variant code outside the counted shader edits helper
//   determinism  in code listed as deterministic: a Math function other than the allowed ones, `**`,
//                Math.random, Date, performance.now or crypto randomness (§12)
//
//   node tools/check-architecture.ts [--root <dir>]
//
// TypeScript parses module references and runtime expressions. Node's type stripping
// enforces erasable syntax and removes type annotations before the runtime checks.
import ts from 'typescript';
import { findImports, lineOf, parseSource, walkSource, type ImportRef } from './typescript-source.ts';
import { stripTypeScriptTypes } from 'node:module';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

// stripTypeScriptTypes emits an ExperimentalWarning per process (tools/build.ts drops it the same way).
const emitWarning = process.emitWarning;
process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
  if (String(typeof warning === 'string' ? warning : warning.message).includes('stripTypeScriptTypes')) return;
  (emitWarning as (...args: unknown[]) => void).call(process, warning, ...rest);
}) as typeof process.emitWarning;

// ---------------------------------------------------------------------------
// The tables

/**
 * One permitted dependency of a module. `to` is a module (`src/render`, `shaders`, `src/*` for every
 * module of src/) or one file (`src/scene-contract/camera.ts`). `from` limits it to some files of the
 * importing module; `typeOnly` permits `import type` only. `exception` marks an edge §3 does not
 * state (or states the other way), with the reason it is accepted; `back` marks one that runs
 * against the stated direction, so the table's own cycle check passes over it.
 */
export interface Edge {
  readonly to: string;
  readonly from?: readonly string[];
  readonly typeOnly?: boolean;
  readonly why: string;
  readonly exception?: boolean;
  readonly back?: boolean;
}

/** Which module may import which (ARCHITECTURE §3). Imports inside one module are always allowed. */
export const MODULES: Readonly<Record<string, readonly Edge[]>> = {
  'src/core': [],
  'src/cluster-lod': [
    { to: 'src/asset', why: 'indexed cluster cuts use the stock packed vertex layout and tangent generator' },
    { to: 'src/core', why: 'shared cut and validation rules' },
    { to: 'src/scene-contract', typeOnly: true, why: 'indexed mesh descriptions and view data' },
  ],
  'src/gi': [
    { to: 'src/core', why: 'the standalone diffuse-light producer uses core triangle geometry' },
    {
      to: 'src/gpu', from: ['src/gi/rays/host.ts', 'src/gi/rays/records.ts', 'src/gi/path/transport.ts', 'src/gi/path/records.ts',
        'src/gi/path/camera-records.ts', 'src/gi/path/tracer.ts',
        'src/gi/path/bake-records.ts', 'src/gi/path/bake.ts', 'src/gi/path/probe.ts', 'src/gi/path/probe-records.ts'],
      why: '§3: zorzajs/gi/rays and zorzajs/gi/gpu own GPU buffers and their struct tables',
    },
    { to: 'shaders/path-transport.wgsl.ts', from: ['src/gi/path/transport.ts'], why: '§3: the path kernels share one transport shader, loaded on request' },
    { to: 'shaders/path-camera.wgsl.ts', from: ['src/gi/path/tracer.ts'], why: '§3: the camera tracer compiles its own shader, loaded on request' },
    { to: 'shaders/path-bake.wgsl.ts', from: ['src/gi/path/bake.ts'], why: '§3: the lightmap kernel compiles its own shader, loaded on request' },
    { to: 'shaders/path-probe.wgsl.ts', from: ['src/gi/path/probe.ts'], why: '§3: the probe kernels compile their own shader, loaded on request' },
    {
      to: 'src/render/material-layout.ts', from: ['src/gi/path/tracer.ts', 'src/gi/path/lightmap-filter.ts'],
      why: 'the path tracer presents, and the baker measures seams, with the engine\'s tone mapping',
    },
    { to: 'shaders/ray-query.wgsl.ts', from: ['src/gi/rays/host.ts'], why: '§3: the ray query host compiles its own shader, loaded on request' },
  ],
  'src/gpu': [
    { to: 'src/core', why: '§3: core ← gpu' },
    { to: 'shaders/mipmap.wgsl.ts', why: 'the mip generator (load-time uploads) compiles its own shader; §3 places no shader below render', exception: true },
  ],
  'src/scene-contract': [
    { to: 'src/core', why: 'camera and view math and validation' },
    { to: 'src/gpu/texture-levels.ts', typeOnly: true, why: 'scene texture descriptors can carry compressed levels' },
  ],
  'src/render': [
    { to: 'src/core', why: '§3: core ← gpu ← render' },
    { to: 'src/gpu', why: '§3: gpu ← render' },
    { to: 'shaders', why: '§6: the renderer compiles the shaders' },
    { to: 'src/scene-contract', why: 'camera, view, content and edit records shared with the scene layer' },
    { to: 'src/lights/lamp-bits.ts', back: true, from: ['src/render/edit-checks.ts'], why: 'an edit refuses what an area light cannot shade; the file is three numbers' },
  ],
  'src/scene': [
    { to: 'src/core', why: '§3' },
    { to: 'src/scene-contract', why: 'camera, view, content and edit records shared with the renderer' },
    { to: 'src/render/dynamic-draws.ts', why: '§3: attachments and lifecycle work on the renderer’s dynamic set' },
    { to: 'src/render/hook-core.ts', typeOnly: true, from: ['src/scene/params-object.ts', 'src/scene/material-object.ts'], why: 'parameter accessors share the packed hook layout' },
    { to: 'src/render/backend.ts', from: ['src/scene/material-object.ts'], why: 'editable materials resolve their current slot' },
    { to: 'src/render/backend.ts', typeOnly: true, from: ['src/scene/instance-transform.ts'], why: 'the hook names the backend it hands to zorzajs/compute' },
    { to: 'src/render/material-layout.ts', from: ['src/scene/material-object.ts'], why: 'hook values are read from the material block' },
    { to: 'src/render/backend.ts', typeOnly: true, from: ['src/scene/screen-object.ts'], why: 'scene.screen reads the built scene\'s hook or pass list' },
    { to: 'src/render/screen-hooks.ts', typeOnly: true, from: ['src/scene/screen-object.ts'], why: 'scene.screen writes the hook\'s parameter values' },
    { to: 'src/engine.ts', typeOnly: true, back: true, from: ['src/scene/screen-object.ts'], why: 'scene.screen is part of the public scene' },
    { to: 'src/render/materials.ts', from: ['src/scene/material-object.ts'], why: 'material properties write the renderer material store' },
    { to: 'src/render/volume-fields.ts', typeOnly: true, from: ['src/scene/volume-object.ts'], why: 'volume accessors share the renderer box and medium' },
    { to: 'src/render/volume-density.ts', typeOnly: true, from: ['src/scene/volume-object.ts'], why: 'volume writes use the density region description' },
    { to: 'src/render/scaled-statics.ts', from: ['src/scene/stream-edits.ts'], why: 'a streamed level places a scale per axis as a baked copy of the mesh' },
    { to: 'src/render/lights.ts', why: 'Light properties write directly to the renderer light store' },
    { to: 'src/lights/lamp-bits.ts', back: true, from: ['src/scene/shadow-slots.ts'], why: 'a shadow does not move to a lamp whose shape casts none; the file is three numbers' },
    { to: 'src/render/instance-layout.ts', from: ['src/scene/prefabs.ts'], why: 'a copy reads an instance record\'s light mask and joint offset' },
    { to: 'src/anim/player.ts', typeOnly: true, from: ['src/scene/prefabs.ts'], why: 'a copy of a model plays what it played' },
    { to: 'src/anim/graph.ts', typeOnly: true, from: ['src/scene/prefabs.ts'], why: 'a copy of a model runs its graph description' },
    { to: 'src/engine.ts', typeOnly: true, back: true, from: ['src/scene/shadow-slots.ts'], why: 'shadow slots act on the public scene' },
    { to: 'src/render/shadow-views.ts', from: ['src/scene/shadow-slots.ts'], why: 'a move rewrites the view records of the scene\'s shadows' },
    { to: 'src/engine.ts', typeOnly: true, back: true, from: ['src/scene/add-volume.ts'], why: 'a volume is added to the public scene' },
    { to: 'src/render/volume-pass.ts', from: ['src/scene/add-volume.ts'], why: 'an added box takes a new pass, loaded on the first add' },
    { to: 'src/render/gl/volume-pass.ts', from: ['src/scene/add-volume.ts'], why: 'as the WebGPU pass' },
    { to: 'src/render/gl/scene.ts', typeOnly: true, from: ['src/scene/add-volume.ts'], why: 'an added box replaces the pass of the scene record' },
    { to: 'src/render/renderer.ts', typeOnly: true, from: ['src/scene/add-volume.ts'], why: 'as the WebGL 2 record' },
    { to: 'src/gpu/resources.ts', from: ['src/scene/add-volume.ts'], why: 'the added density grids get a scope the scene releases' },
    { to: 'src/render/volume-fields.ts', from: ['src/scene/add-volume.ts'], why: 'an added box is checked and made as one of the renderer\'s' },
    { to: 'src/render/volume-density.ts', from: ['src/scene/add-volume.ts'], why: 'the grid bytes are refused before anything is made' },
    { to: 'src/asset/loaded-model.ts', typeOnly: true, from: ['src/scene/variants.ts'], why: 'variants wrap a loaded model' },
    { to: 'src/asset/pack-reader.ts', typeOnly: true, from: ['src/scene/variants.ts'], why: 'variants add their materials to what a pack reads' },
    { to: 'src/asset/pack-toc.ts', typeOnly: true, from: ['src/scene/variants.ts'], why: 'variant mappings are read from the TOC' },
    { to: 'src/asset/texture-transform.ts', from: ['src/scene/variants.ts'], why: 'which textures a material holds, to refuse a swap the vertices cannot draw' },
    { to: 'src/asset/authored-visibility.ts', typeOnly: true, from: ['src/scene/variants.ts'], why: 'a variant is chosen for an authored hierarchy too' },
    { to: 'src/engine-models.ts', typeOnly: true, back: true, from: ['src/scene/variants.ts'], why: 'a variant is chosen for a model object' },
    { to: 'src/engine.ts', typeOnly: true, back: true, from: ['src/scene/guides.ts', 'src/scene/gizmo.ts', 'src/scene/gizmo-target.ts', 'src/scene/selection-rect.ts', 'src/scene/outline.ts', 'src/scene/outline-selection.ts'], why: 'guides, the gizmo, rectangle selection and outlines use the public scene' },
    { to: 'src/anim/world.ts', typeOnly: true, from: ['src/scene/guides.ts'], why: 'skeleton guides read the posed joints' },
    { to: 'src/render/line-pass.ts', typeOnly: true, from: ['src/scene/guides.ts', 'src/scene/gizmo.ts'], why: 'guides and the gizmo are line sets' },
    { to: 'src/render/lines.ts', typeOnly: true, from: ['src/scene/guides.ts', 'src/scene/gizmo.ts'], why: 'guides and the gizmo write line descriptions' },
    { to: 'src/render/instance-layout.ts', from: ['src/scene/selection-rect.ts', 'src/scene/mesh-picking.ts'], why: 'picking reads the joint offset of rigid parts' },
    { to: 'src/render/backend.ts', typeOnly: true, from: ['src/scene/outline-selection.ts'], why: 'the hook hands zorzajs/editing the backend of its scene' },
    { to: 'src/render/outline-limits.ts', from: ['src/scene/outline-selection.ts'], why: 'the selection and the passes share its limits and style layout' },
    { to: 'src/render/outline-draws.ts', typeOnly: true, from: ['src/scene/outline-selection.ts'], why: 'the selection is what the passes draw' },
    { to: 'src/render/outline-pass.ts', from: ['src/scene/outline-selection.ts'], why: 'createOutline loads the WebGPU pass' },
    { to: 'src/render/gl/outline-pass.ts', from: ['src/scene/outline-selection.ts'], why: 'createOutline loads the WebGL 2 pass' },
    { to: 'src/render/renderer.ts', typeOnly: true, from: ['src/scene/outline-selection.ts'], why: 'the pass draws with the renderer' },
    { to: 'src/render/gl/renderer.ts', typeOnly: true, from: ['src/scene/outline-selection.ts'], why: 'the pass draws with the renderer' },
    { to: 'src/render/gl/scene.ts', typeOnly: true, from: ['src/scene/outline-selection.ts'], why: 'the WebGL 2 scene record' },
  ],
  'src/anim': [
    { to: 'src/core', why: '§3: anim depends on core only' },
    { to: 'src/gpu', why: '§3: plus gpu for uploads' },
    { to: 'src/asset', typeOnly: true, why: '§3: the rest of anim imports asset with import type only' },
    { to: 'src/asset/pack-format.ts', from: ['src/anim/compress.ts'], why: '§3: the clip compressor imports the pack format\'s quantisers' },
  ],
  'src/asset': [
    { to: 'src/core', why: '§3: asset depends on core only' },
    { to: 'src/gpu', why: '§3: plus gpu for uploads' },
    { to: 'src/scene-contract/content-types.ts', typeOnly: true, why: 'asset builders and readers return shared content records' },
    { to: 'src/scene-contract/camera.ts', from: ['src/asset/authored-view.ts'], typeOnly: true, why: 'camera options for authored views' },
    { to: 'src/engine.ts', from: ['src/asset/authored-visibility.ts'], typeOnly: true, back: true, why: 'authored model handles use public scene and light types' },
  ],
  'src/pack': [
    { to: 'src/core', why: '§3, §8: the packer validates and bakes with core math' },
    { to: 'src/asset', why: '§3, §8: the packer writes the pack format the reader reads, with the shared quantisers and vertex streams' },
    { to: 'src/anim', why: '§8: the packer compresses clips and samples their poses for skinned bounds' },
    { to: 'src/render/lines.ts', typeOnly: true, why: 'point and line sets are packed with the renderer\'s primitive kinds' },
  ],
  'src/exchange': [
    { to: 'src/core', why: 'importers and exporters refuse bad input with the load-time error class; core math and colour transfer functions' },
    { to: 'src/asset', why: 'imported geometry goes through the mesh builder, and exporters read the packed vertex layout' },
    { to: 'src/pack/png-write.ts', why: 'RGBA pixels are written as PNG with the packer\'s writer' },
    { to: 'src/pack/deflate.ts', why: 'the PNG writer\'s compressor' },
    { to: 'src/render/content-defaults.ts', why: 'materials are read with the defaults createScene gives them' },
    { to: 'src/scene/named.ts', why: 'named createScene content is resolved as createScene does' },
    { to: 'src/scene/instance-transform.ts', why: 'placements name meshes and materials' },
    { to: 'src/scene-contract', typeOnly: true, why: 'the mesh, material and texture descriptions createScene takes' },
  ],
  'src/css3d': [
    { to: 'src/core', why: 'the panels refuse bad input with the load-time error class' },
    { to: 'src/scene-contract/camera.ts', why: 'a view\'s camera is read at its own aspect' },
    { to: 'src/ui/labels.ts', typeOnly: true, why: 'the panels use the scene\'s label slot, which the frame calls' },
    { to: 'src/scene/groups.ts', typeOnly: true, why: 'a panel follows a group node' },
    { to: 'src/engine.ts', typeOnly: true, back: true, why: 'it works through the public scene and view lists' },
  ],
  'src/snapshot': [
    { to: 'src/core', why: 'scene snapshots refuse bad input with the load-time error class' },
    { to: 'src/pack/sha256.ts', why: 'assets are named by the SHA-256 of their bytes' },
    { to: 'src/asset/authored-visibility.ts', why: 'placements are placed again with addAuthoredModel' },
    { to: 'src/asset/pack-reader.ts', typeOnly: true, why: 'the pack content a placement comes from' },
    { to: 'src/asset/loaded-model.ts', typeOnly: true, why: 'the model of an object, for its chosen material variant' },
    { to: 'src/scene', why: 'it reads and restores groups, instances, lights and blocks' },
    { to: 'src/render/dynamic-draws.ts', typeOnly: true, why: 'the instance storage it reads' },
    { to: 'src/render/backend.ts', typeOnly: true, why: 'the parts of a live scene' },
    { to: 'src/render/instance-layout.ts', why: 'the light mask word of a record' },
    { to: 'src/render/materials.ts', why: 'which live values a material has' },
    { to: 'src/render/post-settings.ts', typeOnly: true, why: 'the post settings it keeps' },
    { to: 'src/scene-contract', typeOnly: true, why: 'cameras and light descriptions' },
    { to: 'src/engine.ts', typeOnly: true, back: true, why: 'it works through the public engine and scene' },
  ],
  'src/materials': [
    { to: 'src/core', why: 'ready-made looks (zorzajs/materials) refuse bad options with the load-time error class' },
    { to: 'src/render/hook-core.ts', typeOnly: true, why: 'each look is a portable hook description, HookDesc (RFC 20 rung 1)' },
  ],
  'src/compute': [
    { to: 'src/core', why: 'createCompute (zorzajs/compute) refuses with the load-time error class' },
    { to: 'src/engine.ts', typeOnly: true, why: 'the entry takes a Scene' },
    { to: 'src/scene/instance-transform.ts', why: 'the hook gives the scene\'s backend without a member of Scene' },
    { to: 'src/gpu/pipeline-cache.ts', why: 'createCompute compiles inside a load bracket, so nothing counts as late' },
    { to: 'src/render', why: 'the plan and the runtimes of the passes live beside the renderers that call them' },
  ],
  'src/video': [
    { to: 'src/core', why: 'the optional video textures (zorzajs/video) refuse with the load-time error class' },
    { to: 'src/engine.ts', typeOnly: true, back: true, why: 'createVideoTexture takes the public engine and scene' },
    { to: 'src/gpu', why: 'it copies into a scene texture through the context records' },
    { to: 'src/render', why: 'it copies as a frame of the scene starts, through the frame hook' },
  ],
  'src/readback': [
    { to: 'src/core', why: 'the optional frame readback (zorzajs/readback) refuses with the load-time error class' },
    { to: 'src/engine.ts', typeOnly: true, back: true, why: 'createReadback takes the public engine and scene' },
    { to: 'src/gpu', why: 'its buffers are released with the scene\'s memory scope' },
    { to: 'src/render', why: 'it reads a frame of the scene, through the frame hook' },
    { to: 'shaders/readback-depth.wgsl.ts', why: 'the depth resolve a depth read may have to make, loaded by it alone' },
  ],
  'src/lights': [
    { to: 'src/core', why: 'the shaped lights (zorzajs/lights) refuse bad options with the load-time error class' },
    { to: 'src/render', why: 'their records are light records, and their forward text edits sit with the frame set edits' },
    { to: 'src/scene/light-object.ts', why: 'a shaped light\'s Light refuses a new kind or cone, added when a scene with one loads' },
    { to: 'src/scene-contract', why: 'the light descriptions they return' },
    { to: 'shaders', why: 'the forward text of each shape, loaded with the scene that draws it' },
  ],
  'src/water': [
    { to: 'src/core', why: 'the optional waters (zorzajs/water) refuse with the load-time error class' },
    { to: 'src/gpu', why: 'it makes a memory scope of the scene\'s and brackets its compiling as load work' },
    { to: 'src/render', why: 'the waters are the renderer\'s data; it loads the started backend\'s half' },
  ],
  'src/volume-hooks': [
    { to: 'src/core', why: 'the optional volume hooks (zorzajs/volume-hooks) refuse with the load-time error class' },
    { to: 'src/gpu', why: 'the hook is checked by the portable subset and draws through the context records' },
    { to: 'src/render', why: 'it adds its group to the volume passes and shares the hooks\' named floats' },
    { to: 'src/scene-contract', typeOnly: true, why: 'a hook names the shapes of its textures' },
    { to: 'shaders', why: 'it edits its text into the march shaders' },
  ],
  'src/texels': [
    { to: 'src/core', why: 'the optional typed textures (zorzajs/texels) refuse with the load-time error class' },
    { to: 'src/engine.ts', typeOnly: true, back: true, why: 'writeTextureLayer takes the public scene' },
    { to: 'src/gpu', why: 'it creates and writes textures through the context records' },
    { to: 'src/render', why: 'it shares the checks and mips of typed textures with the hooks' },
    { to: 'src/scene-contract', typeOnly: true, why: 'texelTexture makes a texture description of the content' },
  ],
  'src/pass-times': [
    { to: 'src/core', why: 'the optional entry zorzajs/pass-times refuses bad calls with the load-time error class' },
    { to: 'src/render', why: 'the entry hands the scene to the timing module of its backend' },
    { to: 'src/engine.ts', typeOnly: true, why: 'the entry takes a Scene' },
  ],
  'src/decals': [
    { to: 'src/core', why: 'the optional entry zorzajs/decals refuses bad input with the load-time error class; colours and quaternions' },
    { to: 'src/engine.ts', typeOnly: true, why: 'the entry takes a Scene' },
    { to: 'src/render', why: 'the entry hands the scene to the renderer: its frame set, draw resources and light clusters' },
    { to: 'src/gpu', why: 'it makes its buffer and textures through the context records' },
    { to: 'src/scene/instance.ts', why: 'a decal rides an instance: its world pose' },
    { to: 'src/scene-contract', why: 'the camera it prepares for and the check of visibility bits' },
    { to: 'shaders', why: 'the decal edit of the forward text, loaded with the scene that has decals' },
  ],
  'src/reflection-probes': [
    { to: 'src/core', why: 'the optional entry zorzajs/reflection-probes refuses bad input with the load-time error class' },
    { to: 'src/engine.ts', typeOnly: true, why: 'the entry takes a Scene' },
    { to: 'src/render', why: 'the entry hands the scene to the renderer: its frame set, draw resources and environments' },
    { to: 'src/gpu', why: 'it makes its buffer, textures and fill pass through the context records' },
    { to: 'shaders', why: 'the probe edit of the forward text and the fill pass, loaded with the scene that has probes' },
  ],
  'src/occlusion': [
    { to: 'src/core', why: 'the optional entry zorzajs/occlusion refuses bad options with the load-time error class' },
    { to: 'src/render', why: 'the entry hands the scene to the culling pass' },
    { to: 'src/engine.ts', typeOnly: true, why: 'the entry takes a Scene' },
  ],
  'src/first-person': [
    { to: 'src/core', why: 'the optional entry zorzajs/first-person refuses bad options with the load-time error class' },
    { to: 'src/render', why: 'the entry hands the scene to the layer of its backend' },
    { to: 'src/scene-contract', why: 'visibility bits and the camera of toWorld' },
    { to: 'src/engine.ts', typeOnly: true, why: 'the entry takes a Scene' },
    { to: 'src/scene/light-object.ts', typeOnly: true, why: 'a layer with shadows takes the Lights to give maps to' },
  ],
  'src/screen-effects': [
    { to: 'src/core', why: 'the optional screen effects (zorzajs/screen-effects) refuse bad options with the load-time error class' },
    { to: 'src/render/hook-core.ts', typeOnly: true, why: 'each effect is a list of screen passes' },
    { to: 'shaders', why: 'the shader text of the backend in use, loaded by dynamic import with a scene that draws the effect' },
  ],
  'src/devtools': [
    { to: 'src/core', why: 'load-time errors of the optional entry' },
    { to: 'src/engine.ts', typeOnly: true, from: ['src/devtools/attach.ts'], back: true, why: 'collection wraps the public engine methods' },
    { to: 'src/engine-frame-queue.ts', typeOnly: true, from: ['src/devtools/attach.ts'], why: 'skipped callbacks come from the public queue' },
    { to: 'src/render/stats.ts', typeOnly: true, from: ['src/devtools/trace.ts'], why: 'a trace reads the public stats record' },
    { to: 'src/engine.ts', typeOnly: true, from: ['src/devtools/frame-debugger.ts', 'src/devtools/frame-tap.ts', 'src/devtools/diagnostics.ts', 'src/devtools/culling.ts', 'src/devtools/capture-memory.ts'], why: 'the frame debugger wraps the public engine methods' },
    { to: 'src/scene-contract', typeOnly: true, from: ['src/devtools/culling.ts', 'src/devtools/advisor.ts'], why: 'frozen culling decisions are a camera\'s, and the advisor reads a scene\'s content' },
    { to: 'src/gpu/memory-inspector.ts', why: 'the memory inspector is exported here, and told what a recorded frame used' },
    { to: 'src/gpu/view-watch.ts', why: 'a recorded pass names its view' },
    { to: 'src/gpu/resources.ts', from: ['src/devtools/capture-memory.ts', 'src/devtools/frame-webgpu.ts'], why: 'a capture allocates through the resource ledger and releases what it made' },
    { to: 'src/gpu/resources-webgpu.ts', from: ['src/devtools/frame-webgpu.ts', 'src/devtools/diag-webgpu.ts'], why: 'a capture\'s buffers and targets are counted like the engine\'s own' },
    { to: 'src/gpu/resources-gl.ts', from: ['src/devtools/frame-webgl.ts', 'src/devtools/diag-webgl.ts'], why: 'a capture\'s buffers and targets are counted like the engine\'s own' },
    { to: 'src/gpu', typeOnly: true, why: 'the device and context records and the resource ledger of a recorded frame' },
    { to: 'src/render', from: ['src/devtools/frame-record.ts', 'src/devtools/frame-scene.ts', 'src/devtools/frame-session.ts', 'src/devtools/frame-webgpu.ts', 'src/devtools/frame-webgl.ts', 'src/devtools/diagnostics.ts', 'src/devtools/culling.ts', 'src/devtools/advisor.ts'], why: 'the frame debugger names draws from the scene\'s draw list, materials and feature words, and replays a bundle\'s list' },
    { to: 'src/engine.ts', typeOnly: true, from: ['src/devtools/advisor-host.ts', 'src/devtools/index.ts'], back: true, why: 'the advisor drives and switches the public engine' },
    { to: 'src/engine.ts', typeOnly: true, from: ['src/devtools/shaders.ts'], back: true, why: 'the shader inspector counts the public engine\'s frames' },
    { to: 'src/gpu/pipeline-cache.ts', from: ['src/devtools/shaders.ts'], why: 'the shader inspector installs the cache\'s watch' },
    { to: 'src/gpu/gl.ts', from: ['src/devtools/shaders.ts'], why: 'the shader inspector installs the program watch' },
    { to: 'src/render/materials.ts', from: ['src/devtools/shader-features.ts', 'src/devtools/shaders.ts'], why: 'variants are named by the engine\'s feature word' },
    { to: 'src/render/fog.ts', typeOnly: true, from: ['src/devtools/shader-features.ts', 'src/devtools/shaders.ts'], why: 'a declaration names the scene\'s fog space' },
    { to: 'src/scene-contract', from: ['src/devtools/shader-features.ts', 'src/devtools/shaders.ts'], why: 'material descriptions and geometry feature bits' },
  ],
  'src/physics': [
    { to: 'src/core', why: '§12: the module depends on src/core/ only' },
  ],
  'src/navigation': [
    { to: 'src/core', why: 'the optional navigation entry refuses bad mesh data with the load-time error class' },
    { to: 'src/physics/character.ts', typeOnly: true, from: ['src/navigation/route-follower.ts'], why: 'the follower steers a character controller and does not load the physics engine' },
  ],
  'src/cloth': [
    { to: 'src/core', why: 'the optional cloth entry (zorzajs/cloth) refuses with the load-time error class' },
    { to: 'src/asset/mesh-builder.ts', from: ['src/cloth/mesh.ts'], why: 'clothMesh and clothSkin build the skinned mesh a net drives' },
    { to: 'src/asset/mesh-builder.ts', typeOnly: true, from: ['src/cloth/patches.ts'], why: 'each patch gives the input for one skinned mesh' },
    { to: 'src/scene-contract', typeOnly: true, why: 'the mesh a cloth builds' },
    { to: 'src/physics', typeOnly: true, from: ['src/cloth/physics-contact.ts'], why: 'a cloth meets the colliders of a world the game passes in, and does not load the physics engine' },
    { to: 'src/engine.ts', typeOnly: true, from: ['src/cloth/draw.ts'], why: 'a cloth draws through the joint methods of the public scene' },
    { to: 'src/scene/instance.ts', typeOnly: true, from: ['src/cloth/draw.ts'], why: 'the object a cloth moves' },
  ],
  'src/physics2d': [
    { to: 'src/core', why: '§12: the standalone XY solver uses only core' },
  ],
  'src/2d': [
    { to: 'src/ui/labels.ts', from: ['src/2d/labels.ts', 'src/2d/scene.ts'], why: '2D and 3D share the HTML label host and table' },
    { to: 'src/core', why: '§3: 2D handles and math' },
    { to: 'src/gpu', why: '§3: the 2D renderer uses the shared GPU layer' },
    { to: 'shaders/edit-text.ts', from: ['src/2d/quad-webgpu-variants.ts', 'src/2d/quad-gl-variants.ts', 'src/2d/features-webgpu-shaders.ts', 'src/2d/features-gl-shaders.ts'], why: '§3: optional 2D quad variants use counted shader edits' },
    { to: 'shaders', from: ['src/2d/bloom-webgpu-shaders.ts', 'src/2d/bloom-gl-shaders.ts'], why: '§3: opt-in 2D bloom uses the shared bloom filters' },
  ],
  'src/audio': [
    { to: 'src/core', why: '§3: audio depends on core only' },
  ],
  'src/input': [
    { to: 'src/core', why: '§3: input depends on core only' },
    { to: 'src/scene/touch-action.ts', from: ['src/input/input.ts'], why: 'input and the camera controls share one hold of touch-action on a canvas' },
    { to: 'src/scene-contract/camera.ts', from: ['src/input/picking.ts'], typeOnly: true, why: 'picking reads the camera through its type' },
  ],
  'src/fx': [
    { to: 'src/scene/instance.ts', from: ['src/fx/emitter-object.ts'], typeOnly: true, why: 'the parent of an emitter is an instance' },
    { to: 'src/scene/instance-transform.ts', from: ['src/fx/emitter-object.ts'], why: 'emitters expose the same live position vector as lights' },
    { to: 'src/core', why: '§3: fx depends on core' },
    { to: 'src/gpu', why: '§3, §18: the particle buffers and pipelines are made through the GPU layer' },
    { to: 'src/render', why: '§3, §18: particles draw in the main pass with the renderer\'s bindings, targets and stats; render reaches them only through its structural hook (SceneEffects)' },
    { to: 'shaders', why: '§6, §18: the particle module and the tables generated with it' },
    { to: 'src/scene-contract/camera.ts', typeOnly: true, why: 'particles read the camera through its type' },
    { to: 'src/scene-contract/views.ts', from: ['src/fx/emitter-object.ts'], why: 'an emitter\'s visibility bits are checked and defaulted as a placement\'s' },
  ],
  'src/ui': [
    { to: 'src/core', why: '§3: anchors.ts depends on core only and reads the scene through structural types' },
    {
      to: 'src/2d/sprite-objects.ts', from: ['src/ui/layout.ts', 'src/ui/menu-view.ts'], typeOnly: true, back: true,
      why: 'zorzajs/ui places the 2D sprites and groups it is given',
    },
    {
      to: 'src/2d/text-types.ts', from: ['src/ui/layout.ts', 'src/ui/menu-view.ts'], typeOnly: true, back: true,
      why: 'zorzajs/ui places 2D text labels',
    },
    { to: 'src/2d/scene.ts', from: ['src/ui/menu-view.ts'], typeOnly: true, back: true, why: 'the menu view takes a 2D texture' },
    { to: 'src/input/actions.ts', from: ['src/ui/menu.ts'], typeOnly: true, why: 'the menu adds its context to the game\'s action map' },
    {
      to: 'src/engine.ts', from: ['src/ui/labels-3d.ts'], typeOnly: true, back: true,
      why: 'createLabels takes the Scene type, so a game cannot hand it a 2D scene; it reads the scene through structural types',
    },
  ],
  'src/app.ts': [
    { to: 'src/engine.ts', why: 'the optional app creates one engine, scene and camera' },
    { to: 'src/core', why: 'shared app controls and creation checks' },
    { to: 'src/scene-contract', typeOnly: true, why: 'indexed geometry options' },
    { to: 'src/scene', typeOnly: true, why: 'typed instance handles' },
    { to: 'src/option-keys.ts', why: 'the option names the app copies, which the engine checks against' },
  ],
  'src/option-keys.ts': [
    { to: 'src/engine.ts', typeOnly: true, back: true, why: 'each list of names is checked against its options type' },
  ],
  'src/engine.ts': [
    { to: 'src/*', why: '§3: engine.ts is the public entry point and runs the modules' },
  ],
  'src/engine-edits.ts': [
    { to: 'src/*', why: '§3: engine.ts\'s scene edits (RFC 22), which it loads by dynamic import once a scene is editable' },
  ],
  'src/engine-frame-queue.ts': [
    { to: 'src/render', why: '`3: optional submission pacing reads the active render backend' },
  ],
  'src/engine-views.ts': [
    { to: 'src/*', why: '§3: the engine loads the view-list lifecycle on first prepareViews' },
  ],
  'src/engine-models.ts': [
    { to: 'src/*', why: '§3: the engine connects scene objects and animation for packed models' },
  ],
  'src/engine-model-copies.ts': [
    { to: 'src/*', why: '§3: the part of engine-models.ts that places the copies of shared meshes' },
  ],
  'src/engine-scene.ts': [
    { to: 'src/*', why: '§3: the engine loads the public scene methods on first createScene' },
  ],
  'src/index.ts': [
    { to: 'src/*', why: '§3, §10: the package entry (package.json "exports" ".") re-exports engine.ts and the public parts of the modules' },
  ],
  shaders: [
    { to: 'src/core/assert.ts', why: 'shader construction uses the same load-time error class as the engine' },
    {
      to: 'src/gi/trace/layout.ts', from: ['shaders/ray-query.wgsl.ts'], why: '§6: the ray queries read the tracing core\'s records',
      exception: true, back: true,
    },
    {
      to: 'src/gi/rays/records.ts', from: ['shaders/ray-query.wgsl.ts'], why: '§6: WGSL declarations are generated from the struct tables',
      exception: true, back: true,
    },
    {
      to: 'src/gi/path/records.ts', from: ['shaders/path-transport.wgsl.ts'],
      why: '§6: WGSL declarations are generated from the struct tables', exception: true, back: true,
    },
    {
      to: 'src/gi/path/camera-records.ts', from: ['shaders/path-camera.wgsl.ts'],
      why: '§6: WGSL declarations are generated from the struct tables', exception: true, back: true,
    },
    {
      to: 'src/gi/path/bake-records.ts', from: ['shaders/path-bake.wgsl.ts'],
      why: '§6: WGSL declarations are generated from the struct tables', exception: true, back: true,
    },
    {
      to: 'src/gi/path/probe-records.ts', from: ['shaders/path-probe.wgsl.ts'],
      why: '§6: WGSL declarations are generated from the struct tables', exception: true, back: true,
    },
    { to: 'src/core/assert.ts', from: ['shaders/path-transport.wgsl.ts'], why: 'one dielectric F0 for every lobe' },
    {
      to: 'src/render', why: '§5, §6: WGSL declarations are generated from the binding, struct and constant tables; §3 does not place shaders',
      exception: true, back: true,
    },
  ],
  tools: [
    { to: 'src/*', why: '§3: tools use the pure modules (the browser rule below keeps browser-only ones out)' },
  ],
  examples: [
    { to: 'src/*', why: 'test pages use the engine as a game does' },
    { to: 'shaders', why: 'test pages' },
  ],
  bench: [
    { to: 'src/*', why: 'the benchmark adapters' },
    { to: 'shaders', why: 'the benchmark adapters' },
    { to: 'examples', why: 'shared scene builders' },
    { to: 'tools', why: 'the benchmark runner' },
    { to: 'test/pack/etc2-vectors.ts', why: 'the GPU check of the decoders uploads their test vectors' },
    { to: 'test/pack/astc-vectors.ts', why: 'the GPU check of the decoders uploads their test vectors' },
  ],
  test: [
    { to: '*', why: 'tests may import anything' },
  ],
};

/** Shaders may import only the render modules that hold tables (a shader importing anything else is a direction error). */
export const SHADER_TABLES: readonly string[] = [
  'src/render/bindings.ts', 'src/render/output-bindings.ts', 'src/render/instance-layout.ts',
  'src/render/lights.ts', 'src/render/material-layout.ts', 'src/render/post-settings.ts',
  'src/render/lobe-layout.ts', 'src/render/state-layout.ts',
  'src/render/struct-layout.ts', 'src/render/taa-math.ts', 'src/render/upscale-math.ts', 'src/render/particle-layout.ts',
  'src/render/volume-layout.ts', 'src/render/decal-layout.ts', 'src/render/gl/struct-glsl.ts',
];

/** Code that runs in the browser: no `node:` imports. */
export const BROWSER_CODE: readonly string[] = ['src/', 'shaders/', 'examples/'];
/** The WebGL 2 renderers and their shaders (§3): they load no WGSL module. */
export const GL_CODE: readonly string[] = [
  'src/gpu/gl/', 'src/render/gl/', 'shaders/gl/', 'src/2d/webgl2.ts', 'src/2d/quad-gl-shaders.ts', 'src/2d/quad-gl-variants.ts', 'src/2d/variants-gl.ts',
  'src/2d/bloom-gl.ts', 'src/2d/bloom-gl-shaders.ts', 'src/2d/features-gl.ts', 'src/2d/features-gl-shaders.ts', 'src/2d/many-gl.ts',
  // WebGL 2's particles and the CPU side they share with WebGPU's.
  'src/fx/particles-gl.ts', 'src/fx/particle-system.ts', 'src/fx/particle-kinds.ts', 'src/fx/particle-motion.ts',
];
/** WGSL modules: the shared shaders, and the 2D renderer's own WebGPU shader modules. */
const WGSL_MODULE = /^shaders\/.*\.wgsl\.ts$|^src\/2d\/.*-webgpu-shaders\.ts$/;
/** The 2D WebGPU renderer (§3): it loads no GLSL module, as its WebGL 2 twin loads no WGSL. */
export const WEBGPU_2D_CODE: readonly string[] = [
  'src/2d/webgpu.ts', 'src/2d/quad.ts', 'src/2d/variants-webgpu.ts', 'src/2d/bloom-webgpu.ts', 'src/2d/features-webgpu.ts', 'src/2d/many-webgpu.ts',
];
/** GLSL modules: the shared WebGL 2 shaders, the 2D renderer's own GLSL modules and its hook translation. */
const GLSL_MODULE = /^src\/gpu\/gl\/|^shaders\/gl\/.*\.glsl\.ts$|^src\/2d\/.*(-gl-shaders|-glsl)\.ts$/;

/**
 * Entry points and the backends each engine may load without optional features. src/index.ts is the package's main
 * entry (package.json "exports" "."): a bundler drops what a game does not import from it, but a page that imports it
 * natively fetches every module its exports reach, so it is held to what engine.ts is held to.
 */
export const START: readonly string[] = [
  'src/index.ts', 'src/engine.ts', 'src/render/webgpu-backend.ts', 'src/render/gl/renderer.ts',
  'src/2d/index.ts', 'src/2d/webgpu.ts', 'src/2d/webgl2.ts',
];
/** The 3D starts that load before a backend is chosen, and WebGL 2's: a WebGPU backend's own module stays out of them. */
const NOT_WEBGPU: readonly string[] = ['src/index.ts', 'src/engine.ts', 'src/render/gl/renderer.ts'];
/** The starts that load before a backend is chosen, and WebGPU's: WebGL 2's own module stays out of them. */
const NOT_WEBGL2: readonly string[] = ['src/index.ts', 'src/engine.ts', 'src/render/webgpu-backend.ts', 'src/2d/index.ts', 'src/2d/webgpu.ts'];
/** An opt-in subsystem's module; `pending` names who is moving it behind a dynamic import, while a static path remains. */
export interface LazyModule {
  readonly path: string;
  readonly why: string;
  readonly pending?: string;
  /** The starts it stays out of, when another start loads it by right (a backend's own code); default: every start. */
  readonly from?: readonly string[];
}
/**
 * Opt-in subsystems that a scene which does not declare them never loads (§3: a backend loads only its own code;
 * plan-0.6.0 milestone 2; the 0.6.0 M1 start-heap and bundle rows). Each arrives by dynamic import once a scene
 * declares it, as the backends and particles do. A pending entry is listed in the summary rather than reported, and is
 * reported once nothing loads it statically any more, so the move and the list change together.
 */
export const LAZY: readonly LazyModule[] = [
  { path: 'src/asset/marching-cubes.ts', why: 'the surfaces and editable chunks of zorzajs/marching-cubes' },
  { path: 'src/render/wireframe.ts', why: 'the edges of a mesh, zorzajs/wireframe' },
  { path: 'src/css3d/index.ts', why: 'the optional entry zorzajs/css3d; the engine never loads it' },
  { path: 'src/css3d/panels.ts', why: 'the panels of zorzajs/css3d' },
  { path: 'src/css3d/matrix.ts', why: 'the matrices of zorzajs/css3d' },
  { path: 'src/scene/flight.ts', why: 'the flight camera of zorzajs/controls' },
  { path: 'src/scene/map-controls.ts', why: 'the map camera of zorzajs/controls' },
  { path: 'src/scene/arcball.ts', why: 'the arcball camera of zorzajs/controls' },
  { path: 'src/scene/stereo.ts', why: 'the stereo pair of zorzajs/controls' },
  { path: 'src/scene/control-dom.ts', why: 'the listeners of zorzajs/controls' },
  { path: 'src/scene/selection-rect.ts', why: 'the rectangle selection of zorzajs/editing' },
  { path: 'src/scene/gizmo.ts', why: 'the transform gizmo of zorzajs/editing' },
  { path: 'src/scene/gizmo-handles.ts', why: 'the handle shapes of zorzajs/editing' },
  { path: 'src/scene/gizmo-math.ts', why: 'the drag geometry of zorzajs/editing' },
  { path: 'src/scene/gizmo-target.ts', why: 'the object access of zorzajs/editing' },
  { path: 'src/scene/editing-view.ts', why: 'the view conversion of zorzajs/editing' },
  { path: 'src/scene/outline.ts', why: 'the selected-object outline of zorzajs/editing' },
  { path: 'src/scene/outline-selection.ts', why: 'what createOutline has selected' },
  { path: 'src/render/outline-limits.ts', why: 'the limits of createOutline' },
  { path: 'src/render/outline-draws.ts', why: 'the mask draws of createOutline' },
  { path: 'src/render/outline-pass.ts', why: 'the outline pass of createOutline on WebGPU' },
  { path: 'src/render/gl/outline-pass.ts', why: 'the outline pass of createOutline on WebGL 2' },
  { path: 'shaders/outline.wgsl.ts', why: 'the outline shaders of createOutline on WebGPU' },
  { path: 'shaders/gl/outline.glsl.ts', why: 'the outline shaders of createOutline on WebGL 2' },
  { path: 'src/devtools/index.ts', why: 'optional profiling entry zorzajs/devtools; the engine never loads it' },
  { path: 'src/devtools/trace.ts', why: 'trace collection of zorzajs/devtools' },
  { path: 'src/devtools/advisor.ts', why: 'the performance advisor, loaded by analyzeScene' },
  { path: 'src/devtools/advisor-host.ts', why: 'the engine runs and switches of the advisor, loaded on first use' },
  { path: 'src/devtools/advisor-report.ts', why: 'the advice file and its text, loaded on first use' },
  { path: 'src/devtools/ui.ts', why: 'the devtools overlay, loaded on its own by openOverlay' },
  { path: 'src/gpu/memory-inspector.ts', why: 'the memory inspector of zorzajs/devtools' },
  { path: 'src/2d/targets.ts', why: 'optional 2D capture and render targets loaded at engine creation' },
  { path: 'src/2d/bloom-options.ts', why: 'optional 2D bloom controls loaded at engine creation' },
  { path: 'src/2d/optional.ts', why: 'optional 2D engine declarations' },
  { path: 'src/2d/load-texture.ts', why: 'image loading and decoding, loaded by the first engine.loadTexture' },
  { path: 'src/2d/pointer-events.ts', why: 'optional 2D pointer listeners installed on request' },
  { path: 'src/2d/text.ts', why: 'optional 2D text loaded at engine creation' },
  { path: 'src/2d/text-font.ts', why: 'optional 2D text loaded at engine creation' },
  { path: 'src/2d/text-layout.ts', why: 'optional 2D text loaded at engine creation' },
  { path: 'src/2d/text-scene.ts', why: 'optional 2D text loaded at engine creation' },
  { path: 'src/2d/text-canvas.ts', why: 'optional 2D text loaded at engine creation' },
  { path: 'src/2d/pick-index.ts', why: 'optional 2D picking loaded at engine creation' },
  // A 2D engine starts with the stock canvas pipeline; the variants arrive with the engine or scene that declares one.
  { path: 'src/2d/many-gl.ts', why: 'WebGL 2 pose stream for dense sprite blocks' },
  { path: 'src/2d/many-webgpu.ts', why: 'WebGPU pose stream for dense sprite blocks' },
  { path: 'src/2d/variants-webgpu.ts', why: 'WebGPU 2D variants (render targets, bloom, sprite hooks and a scene\'s blend modes, emission, shapes and colour maps)' },
  { path: 'src/2d/quad-webgpu-variants.ts', why: 'optional WebGPU quad shader composition' },
  { path: 'src/2d/shape-webgpu-shaders.ts', why: 'WebGPU 2D shapes, compiled once a scene declares them' },
  { path: 'src/2d/color-map-webgpu-shaders.ts', why: 'WebGPU 2D colour map reads, compiled once a scene declares them' },
  { path: 'src/2d/color-map-webgpu.ts', why: 'WebGPU 2D colour map bindings, made once a scene that declares colour maps loads the variants' },
  { path: 'src/2d/variants-gl.ts', why: 'WebGL 2 2D variants (render targets, bloom, sprite hooks and a scene\'s emission, shapes and colour maps)' },
  { path: 'src/2d/quad-gl-variants.ts', why: 'optional WebGL 2 quad shader composition' },
  { path: 'src/2d/shape-gl-shaders.ts', why: 'WebGL 2 2D shapes, compiled once a scene declares them' },
  { path: 'src/2d/color-map-gl-shaders.ts', why: 'WebGL 2 2D colour map reads, compiled once a scene declares them' },
  { path: 'src/2d/scene-features.ts', why: '2D scene features (batched textures), loaded with the first scene that declares one' },
  { path: 'src/2d/features-webgpu.ts', why: 'WebGPU 2D scene features, loaded with the first scene that declares one' },
  { path: 'src/2d/features-webgpu-shaders.ts', why: 'WebGPU 2D scene feature shaders, compiled once a scene declares them' },
  { path: 'src/2d/features-gl.ts', why: 'WebGL 2 2D scene features, loaded with the first scene that declares one' },
  { path: 'src/2d/features-gl-shaders.ts', why: 'WebGL 2 2D scene feature shaders, compiled once a scene declares them' },
  { path: 'src/2d/bloom-webgpu.ts', why: 'WebGPU 2D bloom, loaded at engine creation when requested' },
  { path: 'src/2d/bloom-gl.ts', why: 'WebGL 2 2D bloom, loaded at engine creation when requested' },
  { path: 'src/2d/sprite-hooks.ts', why: 'portable sprite hook registration (RFC 20)' },
  { path: 'src/2d/sprite-hook-record.ts', why: 'portable sprite hook records and parameters (RFC 20)' },
  { path: 'src/2d/sprite-hook-glsl.ts', why: 'portable sprite hook translation on WebGL 2' },
  { path: 'src/2d/sprite-hook-webgpu.ts', why: 'portable sprite hook bindings on WebGPU' },
  // The 3D renderers time every frame they are asked to; a 2D engine loads its timer only when it samples GPU time.
  { path: 'src/gpu/timestamps.ts', why: '2D GPU timing on WebGPU (EngineOptions2D.timestamps)', from: ['src/2d/index.ts', 'src/2d/webgpu.ts', 'src/2d/webgl2.ts'] },
  { path: 'src/gpu/gl-timer.ts', why: '2D GPU timing on WebGL 2 (EngineOptions2D.timestamps)' },
  { path: 'src/gpu/hooks/wgsl-subset.ts', why: 'portable hooks (RFC 20): the WGSL subset check' },
  { path: 'src/gpu/hooks/wgsl-types.ts', why: 'portable hooks (RFC 20): the WGSL subset\'s types and tree' },
  { path: 'src/gpu/hooks/wgsl-lex.ts', why: 'portable hooks (RFC 20): the WGSL subset\'s lexer' },
  { path: 'src/gpu/hooks/wgsl-builtins.ts', why: 'portable hooks (RFC 20): the WGSL subset\'s builtin functions' },
  { path: 'src/render/hooks.ts', why: 'portable hooks (RFC 20)' },
  { path: 'src/render/screen-hooks.ts', why: 'screen hooks (RFC 20)' },
  { path: 'src/render/line-hooks.ts', why: 'vertex hooks on points and lines (RFC 20)' },
  { path: 'src/render/compute-plan.ts', why: 'compute passes (zorzajs/compute): the plan' },
  { path: 'src/render/compute-shared.ts', why: 'compute passes: what both backends share' },
  { path: 'src/render/storage-texture.ts', why: 'the 3D textures compute passes write (zorzajs/compute)' },
  { path: 'src/render/compute-webgpu.ts', why: 'compute passes on WebGPU' },
  { path: 'src/render/gl/compute.ts', why: 'compute passes on WebGL 2' },
  { path: 'src/water/index.ts', why: 'the optional entry zorzajs/water; the engine never loads it' },
  { path: 'src/render/water.ts', why: 'zorzajs/water: the waters\' values, which both backends draw' },
  { path: 'src/render/water-shape.ts', why: 'zorzajs/water: outlines and rings' },
  { path: 'src/render/water-webgpu.ts', why: 'the waters of zorzajs/water on WebGPU' },
  { path: 'src/render/gl/water.ts', why: 'the waters of zorzajs/water on WebGL 2' },
  { path: 'shaders/water.wgsl.ts', why: 'the water shader of zorzajs/water' },
  { path: 'shaders/gl/water.glsl.ts', why: 'the water shader of zorzajs/water on WebGL 2' },
  { path: 'src/render/tone.ts', why: 'the optional entry zorzajs/tone; the engine never loads it' },
  { path: 'src/render/tone-shared.ts', why: 'zorzajs/tone: what its halves share' },
  { path: 'src/render/tone-webgpu.ts', why: 'the exposure meter and film curve of zorzajs/tone on WebGPU' },
  { path: 'src/render/gl/tone.ts', why: 'the exposure meter and film curve of zorzajs/tone on WebGL 2' },
  { path: 'shaders/exposure-weighted.wgsl.ts', why: 'the weighted meter of zorzajs/tone' },
  { path: 'shaders/gl/exposure-weighted.glsl.ts', why: 'the weighted meter of zorzajs/tone' },
  { path: 'src/render/knobs.ts', why: 'EngineOptions.knobs, loaded only when given' },
  { path: 'src/pass-times/index.ts', why: 'the optional entry zorzajs/pass-times; the engine never loads it' },
  { path: 'src/render/pass-times-state.ts', why: 'the live times of zorzajs/pass-times' },
  { path: 'src/render/pass-times-webgpu.ts', why: 'pass timestamps on WebGPU (zorzajs/pass-times)' },
  { path: 'src/render/gl/pass-times.ts', why: 'pass timer queries on WebGL 2 (zorzajs/pass-times)' },
  { path: 'src/render/frame-extension.ts', why: 'group 0 of an optional entry\'s own (frame sets it adds)' },
  { path: 'src/render/decal-layout.ts', why: 'the decal buffer\'s layout (zorzajs/decals)' },
  { path: 'src/decals/index.ts', why: 'the optional entry zorzajs/decals; the engine never loads it' },
  { path: 'src/decals/create.ts', why: 'what createDecals loads with a scene (zorzajs/decals)' },
  { path: 'src/decals/pool.ts', why: 'the decal pool of zorzajs/decals' },
  { path: 'src/decals/images.ts', why: 'the decal pictures (zorzajs/decals)' },
  { path: 'src/decals/webgpu.ts', why: 'decals on WebGPU (zorzajs/decals)' },
  { path: 'src/decals/gl.ts', why: 'decals on WebGL 2 (zorzajs/decals)' },
  { path: 'shaders/decals.wgsl.ts', why: 'the decal edit of the forward text (zorzajs/decals)' },
  { path: 'shaders/gl/decals.glsl.ts', why: 'the decal edit of the WebGL 2 forward text (zorzajs/decals)' },
  { path: 'src/reflection-probes/index.ts', why: 'the optional entry zorzajs/reflection-probes; the engine never loads it' },
  { path: 'src/reflection-probes/create.ts', why: 'what createReflectionProbes loads with a scene' },
  { path: 'src/reflection-probes/set.ts', why: 'the boxes and handles of zorzajs/reflection-probes' },
  { path: 'src/reflection-probes/fill.ts', why: 'the levels a reflection probe is filled from' },
  { path: 'src/reflection-probes/webgpu.ts', why: 'reflection probes on WebGPU' },
  { path: 'src/reflection-probes/gl.ts', why: 'reflection probes on WebGL 2' },
  { path: 'shaders/reflection-probes.wgsl.ts', why: 'the probe edit of the forward text (zorzajs/reflection-probes)' },
  { path: 'shaders/gl/reflection-probes.glsl.ts', why: 'the probe edit of the WebGL 2 forward text (zorzajs/reflection-probes)' },
  { path: 'src/occlusion/index.ts', why: 'the optional entry zorzajs/occlusion; the engine never loads it' },
  { path: 'src/render/occlusion-stats.ts', why: 'the options and figures of zorzajs/occlusion' },
  { path: 'src/render/occlusion.ts', why: 'hierarchical depth occlusion on WebGPU (zorzajs/occlusion)' },
  { path: 'shaders/occlusion.wgsl.ts', why: 'occlusion compute shaders (zorzajs/occlusion)' },
  { path: 'src/first-person/index.ts', why: 'the optional entry zorzajs/first-person; the engine never loads it' },
  { path: 'src/render/first-person-core.ts', why: 'the first-person layer: what both backends share (zorzajs/first-person)' },
  { path: 'src/render/first-person.ts', why: 'the first-person layer on WebGPU' },
  { path: 'src/render/gl/first-person.ts', why: 'the first-person layer on WebGL 2' },
  { path: 'src/render/first-person-shadow-core.ts', why: 'the shadows of a first-person layer: what both backends share, loaded with the first layer made with them' },
  { path: 'src/render/first-person-shadows.ts', why: 'the shadows of a first-person layer on WebGPU' },
  { path: 'src/render/gl/first-person-shadows.ts', why: 'the shadows of a first-person layer on WebGL 2' },
  { path: 'shaders/first-person-shadow.wgsl.ts', why: 'the world\'s shadow at one place for a first-person layer' },
  { path: 'shaders/first-person-depth.wgsl.ts', why: 'the first-person layer\'s depth rewrite (zorzajs/first-person)' },
  { path: 'src/render/screen-chain-plan.ts', why: 'screen pass lists (SceneOptions.screen): the plan' },
  { path: 'src/render/screen-chain-shared.ts', why: 'screen pass lists: what both backends share' },
  { path: 'src/render/screen-chain.ts', why: 'screen pass lists on WebGPU' },
  { path: 'src/render/gl/screen-chain.ts', why: 'screen pass lists on WebGL 2' },
  { path: 'src/render/texture-decode.ts', why: '3D texture decoding, fetched with the first scene runtime' },
  // Block-compressed textures: the format table, the checks and the uploads arrive only for content that has such a
  // texture (beside the texture upload). The pack reader derives what it needs from a format's name instead.
  { path: 'src/gpu/block-formats.ts', why: 'block-compressed texture formats, fetched for content that has them' },
  { path: 'src/asset/texture-variant-formats.ts', why: 'the packer\'s table of variant formats, which no reader loads' },
  { path: 'src/render/texture-blocks.ts', why: 'block-compressed texture checks, fetched for content that has such a texture' },
  { path: 'src/gpu/block-textures-webgpu.ts', why: 'block-compressed textures on WebGPU, fetched for content that has one' },
  { path: 'src/gpu/block-textures-gl.ts', why: 'block-compressed textures on WebGL 2, fetched for content that has one' },
  // Pictures compressed on the device while they load (TextureOptions.compress): each upload loads its backend's encoder.
  { path: 'src/render/texture-encoder-webgpu.ts', why: 'loads the WebGPU block encoder for pictures that ask to be compressed' },
  { path: 'src/render/gl/texture-encoder.ts', why: 'loads the WebGL 2 block encoder for pictures that ask to be compressed' },
  { path: 'src/render/texture-compress.ts', why: 'block formats and levels of pictures compressed at load' },
  { path: 'src/render/texture-compress-webgpu.ts', why: 'the WebGPU block encoder of pictures compressed at load' },
  { path: 'src/render/gl/texture-compress.ts', why: 'the WebGL 2 block encoder of pictures compressed at load' },
  { path: 'shaders/block-fit.wgsl.ts', why: 'the WebGPU block encoder: what its formats share' },
  { path: 'shaders/block-bc.wgsl.ts', why: 'the WebGPU block encoder: BC7 and BC5' },
  { path: 'shaders/block-astc.wgsl.ts', why: 'the WebGPU block encoder: ASTC 4 × 4' },
  { path: 'shaders/gl/block-fit.glsl.ts', why: 'the WebGL 2 block encoder: what its formats share' },
  { path: 'shaders/gl/block-bc.glsl.ts', why: 'the WebGL 2 block encoder: BC7 and BC5' },
  { path: 'shaders/gl/block-astc.glsl.ts', why: 'the WebGL 2 block encoder: ASTC 4 × 4' },
  { path: 'src/render/texture-sources.ts', why: '3D texture sources and their checks, fetched with the first scene runtime' },
  { path: 'src/render/texture-upload.ts', why: '3D texture uploads on WebGPU, fetched when a scene has textures' },
  { path: 'src/render/gl/texture-upload.ts', why: '3D texture uploads on WebGL 2, fetched when a scene has textures' },
  { path: 'src/render/typed-textures.ts', why: 'typed 3D and array textures: their checks and mips, fetched for content that has one' },
  { path: 'src/render/material-shaders.ts', why: 'custom material definitions (RFC 20 rung 2)' },
  { path: 'src/engine-edits.ts', why: 'scene edits (RFC 22): the editor and its queue' },
  { path: 'src/engine-frame-queue.ts', why: 'optional submission pacing and GPU completion' },
  { path: 'src/engine-views.ts', why: 'camera view lists and their lifecycle' },
  { path: 'src/engine-models.ts', why: 'model instances, only with loaded models' },
  { path: 'src/engine-model-copies.ts', why: 'the parts of a model whose meshes a pack kept once' },
  { path: 'src/engine-scene.ts', why: 'public scene methods, loaded on first createScene' },
  { path: 'src/scene/named.ts', why: 'records and names in scene content, resolved by createScene for content that has one' },
  { path: 'src/scene/groups.ts', why: 'scene groups and tags, loaded by createScene with SceneOptions.groups' },
  { path: 'src/scene/screen-object.ts', why: 'scene.screen, loaded by createScene with SceneOptions.screen' },
  { path: 'src/scene/light-object.ts', why: 'scene.lights, loaded with the scene methods' },
  { path: 'src/render/irradiance-grid.ts', why: 'Diffuse GI data is copied only in a scene with an irradiance grid' },
  { path: 'src/render/probe-boxes.ts', why: 'the optional entry zorzajs/probe-boxes; the engine never loads it' },
  { path: 'src/render/probe-boxes-webgpu.ts', why: 'WebGPU buffer and receiver text of irradiance probe boxes' },
  { path: 'src/render/gl/probe-boxes.ts', why: 'WebGL 2 texture and receiver text of irradiance probe boxes' },
  { path: 'src/render/probe-cells.ts', why: 'the cell table of box probes (zorzajs/probe-boxes, zorzajs/reflection-probes)' },
  { path: 'shaders/probe-cells.wgsl.ts', why: 'the walk over box probes around a point (zorzajs/probe-boxes)' },
  { path: 'shaders/gl/probe-cells.glsl.ts', why: 'the walk over box probes around a point (zorzajs/probe-boxes)' },
  { path: 'shaders/probe-boxes.wgsl.ts', why: 'WebGPU receiver of irradiance probe boxes' },
  { path: 'shaders/gl/probe-boxes.glsl.ts', why: 'WebGL 2 receiver of irradiance probe boxes' },
  { path: 'src/render/direct-pass.ts', why: 'drawing straight into the canvas, loaded only with PostSettings.directOutput on' },
  { path: 'src/render/irradiance-grid-webgpu.ts', why: 'WebGPU diffuse GI receiver storage' },
  { path: 'src/render/gl/irradiance-grid.ts', why: 'WebGL 2 diffuse GI receiver storage' },
  { path: 'shaders/irradiance-grid.wgsl.ts', why: 'WebGPU diffuse GI fragment sampling' },
  { path: 'shaders/gl/irradiance-grid.glsl.ts', why: 'WebGL 2 diffuse GI fragment sampling' },
  { path: 'src/render/volume-pass.ts', why: 'WebGPU volumetric media, loaded only when a scene declares a volume' },
  { path: 'src/render/gl/volume-pass.ts', why: 'WebGL 2 volumetric media, loaded only when a scene declares a volume' },
  { path: 'shaders/volume-glass.wgsl.ts', why: 'WebGPU volumetric transport through glass' },
  { path: 'shaders/gl/volume-glass.glsl.ts', why: 'WebGL 2 volumetric transport through glass' },
  { path: 'src/render/lobes.ts', why: 'the KHR material lobes, loaded by the first scene that declares one' },
  { path: 'src/render/gl/lobes.ts', why: 'WebGL 2 half of the KHR material lobes, loaded with them' },
  { path: 'src/render/lobe-layout.ts', why: 'the KHR lobes\' texture slots, loaded with them' },
  { path: 'shaders/lobes.wgsl.ts', why: 'WebGPU text of the KHR material lobes' },
  { path: 'shaders/gl/lobes.glsl.ts', why: 'WebGL 2 text of the KHR material lobes' },
  { path: 'shaders/sheen-albedo.ts', why: 'the sheen albedo table, loaded with the lobe texts' },
  { path: 'shaders/coat-glass.wgsl.ts', why: 'WebGPU clearcoat over glass, loaded by the first scene that declares one' },
  { path: 'shaders/gl/coat-glass.glsl.ts', why: 'WebGL 2 clearcoat over glass, loaded by the first scene that declares one' },
  { path: 'src/render/coat-glass.ts', why: 'WebGPU clearcoat over glass, loaded by the first scene that declares one' },
  { path: 'src/render/gl/coat-glass.ts', why: 'WebGL 2 clearcoat over glass, loaded by the first scene that declares one' },
  { path: 'src/render/material-options.ts', why: 'the checks and parameter regions of materials that are not plain (materials.ts isPlainMaterial), and later edits' },
  { path: 'src/render/coat.ts', why: 'clearcoat code only scenes with a coat need' },
  { path: 'shaders/coat.wgsl.ts', why: 'the WebGPU clearcoat text, loaded by the first scene with a coated material' },
  { path: 'src/scene/edits.ts', why: 'scene edits (RFC 22)' },
  { path: 'src/scene/edit-ledger.ts', why: 'scene edits (RFC 22): what an editable scene owns' },
  { path: 'src/render/edit-build.ts', why: 'construction state only for editable WebGPU scenes' },
  { path: 'src/render/edit-webgpu.ts', why: 'scene edits (RFC 22) on WebGPU' },
  { path: 'src/render/edit-dynamic.ts', why: 'scene edits (RFC 22): the dynamic set' },
  { path: 'src/render/edit-statics.ts', why: 'scene edits (RFC 22): statics' },
  { path: 'src/render/edit-arena.ts', why: 'scene edits (RFC 22): the mesh arena' },
  { path: 'src/render/edit-hook-streams.ts', why: 'scene edits (RFC 22): the vertex streams of hooks beside the arena pages' },
  { path: 'src/render/edit-grow.ts', why: 'scene edits (RFC 22): a growing material set' },
  { path: 'src/scene/mesh-picking.ts', why: 'triangle picking (MeshDesc.pick, SceneOptions.pick)' },
  { path: 'src/scene/instance-events.ts', why: 'pointer events of scene objects, loaded by the first on()' },
  { path: 'src/asset/merge-models.ts', why: 'loaded models merged into a scene (SceneContent.models)' },
  { path: 'src/scene/primitive-picking.ts', why: 'point and line picking (SceneOptions.lines)' },
  { path: 'src/scene/line-picking.ts', why: 'point and line picking (SceneOptions.lines)' },
  { path: 'src/scene/guides.ts', why: 'visual guides (Scene.createGuides)' },
  { path: 'src/render/line-pass.ts', why: '3D points and lines (SceneOptions.lines)' },
  { path: 'shaders/impostor-draw.wgsl.ts', why: 'baked impostors drawn in a scene (MaterialDesc.impostor)' },
  { path: 'src/render/impostor-checks.ts', why: 'baked impostors: where an impostor material may be drawn' },
  { path: 'shaders/impostor-view.wgsl.ts', why: 'baked impostors: the view math their text composes' },
  { path: 'shaders/lines.wgsl.ts', why: '3D points and lines (SceneOptions.lines)' },
  { path: 'src/render/gl/line-draw.ts', why: '3D points and lines on WebGL 2 (SceneOptions.lines)' },
  { path: 'shaders/gl/lines.glsl.ts', why: '3D points and lines on WebGL 2 (SceneOptions.lines)' },
  { path: 'src/render/lines.ts', why: '3D points and lines: packing a description into records' },
  { path: 'src/render/gl/bloom.ts', why: 'bloom and auto exposure on WebGL 2 (engine.post.bloom, autoExposure)' },
  { path: 'shaders/gl/bloom.glsl.ts', why: 'bloom and auto exposure on WebGL 2: their GLSL' },
  { path: 'src/render/gl/dof.ts', why: 'depth of field on WebGL 2 (engine.post.depthOfField)' },
  { path: 'shaders/gl/dof.glsl.ts', why: 'depth of field on WebGL 2: its GLSL' },
  { path: 'src/fx/particles-gl.ts', why: 'particles on WebGL 2 (SceneContent.particles)' },
  { path: 'shaders/gl/particles.glsl.ts', why: 'particles on WebGL 2: their GLSL' },
  { path: 'src/fx/particles.ts', why: 'particles on WebGPU (SceneContent.particles)' },
  { path: 'src/render/gl/edit-gl.ts', why: 'scene edits (RFC 22) on WebGL 2' },
  { path: 'src/render/gl/hooks.ts', why: 'portable hooks on WebGL 2 (RFC 20)' },
  { path: 'src/render/hook-engine-names.ts', why: 'portable hooks (RFC 20): the engine names a hook may not declare, written out for WebGL 2' },
  { path: 'src/render/gl/screen-hooks.ts', why: 'screen hooks on WebGL 2 (RFC 20)' },
  { path: 'src/gpu/hooks/wgsl-glsl.ts', why: 'portable hooks on WebGL 2: the WGSL to GLSL translator' },
  { path: 'src/gpu/hooks/glsl-reserved.ts', why: 'the words GLSL reserves, which hook names and instance fields (SceneOptions.instanceFields) may not be' },
  { path: 'src/scene/attachments-stretch.ts', why: 'attachments under per-axis instance scale (SceneOptions.stretch, statics with a per-axis scale)' },
  { path: 'src/gpu/hooks/wgsl-reserved.ts', why: 'the words WGSL reserves, which hook names and instance fields (SceneOptions.instanceFields) may not be' },
  { path: 'shaders/gl/taa.glsl.ts', why: 'TAA on WebGL 2' },
  { path: 'shaders/gl/impostor-draw.glsl.ts', why: 'baked impostors drawn in a scene on WebGL 2 (MaterialDesc.impostor)' },
  { path: 'shaders/gl/impostor-view.glsl.ts', why: 'baked impostors on WebGL 2: the view math their text composes' },
  { path: 'src/render/view-plan.ts', why: 'camera views (Engine.prepareViews): the plan of a view list' },
  { path: 'src/render/views-webgpu.ts', why: 'camera views (Engine.prepareViews) on WebGPU' },
  { path: 'src/render/gl/views-gl.ts', why: 'camera views (Engine.prepareViews) on WebGL 2' },
  { path: 'src/render/view-clip.ts', why: 'a clipped camera view (CameraView.clip)' },
  { path: 'src/render/view-values.ts', why: "a camera view's own values (CameraView.exposure, hookShared, screenParams, post)" },
  { path: 'src/render/gl/environment-bake.ts', why: 'custom environments on WebGL 2 (Engine.createEnvironment): the bake' },
  { path: 'shaders/gl/environment.glsl.ts', why: 'custom environments on WebGL 2: the bake\'s GLSL' },
  { path: 'src/render/instance-fields.ts', why: 'instance field layout and slot storage (SceneOptions.instanceFields)' },
  { path: 'src/render/instance-fields-stretched.ts', why: 'combined fields and per-axis instance scale' },
  { path: 'src/render/morph.ts', why: 'morph targets (MeshDesc.morph)' },
  { path: 'src/render/environment-source.ts', why: 'custom environments (Engine.createEnvironment): the checks of a source and its options' },
  { path: 'src/render/environment-bake.ts', why: 'custom environments on WebGPU (Engine.createEnvironment): the bake' },
  { path: 'src/render/hook-streams.ts', why: 'portable hooks (RFC 20): the vertex streams of hooks that read mesh attributes' },
  // A backend's own code that the other backend's start must not load.
  { path: 'src/gpu/gpu.ts', why: "the WebGPU device's start", from: NOT_WEBGPU },
  { path: 'src/render/materials-webgpu.ts', why: "WebGPU's material bind groups and set", from: NOT_WEBGPU },
  { path: 'src/render/environment-webgpu.ts', why: "WebGPU's frame environment textures and lightmaps", from: NOT_WEBGPU },
  { path: 'src/gpu/resources-webgpu.ts', why: "WebGPU's buffers, textures and query sets", from: [...NOT_WEBGPU, 'src/2d/index.ts', 'src/2d/webgl2.ts'] },
  { path: 'src/render/dynamic-draws-webgpu.ts', why: "WebGPU's dynamic set stores and draw groups", from: NOT_WEBGPU },
  { path: 'src/render/meshes-webgpu.ts', why: "WebGPU's mesh arena buffers", from: NOT_WEBGPU },
  { path: 'src/render/frame-uniforms-webgpu.ts', why: "WebGPU's frame uniform buffer", from: NOT_WEBGPU },
  { path: 'src/render/lights-webgpu.ts', why: "WebGPU's light list buffer", from: NOT_WEBGPU },
  { path: 'src/render/draw-list-webgpu.ts', why: "WebGPU's draw encoding", from: NOT_WEBGPU },
  { path: 'src/gpu/gl.ts', why: "WebGL 2's context record and programs, which arrive with its renderer", from: NOT_WEBGL2 },
  { path: 'src/gpu/resources-gl.ts', why: "WebGL 2's buffers, textures and renderbuffers", from: NOT_WEBGL2 },
  { path: 'src/render/gl/hook-tools-gl.ts', why: "WebGL 2's hook translation loader", from: NOT_WEBGL2 },
  { path: 'src/gpu/gl/struct-glsl.ts', why: 'shared WebGL 2 block and table generator', from: NOT_WEBGL2 },
  { path: 'src/render/gl/struct-glsl.ts', why: "WebGL 2's GLSL forms of the engine's structs", from: NOT_WEBGL2 },
];
/**
 * Code whose results must be bit-identical on every machine and browser (§12). Not listed, though
 * they mention determinism: src/input/ (a replay reproduces a run "through the same code", and
 * gestures and look use atan2 and hypot) and src/anim/compress.ts (deterministic on one engine; it
 * uses asin and hypot). Their claims are about one JavaScript engine, not §12's.
 */
export const DETERMINISTIC: readonly { path: string; why: string }[] = [
  { path: 'src/physics/', why: '§12: the step path uses only + − × ÷ and Math.sqrt' },
  { path: 'src/physics2d/', why: '§12: the XY step and snapshot replay are deterministic' },
  { path: 'src/navigation/', why: '§12: a game may replay the routes its characters walk' },
  { path: 'src/cloth/', why: '§12: cloth rest points, motion, level of detail and surface frames must replay identically' },
  { path: 'src/core/math/deterministic-angle.ts', why: '§12: both solvers use the same deterministic angle reduction' },
  { path: 'src/asset/pack-format.ts', why: '§3: its quantisers run in the Node packer and in every browser\'s reader, which must agree bit for bit' },
  { path: 'src/asset/pack-codec.ts', why: '§3: its quantisers run in the Node packer and in every browser\'s reader, which must agree bit for bit' },
  { path: 'src/asset/pack-toc.ts', why: '§3: its quantisers run in the Node packer and in every browser\'s reader, which must agree bit for bit' },
  { path: 'src/asset/pack-clip-codec.ts', why: '§3: its quantisers run in the Node packer and in every browser\'s reader, which must agree bit for bit' },
  { path: 'src/asset/pack-toc-check.ts', why: '§3: its quantisers run in the Node packer and in every browser\'s reader, which must agree bit for bit' },
  { path: 'src/core/math/octahedral.ts', why: '`3: the packer and renderer share the snorm16 vertex conversions' },
  { path: 'src/core/math/round-step.ts', why: '§3: the position quantisers of the packer and of the renderer\'s vertex encoder round with it' },
  { path: 'src/core/math/grid-corner.ts', why: '§3: the packer and the renderer\'s vertex encoder place the decode box of a shared grid with it' },
];

/**
 * Math members allowed in deterministic code: sqrt, which §12 names, and the functions ECMA-262
 * specifies exactly (IEEE operations or integer results), whose results cannot differ between
 * engines; and the constants. sin, cos, tan, their inverses and hyperbolic forms, exp, expm1, log,
 * log1p, log2, log10, pow, cbrt and hypot are approximated by each engine and are not allowed.
 */
export const MATH_ALLOWED: ReadonlySet<string> = new Set([
  'sqrt', 'abs', 'sign', 'min', 'max', 'floor', 'ceil', 'round', 'trunc', 'fround', 'imul', 'clz32',
  'PI', 'E', 'LN2', 'LN10', 'LOG2E', 'LOG10E', 'SQRT1_2', 'SQRT2',
]);

/** Globals a browser has and Node 24 does not (navigator is checked by member: Node has a small one). */
export const BROWSER_GLOBALS: ReadonlySet<string> = new Set([
  'window', 'document', 'location', 'history', 'localStorage', 'sessionStorage', 'indexedDB', 'requestAnimationFrame',
  'cancelAnimationFrame', 'requestIdleCallback', 'devicePixelRatio', 'innerWidth', 'innerHeight', 'matchMedia', 'getComputedStyle',
  'createImageBitmap', 'OffscreenCanvas', 'ImageBitmap', 'ImageData', 'Image', 'Audio', 'AudioContext', 'OfflineAudioContext',
  'webkitAudioContext', 'AudioWorkletNode', 'ResizeObserver', 'IntersectionObserver', 'MutationObserver', 'PointerEvent',
  'KeyboardEvent', 'MouseEvent', 'WheelEvent', 'TouchEvent', 'GamepadEvent', 'Worker', 'GPUBufferUsage', 'GPUTextureUsage',
  'GPUShaderStage', 'GPUMapMode', 'GPUColorWrite',
]);
const BROWSER_PATTERN = /^(HTML|SVG)\w*Element$/;
/** Members of Node's own navigator: anything else on navigator is the browser's. */
const NODE_NAVIGATOR: ReadonlySet<string> = new Set(['hardwareConcurrency', 'language', 'languages', 'platform', 'userAgent']);

/** Directories read, relative to the root. Anything under a directory starting with '.', node_modules and dist is skipped. */
export const ROOTS: readonly string[] = ['src', 'shaders', 'tools', 'examples', 'test', 'bench'];

export interface Violation {
  readonly file: string;
  readonly line: number;
  readonly rule: string;
  readonly message: string;
}

interface SourceFile {
  readonly path: string;
  readonly module: string;
  readonly globals: readonly [string, number][];
  readonly imports: readonly (ImportRef & { readonly target: string | null })[];
}

/** The module a root-relative path belongs to: src/<dir>, src/<file>, or the top-level directory. */
export function moduleOf(path: string): string {
  const parts = path.split('/');
  if (parts[0] === 'src') return parts.length === 2 ? path : `src/${parts[1]}`;
  return parts[0];
}

function listFiles(root: string): string[] {
  const files: string[] = [];
  const walk = (dir: string): void => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.') || e.name === 'node_modules' || e.name === 'dist') continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.ts') && !e.name.endsWith('.d.ts')) files.push(p);
    }
  };
  for (const r of ROOTS) walk(join(root, r));
  return files.sort();
}

const posix = (p: string): string => p.split(sep).join('/');

/** Line of the first error Node reports while stripping, from the stack frame it adds (as tools/build.ts reads it). */
function stripError(e: unknown): { line: number; message: string } {
  const err = e as { code?: string; message?: string; stack?: string };
  const frame = /^:(\d+)\n/m.exec(err.stack ?? '');
  const reason = err.code === 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX' ? 'TypeScript that type stripping cannot erase' : 'syntax type stripping cannot read';
  return { line: frame ? Number(frame[1]) : 1, message: `${reason}: ${(err.message ?? String(e)).split('\n')[0]}` };
}

/** A file's own findings, which depend on its path, its text and the deterministic entry that covers it only. */
interface LoadedFile {
  readonly file: SourceFile;
  readonly violations: readonly Violation[];
}

/**
 * Parsed files by path, deterministic reason and text, for callers that check many trees that differ in a few files
 * (the mutation tests): a file whose text is unchanged is not parsed again. Keep one per process; it holds every text.
 */
export type ParseCache = Map<string, LoadedFile>;

function loadFile(root: string, abs: string, deterministic: CheckOptions['deterministic'], cache: ParseCache | undefined): LoadedFile {
  const path = posix(relative(root, abs));
  const code = readFileSync(abs, 'utf8');
  const det = deterministic?.find(d => path === d.path || (d.path.endsWith('/') && path.startsWith(d.path)));
  const key = cache && `${path}\0${det ? det.why : ''}\0${code}`;
  const hit = key === undefined ? undefined : cache!.get(key);
  if (hit) return hit;
  const violations: Violation[] = [];
  const source = parseSource(code);
  const imports = findImports(source).map(ref => ({
    ...ref,
    target: ref.specifier.startsWith('./') || ref.specifier.startsWith('../')
      ? posix(relative(root, resolve(dirname(abs), ref.specifier))) : null,
  }));
  let runtime = source;
  try {
    runtime = parseSource(stripTypeScriptTypes(code, { mode: 'strip' }));
  } catch (e) {
    const { line, message } = stripError(e);
    violations.push({ file: path, line, rule: 'erasable', message: `${message} (§1: erasable TypeScript only)` });
  }
  const declared = new Set<string>();
  const globals: [string, number][] = [];
  const shaderCode = path !== 'shaders/edit-text.ts' && (path.startsWith('shaders/') || path.startsWith('src/render/'));
  walkSource(runtime, node => {
    if (ts.isDecorator(node)) violations.push({ file: path, line: lineOf(node), rule: 'erasable', message: 'a decorator (§1: erasable TypeScript only)' });
    if (det) {
      const message = determinismIssue(node);
      if (message) violations.push({ file: path, line: lineOf(node), rule: 'determinism', message: `${message}; ${det.why}` });
    }
    if (shaderCode && ts.isCallExpression(node)) {
      const access = node.expression;
      const name = ts.isPropertyAccessExpression(access) ? access.name.text
        : ts.isElementAccessExpression(access) && ts.isStringLiteral(access.argumentExpression) ? access.argumentExpression.text : null;
      if (name === 'replace' || name === 'replaceAll') {
        violations.push({ file: path, line: lineOf(node), rule: 'shader-edit', message: 'use editText from shaders/edit-text.ts with an expected anchor count' });
      }
    }
    if (!ts.isIdentifier(node)) return;
    if (isDeclaredName(node)) declared.add(node.text);
    if (!isReference(node)) return;
    if (node.text === 'navigator' ? !NODE_NAVIGATOR.has(memberOf(node) ?? '') : BROWSER_GLOBALS.has(node.text) || BROWSER_PATTERN.test(node.text)) {
      globals.push([node.text, lineOf(node)]);
    }
  });
  const loaded = { file: { path, module: moduleOf(path), imports, globals: globals.filter(([name]) => !declared.has(name)) }, violations };
  if (key !== undefined) cache!.set(key, loaded);
  return loaded;
}

// ---------------------------------------------------------------------------
// Rules

/** The edges of `from`'s module that admit an import of `target` by file `file`. */
function matching(table: Readonly<Record<string, readonly Edge[]>>, file: string, fromModule: string, target: string): Edge[] {
  const toModule = moduleOf(target);
  return (table[fromModule] ?? []).filter(e => {
    if (e.from && !e.from.includes(file)) return false;
    if (e.to === '*') return true;
    if (e.to === 'src/*') return toModule.startsWith('src/');
    if (e.to.endsWith('.ts')) return e.to === target;
    return e.to === toModule;
  });
}

/** Cycles of the table (modules, without back edges): the stated direction must itself be a partial order. */
export function tableCycles(table: Readonly<Record<string, readonly Edge[]>>): string[][] {
  const graph = new Map<string, Set<string>>();
  for (const [from, edges] of Object.entries(table)) {
    const set = graph.get(from) ?? new Set<string>();
    graph.set(from, set);
    for (const e of edges) {
      if (e.back || e.to === '*' || e.to === 'src/*') continue;
      const to = e.to.endsWith('.ts') ? moduleOf(e.to) : e.to;
      if (to !== from) set.add(to);
    }
  }
  return stronglyConnected(graph).filter(c => c.length > 1);
}

/** Tarjan's strongly connected components. */
function stronglyConnected(graph: ReadonlyMap<string, ReadonlySet<string>>): string[][] {
  const index = new Map<string, number>(), low = new Map<string, number>(), onStack = new Set<string>();
  const stack: string[] = [], out: string[][] = [];
  let next = 0;
  const visit = (v: string): void => {
    index.set(v, next); low.set(v, next); next++;
    stack.push(v); onStack.add(v);
    for (const w of graph.get(v) ?? []) {
      if (!index.has(w)) { visit(w); low.set(v, Math.min(low.get(v)!, low.get(w)!)); }
      else if (onStack.has(w)) low.set(v, Math.min(low.get(v)!, index.get(w)!));
    }
    if (low.get(v) === index.get(v)) {
      const scc: string[] = [];
      let w: string;
      do { w = stack.pop()!; onStack.delete(w); scc.push(w); } while (w !== v);
      out.push(scc.sort());
    }
  };
  for (const v of [...graph.keys()].sort()) if (!index.has(v)) visit(v);
  return out;
}

function isDeclaredName(node: ts.Identifier): boolean {
  const p = node.parent;
  return (ts.isVariableDeclaration(p) || ts.isBindingElement(p) || ts.isFunctionDeclaration(p) || ts.isClassDeclaration(p)
    || ts.isImportClause(p) || ts.isImportSpecifier(p) || ts.isNamespaceImport(p)) && p.name === node;
}

function isReference(node: ts.Identifier): boolean {
  const p = node.parent;
  return !((ts.isPropertyAccessExpression(p) || ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p)) && p.name === node)
    && !ts.isLabeledStatement(p) && !ts.isBreakStatement(p) && !ts.isContinueStatement(p);
}

function memberOf(node: ts.Identifier): string | undefined {
  const p = node.parent;
  return ts.isPropertyAccessExpression(p) && p.expression === node ? p.name.text : undefined;
}

/** The determinism rule for one node of type-stripped code (test/physics/engine-independence.test.ts reuses it). */
export function determinismIssue(node: ts.Node): string | undefined {
  if (node.kind === ts.SyntaxKind.AsteriskAsteriskToken || node.kind === ts.SyntaxKind.AsteriskAsteriskEqualsToken) {
    return `\`${node.getText()}\` (Math.pow: approximated differently by each engine)`;
  }
  if (!ts.isIdentifier(node) || !isReference(node)) return;
  if (node.text === 'Math') {
    const member = memberOf(node);
    if (!member) return 'Math used other than as Math.<allowed member> (an alias, destructuring or computed access hides which function runs)';
    if (!MATH_ALLOWED.has(member)) return `Math.${member} (allowed: ${[...MATH_ALLOWED].filter(m => m === m.toLowerCase()).join(', ')})`;
  }
  if (node.text === 'Date' || node.text === 'performance') return `${node.text} (time is an input, not something the deterministic path reads)`;
  if (node.text === 'crypto') return 'crypto (randomness)';
}

export interface CheckOptions {
  readonly modules?: Readonly<Record<string, readonly Edge[]>>;
  readonly deterministic?: readonly { path: string; why: string }[];
  readonly start?: readonly string[];
  readonly lazy?: readonly LazyModule[];
  /** Reuses files parsed by an earlier call with the same cache; the result is the same as without it. */
  readonly cache?: ParseCache;
}

export interface CheckResult {
  readonly files: number;
  readonly imports: number;
  readonly typeOnly: number;
  readonly violations: Violation[];
}

/** Runs every rule over the sources under `root`. */
export function checkArchitecture(root: string, options: CheckOptions = {}): CheckResult {
  const table = options.modules ?? MODULES;
  const deterministic = options.deterministic ?? DETERMINISTIC;
  const violations: Violation[] = [];
  const manifest = join(root, 'package.json');
  const pkg = (existsSync(manifest) ? JSON.parse(readFileSync(manifest, 'utf8')) : {}) as { devDependencies?: Record<string, string>; exports?: Record<string, unknown> };
  const devPackages = new Set(Object.keys(pkg.devDependencies ?? {}));
  const files = listFiles(root).map(f => {
    const loaded = loadFile(root, f, deterministic, options.cache);
    violations.push(...loaded.violations);
    return loaded.file;
  });
  const byPath = new Map(files.map(f => [f.path, f]));
  let imports = 0, typeOnly = 0;

  for (const cycle of tableCycles(table)) {
    violations.push({ file: 'tools/check-architecture.ts', line: 1, rule: 'cycle', message: `the table lets these modules import each other: ${cycle.join(' ↔ ')}` });
  }

  for (const f of files) {
    const browser = BROWSER_CODE.some(p => f.path.startsWith(p));
    for (const r of f.imports) {
      imports++;
      if (r.typeOnly) typeOnly++;
      const at = (rule: string, message: string): void => { violations.push({ file: f.path, line: r.line, rule, message }); };
      if (r.target === null) {
        if (r.specifier.startsWith('node:')) {
          if (browser) at('node', `'${r.specifier}' in browser code (§3: src/ never imports node: modules)`);
        } else if (r.specifier.startsWith('/') || /^[a-z]+:/i.test(r.specifier)) {
          at('package', `'${r.specifier}': absolute and URL specifiers are not modules of this repository`);
        } else if (!f.path.startsWith('bench/')) {
          const pkg = r.specifier.split('/').slice(0, r.specifier.startsWith('@') ? 2 : 1).join('/');
          if ((f.module === 'tools' || f.module === 'test') && devPackages.has(pkg)) continue;
          at('package', `'${r.specifier}' is a package (§1: zero runtime dependencies${browser ? '' : '; Node builtins are imported as node:…'})`);
        }
        continue;
      }
      // new URL('…', import.meta.url) names any file (a worker, a .wasm, a directory): only a .ts one is a module edge.
      if (r.form === 'url' && !r.specifier.endsWith('.ts')) continue;
      if (!r.specifier.endsWith('.ts')) { at('extension', `'${r.specifier}': relative imports end in .ts (§1)`); continue; }
      // A static import of a missing file fails at load; a dynamic one may be a branch for a module still to come.
      const exists = byPath.has(r.target) || existsSync(join(root, r.target));
      if (!exists && (r.form === 'import' || r.form === 'export')) { at('extension', `'${r.specifier}' names no file`); continue; }
      if (!exists) continue;
      const toModule = moduleOf(r.target);
      if (toModule === f.module) continue;
      const edges = matching(table, f.path, f.module, r.target);
      const shaderTable = f.module === 'shaders' && toModule === 'src/render' && !SHADER_TABLES.includes(r.target);
      if (edges.length === 0 || shaderTable) {
        const allowed = (table[f.module] ?? []).map(e => e.to + (e.typeOnly ? ' (type only)' : '')).join(', ') || 'nothing outside itself';
        at('direction', table[f.module] === undefined
          ? `${f.module} has no row in the module table (tools/check-architecture.ts); add it with what §3 lets it import`
          : `${f.module} may not import ${r.target} (§3; ${f.module} may import: ${shaderTable ? 'the render tables listed in SHADER_TABLES' : allowed})`);
      } else if (!r.typeOnly && edges.every(e => e.typeOnly)) {
        at('type-only', `${f.module} may import ${r.target} with import type only (${edges[0].why})`);
      }
    }

    if (f.module === 'tools') {
      for (const [name, line] of f.globals) violations.push({ file: f.path, line, rule: 'browser', message: `\`${name}\` is a browser global (§3: tools/ never uses browser-only modules)` });
    }
  }

  // tools/ → anything it reaches through runtime imports that uses a browser global.
  for (const f of files) {
    if (f.module !== 'tools') continue;
    for (const r of f.imports) {
      if (r.typeOnly || r.target === null || moduleOf(r.target) === 'tools') continue;
      // Breadth-first over runtime imports, keeping the path for the message.
      const seen = new Set<string>([r.target]);
      const queue: string[][] = [[r.target]];
      let found: { chain: string[]; use: [string, number] } | null = null;
      while (queue.length > 0 && found === null) {
        const chain = queue.shift()!;
        const here = chain[chain.length - 1];
        const use = here.startsWith('tools/') ? undefined : byPath.get(here)?.globals[0];
        if (use) { found = { chain, use }; break; }
        for (const next of byPath.get(here)?.imports ?? []) {
          if (next.typeOnly || next.target === null || seen.has(next.target)) continue;
          seen.add(next.target);
          queue.push([...chain, next.target]);
        }
      }
      if (found) {
        violations.push({
          file: f.path, line: r.line, rule: 'browser',
          message: `reaches ${found.chain.join(' → ')}, which uses \`${found.use[0]}\` (line ${found.use[1]}) (§3: tools/ never imports browser-only modules)`,
        });
      }
    }
  }

  // A package entry, or WebGL 2 code, that loads a WGSL module through static imports, and 2D WebGPU code that loads
  // a GLSL module. Dynamic imports are where a backend's renderer is loaded once chosen, and import type loads nothing;
  // `import { type A }` still loads A's module.
  function staticChain(start: string, target: RegExp): { chain: string[]; line: number } | null {
    // Breadth-first, so the chain reported is a shortest one; `line` is the start's import that begins it.
    const seen = new Set<string>([start]);
    const queue: { chain: string[]; line: number }[] = [{ chain: [start], line: 1 }];
    while (queue.length > 0) {
      const { chain, line } = queue.shift()!;
      const here = chain[chain.length - 1];
      if (target.test(here)) return { chain, line };
      for (const next of byPath.get(here)?.imports ?? []) {
        if (next.typeOnly || next.target === null || (next.form !== 'import' && next.form !== 'export') || seen.has(next.target)) continue;
        seen.add(next.target);
        queue.push({ chain: [...chain, next.target], line: chain.length === 1 ? next.line : line });
      }
    }
    return null;
  }
  const entries = Object.values(pkg.exports ?? {}).filter((p): p is string => typeof p === 'string' && p.startsWith('./src/')).map(p => p.slice(2));
  for (const start of new Set([...entries, ...files.filter(f => GL_CODE.some(p => f.path.startsWith(p))).map(f => f.path)])) {
    const found = byPath.has(start) ? staticChain(start, WGSL_MODULE) : null;
    if (found) {
      violations.push({
        file: start, line: found.line, rule: 'backend',
        message: `loads ${found.chain.slice(1).join(' → ')} through static imports (§3: package entries and WebGL 2 code load no WGSL; the WebGPU renderers arrive by dynamic import)`,
      });
    }
  }
  for (const start of WEBGPU_2D_CODE) {
    const found = byPath.has(start) ? staticChain(start, GLSL_MODULE) : null;
    if (found) {
      violations.push({
        file: start, line: found.line, rule: 'backend',
        message: `loads ${found.chain.slice(1).join(' → ')} through static imports (§3: the 2D WebGPU renderer loads no GLSL; WebGL 2 code arrives by dynamic import)`,
      });
    }
  }

  // An opt-in subsystem that a WebGPU start loads through static imports. Breadth-first from each start, so each
  // module's chain is a shortest one; a pending module is only listed, until nothing loads it statically.
  const lazy = options.lazy ?? LAZY;
  const lazyByPath = new Map(lazy.map(l => [l.path, l]));
  const reached = new Set<string>();
  for (const start of options.start ?? START) {
    if (!byPath.has(start)) continue;
    const seen = new Set<string>([start]);
    const queue: { chain: string[]; line: number }[] = [{ chain: [start], line: 1 }];
    while (queue.length > 0) {
      const { chain, line } = queue.shift()!;
      const here = chain[chain.length - 1];
      const entry = lazyByPath.get(here);
      if (entry && chain.length > 1 && (entry.from === undefined || entry.from.includes(start))) {
        reached.add(here);
        if (entry.pending === undefined) {
          violations.push({
            file: start, line, rule: 'lazy',
            message: entry.from === undefined
              ? `loads ${chain.slice(1).join(' → ')} through static imports (${entry.why} is opt-in: import it dynamically once a scene declares it)`
              : `loads ${chain.slice(1).join(' → ')} through static imports (${entry.why} loads only where that backend starts: import it dynamically there)`,
          });
        }
      }
      for (const next of byPath.get(here)?.imports ?? []) {
        if (next.typeOnly || next.target === null || (next.form !== 'import' && next.form !== 'export') || seen.has(next.target)) continue;
        seen.add(next.target);
        queue.push({ chain: [...chain, next.target], line: chain.length === 1 ? next.line : line });
      }
    }
  }
  for (const l of lazy) {
    if (l.pending !== undefined && byPath.has(l.path) && !reached.has(l.path)) {
      violations.push({ file: 'tools/check-architecture.ts', line: 1, rule: 'lazy', message: `${l.path} is no longer loaded statically by a WebGPU start: drop its pending (${l.pending})` });
    }
  }

  // Cycles of runtime imports between files.
  const graph = new Map<string, Set<string>>();
  for (const f of files) {
    const set = new Set<string>();
    for (const r of f.imports) if (!r.typeOnly && r.target !== null && byPath.has(r.target)) set.add(r.target);
    graph.set(f.path, set);
  }
  for (const scc of stronglyConnected(graph)) {
    const self = scc.length === 1 && graph.get(scc[0])!.has(scc[0]);
    if (scc.length < 2 && !self) continue;
    const members = new Set(scc);
    for (const path of scc) {
      for (const r of byPath.get(path)!.imports) {
        if (!r.typeOnly && r.target !== null && members.has(r.target)) {
          violations.push({ file: path, line: r.line, rule: 'cycle', message: `runtime import of ${r.target} closes a cycle: ${scc.join(' → ')}` });
        }
      }
    }
  }

  violations.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule));
  return { files: files.length, imports, typeOnly, violations };
}

/** The table's recorded exceptions, for the summary. */
export function exceptions(table: Readonly<Record<string, readonly Edge[]>> = MODULES): string[] {
  const out: string[] = [];
  for (const [from, edges] of Object.entries(table)) {
    for (const e of edges) if (e.exception) out.push(`${from} → ${e.to}${e.typeOnly ? ' (type only)' : ''}${e.back ? ' [against the direction]' : ''}: ${e.why}`);
  }
  return out;
}

function main(): number {
  const { values } = parseArgs({ options: { root: { type: 'string' }, exceptions: { type: 'boolean', default: false } } });
  const root = resolve(values.root ?? join(dirname(fileURLToPath(import.meta.url)), '..'));
  if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) {
    console.error(`check-architecture: ${root} is not a directory`);
    return 2;
  }
  const result = checkArchitecture(root);
  for (const v of result.violations) console.log(`${v.file}:${v.line}: ${v.rule}: ${v.message}`);
  const pending = LAZY.filter(l => l.pending !== undefined);
  if (values.exceptions) {
    for (const e of exceptions()) console.log(`exception: ${e}`);
    for (const l of pending) console.log(`pending lazy: ${l.path} (${l.why}): ${l.pending}`);
  }
  const n = result.violations.length;
  console.log(`check-architecture: ${result.files} files, ${result.imports} imports (${result.typeOnly} type-only), ${exceptions().length} recorded exceptions and ${pending.length} pending lazy modules (--exceptions lists them), ${n} violation${n === 1 ? '' : 's'}`);
  return n === 0 ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main();
