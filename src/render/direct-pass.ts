// Drawing straight into the canvas: the main pass of a frame that needs nothing from the HDR scene colour. Such a frame
// draws its solids with FRAME_DIRECT pipelines (forward-frame.ts), whose fragments tone-map and dither their own colour
// as the output pass would, into a multisampled target of the canvas's format that resolves into the canvas, so the
// frame has no HDR scene target, no post chain and no output pass. A frame that needs any of them (a post effect, a
// screen hook, a camera view, glass, blended items, lines, particles, a transparent canvas, a render scale below 1)
// draws the HDR way, with the same scene: the renderer decides each frame (renderFrame), and both ways stay compiled.
//
// Exact against the HDR way except where the MSAA resolve averages colours: the HDR way averages scene radiance and
// tone-maps the average, this way tone-maps each sample's colour and averages those (as engines that tone-map in the
// material do), so antialiased edges differ slightly. Elsewhere the two agree to 1 step with an rgba16float scene
// target and to 3 with rg11b10ufloat, whose 6- and 5-bit mantissas round the HDR way's radiance before it is
// tone-mapped: there the direct way is the more accurate (examples/direct-check measures both).
//
// What a scene needs to draw this way (compileDirect): the tier renders at full size, the scene is neither editable,
// transparent, lit by lines nor fogged in display space, and every forward variant it can draw is an opaque or mask
// variant whose text FRAME_DIRECT can wrap. This module and that text load only for a game with directOutput on. A
// scene built with it on compiles its FRAME_DIRECT pipelines and records their bundles as part of its load; one that
// meets the setting later does both in the background (prepareDirect) and draws the HDR way until they are ready.
// Either way no frame compiles. Each way makes
// its colour targets on its first frame (and on resize) and keeps them; the depth target is one for both ways once the
// HDR way's exists at the canvas's size (resizeDirectPass), so after both have run there is one depth, not two.

import { issueChecked } from '../gpu/pipeline-cache.ts';
import { releaseTexture, type GpuMemory } from '../gpu/resources.ts';
import { createTexture } from '../gpu/resources-webgpu.ts';
import type { DrawResources } from './draw-list.ts';
import { encodeDraws } from './draw-list-webgpu.ts';
import type { DynamicSet } from './dynamic-draws.ts';
import { directVariantsOk, directWgsl } from './forward-direct-text.ts';
import { FRAME_DIRECT } from './forward-frame.ts';
import { DEPTH_FORMAT, ensureForwardVariants, pipelinesFor, type ForwardPipelines } from './forward-pipelines.ts';
import type { PipelineTable } from './pipeline-table.ts';
import type { PostChain } from './post-chain.ts';
import { depthTargetDesc, type RenderTargets } from './targets.ts';
import { executeBatched, type ChunkVisibility, type ForwardPass } from './forward-pass.ts';
import type { Renderer, RenderScene } from './renderer.ts';
import type { StaticWorld } from './static-world.ts';
import { joinSceneLine } from './scene-line.ts';

/** The renderer's canvas pass for frames drawn straight into the canvas. */
export interface DirectPass {
  readonly format: GPUTextureFormat;
  readonly sampleCount: number;
  /** Canvas size the targets were allocated for (0 before the first such frame). */
  width: number;
  height: number;
  /** The multisampled colour target of the canvas's format (null without MSAA: the pass draws into the canvas). */
  msaa: GPUTexture | null;
  msaaView: GPUTextureView | null;
  /** The pass's own depth target: only while the HDR way's cannot be used (resizeDirectPass), else null. */
  depth: GPUTexture | null;
  depthView: GPUTextureView | null;
  readonly color: GPURenderPassColorAttachment;
  readonly depthAttachment: GPURenderPassDepthStencilAttachment;
  readonly desc: GPURenderPassDescriptor;
}

/** A scene that can draw straight into the canvas: its FRAME_DIRECT pipelines, bundles and draw resources. */
export interface DirectScene {
  /** The scene's frame set with FRAME_DIRECT. */
  readonly frame: number;
  /** Per static chunk, its opaque bundle recorded with the FRAME_DIRECT pipelines (null: the chunk has none). */
  readonly bundles: (GPURenderBundle | null)[];
  /** The scene's dynamic draw resources with the FRAME_DIRECT pipelines (bind groups kept in step each frame). */
  readonly resources: DrawResources;
  /** The renderer's canvas pass, one for all its scenes. */
  readonly pass: DirectPass;
  /** What a frame calls: the renderer imports none of this module. */
  readonly code: typeof CODE;
}

const passes = new WeakMap<Renderer, DirectPass>();

/**
 * Compiles `variants` for drawing straight into the canvas, or null when one of them cannot be drawn there. Starts
 * the compiles before it returns, so the caller's load bracket covers them.
 */
export function compileDirect(fp: ForwardPipelines, variants: Iterable<number>, frameSet: number): Promise<void> | null {
  if (!directVariantsOk(fp, variants)) return null;
  fp.directText = directWgsl;
  return ensureForwardVariants(fp, variants, frameSet | FRAME_DIRECT);
}

/** Milliseconds of bundle recording one task does when the scene is already being drawn: 19 200 statics take about 10. */
const RECORD_SLICE_MS = 4;

/**
 * What `scene` draws straight into the canvas with, once compileDirect has settled. Records the chunks' bundles that
 * `bundles` does not hold yet.
 */
export function directScene(r: Renderer, scene: RenderScene, bundles: (GPURenderBundle | null)[] = []): DirectScene {
  const frame = scene.frameSet | FRAME_DIRECT, pipelines = pipelinesFor(r.forward, frame);
  let pass = passes.get(r);
  if (pass === undefined) passes.set(r, pass = initDirectPass(r.gpu.format, r.forward.sampleCount, r.timer.writes[0])); // the main pass's slot (renderer.ts PASS_MAIN)
  return {
    frame, pass, code: CODE,
    bundles: recordDirectBundles(r.device, scene.world, pipelines, r.forward.canvasFormat, r.forward.sampleCount, bundles),
    resources: { ...scene.dynamicResources, pipelines },
  };
}

/** compileDirect and directScene for a scene already built: nothing is late, and a destroyed scene gets nothing. */
export async function prepareDirect(r: Renderer, scene: RenderScene): Promise<void> {
  // It compiles and records for the scene's frame set across tasks: no other load may move the scene meanwhile.
  const place = joinSceneLine(scene);
  try {
    if (place.ahead !== null) await place.ahead;
    await prepareNow(r, scene);
  } finally {
    place.leave();
  }
}

async function prepareNow(r: Renderer, scene: RenderScene): Promise<void> {
  const variants = scene.directVariants;
  if (variants === null || scene.mem.released) return;
  // A camera view prepared meanwhile adds variants (view-unjitter-webgpu.ts): compile until there is none new.
  for (let compiled = 0; compiled !== variants.size;) {
    compiled = variants.size;
    let ok = true;
    await issueChecked(r.cache, () => {
      const made = compileDirect(r.forward, variants, scene.frameSet);
      ok = made !== null;
      return made ?? Promise.resolve();
    });
    if (!ok || scene.mem.released || r.mem.released) return;
  }
  // The scene is on screen: record a few milliseconds' worth and let a frame be drawn, so that none waits for all the
  // chunks. Only an editable scene changes its chunks, and none draws straight in.
  const bundles: (GPURenderBundle | null)[] = [];
  const pipelines = pipelinesFor(r.forward, scene.frameSet | FRAME_DIRECT);
  for (;;) {
    recordDirectBundles(r.device, scene.world, pipelines, r.forward.canvasFormat, r.forward.sampleCount, bundles, performance.now() + RECORD_SLICE_MS);
    if (bundles.length === scene.world.chunkCount) break;
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (scene.mem.released || r.mem.released) return;
  }
  scene.direct = directScene(r, scene, bundles);
}

export function initDirectPass(format: GPUTextureFormat, sampleCount: number, timestampWrites: GPURenderPassTimestampWrites | undefined): DirectPass {
  const color: GPURenderPassColorAttachment = {
    view: undefined as unknown as GPUTextureView, resolveTarget: undefined, clearValue: { r: 0, g: 0, b: 0, a: 1 }, loadOp: 'clear',
    // MSAA samples only live in tile memory; the resolve into the canvas is what is kept.
    storeOp: sampleCount > 1 ? 'discard' : 'store',
  };
  const depthAttachment: GPURenderPassDepthStencilAttachment = {
    view: undefined as unknown as GPUTextureView, depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'discard',
  };
  const desc: GPURenderPassDescriptor = { label: 'forward direct', colorAttachments: [color], depthStencilAttachment: depthAttachment };
  if (timestampWrites) desc.timestampWrites = timestampWrites;
  return { format, sampleCount, width: 0, height: 0, msaa: null, msaaView: null, depth: null, depthView: null, color, depthAttachment, desc };
}

/**
 * Fits the pass's targets to a canvas of `width` × `height`, each frame drawn this way: the colour target on the
 * first such frame and on a resize, and the depth. The depth is the HDR way's (`hdr`, targets.ts) whenever that one
 * exists at this size and sample count: a frame draws one way, and each way clears the depth and keeps nothing of it,
 * so one target serves both. The pass makes a depth of its own only while the HDR way's cannot be used (before the
 * first HDR frame, or after a resize no HDR frame has followed), from the same descriptor (targets.ts depthTargetDesc:
 * format and usage are decided there), and releases it on the first frame that can. Read from `hdr` every frame, so a
 * view of a target the HDR way has since replaced is never kept.
 * Allocation-free unless the size changed or the depth changes hands. The renderer's release frees the targets with
 * its memory scope.
 */
export function resizeDirectPass(device: GPUDevice, mem: GpuMemory, pass: DirectPass, width: number, height: number, hdr: RenderTargets): void {
  width = Math.max(1, width | 0); height = Math.max(1, height | 0);
  if (width !== pass.width || height !== pass.height) {
    releaseTexture(mem, pass.msaa);
    releaseTexture(mem, pass.depth);
    pass.depth = null; pass.depthView = null;
    pass.width = width; pass.height = height;
    pass.msaa = pass.sampleCount > 1
      ? createTexture(device, mem, { label: 'canvas colour msaa', size: [width, height], format: pass.format, sampleCount: pass.sampleCount, usage: GPUTextureUsage.RENDER_ATTACHMENT }, true)
      : null;
    pass.msaaView = pass.msaa === null ? null : pass.msaa.createView();
  }
  if (hdr.depthView !== null && hdr.width === width && hdr.height === height && hdr.sampleCount === pass.sampleCount) {
    if (pass.depth !== null) {
      releaseTexture(mem, pass.depth);
      pass.depth = null; pass.depthView = null;
    }
    pass.depthAttachment.view = hdr.depthView;
    return;
  }
  if (pass.depth === null) {
    pass.depth = createTexture(device, mem, { ...depthTargetDesc(hdr, width, height, 'canvas depth'), sampleCount: pass.sampleCount }, true);
    pass.depthView = pass.depth.createView();
  }
  pass.depthAttachment.view = pass.depthView!;
}

/** Records each static chunk's opaque bundle with the FRAME_DIRECT pipelines (scene build). */
export function recordDirectBundles(
  device: GPUDevice, world: StaticWorld, pipelines: PipelineTable, format: GPUTextureFormat, sampleCount: number,
  out: (GPURenderBundle | null)[] = [], until = Infinity,
): (GPURenderBundle | null)[] {
  const resources: DrawResources = { ...world.resources, pipelines };
  // At least one chunk a call, so a slow device still gets to the end.
  for (let c = out.length, first = c; c < world.chunkCount && (c === first || performance.now() < until); c++) {
    const list = world.casterLists[c];
    if (list.count === 0) { out.push(null); continue; }
    const label = `static.chunk${c}.direct`;
    const enc = device.createRenderBundleEncoder({ label, colorFormats: [format], depthStencilFormat: DEPTH_FORMAT, sampleCount });
    encodeDraws(enc, list, 0, list.count, resources);
    out.push(enc.finish({ label }));
  }
  return out;
}

/**
 * Whether this frame's settings let a scene that can draw straight into the canvas do so: nothing the output pass or
 * the post chain adds is on (bloom, depth of field, auto exposure, vignette, grain, a colour LUT other than the neutral
 * one, the debug ramp), the frame renders at full size (no dynamic resolution, no render scale below 1) and the game
 * has not turned the fast path off (PostSettings.directOutput). Allocation-free.
 */
export function directSettingsOk(post: PostChain, maxRenderScale: number): boolean {
  const s = post.settings;
  // Every setting whose pass reads the HDR scene colour, the scene depth or an earlier frame is tested here, so a frame
  // with it on draws the HDR way: temporal antialiasing among them, as bloom and depth of field.
  // test/render/direct-pass.test.ts fails for a PostSettings field that is neither tested here nor listed there as one
  // the direct way honours or as a parameter of an effect that is off.
  return s.directOutput && s.bloom <= 0 && !s.depthOfField && !s.autoExposure && !s.taa && s.vignette <= 0 && s.grain <= 0 && !s.debugRamp
    && (post.lutNeutral || s.lutStrength <= 0) && !s.dynamicResolution && Math.min(s.renderScale, maxRenderScale) >= 1;
}

/**
 * The main pass straight into the canvas: the visible chunks' direct bundles, then the dynamic draws (all solids: the
 * scene has no blended item), into `canvas` (resolved from the MSAA target, or drawn directly without MSAA).
 * Returns the dynamic triangles drawn. Allocation-free.
 */
export function executeDirectPass(
  pass: DirectPass, fpass: ForwardPass, encoder: GPUCommandEncoder, canvas: GPUTextureView, scene: DirectScene, vis: ChunkVisibility, dyn: DynamicSet,
): number {
  if (pass.msaaView !== null) { pass.color.view = pass.msaaView; pass.color.resolveTarget = canvas; } else pass.color.view = canvas;
  const p = encoder.beginRenderPass(pass.desc);
  // The forward pass's batch arrays (its pending list and executeBatched), as the HDR way runs its bundles.
  const pending = fpass.pending;
  let n = 0;
  for (let i = 0; i < vis.visibleCount; i++) {
    const b = scene.bundles[vis.visible[i]];
    if (b !== null) pending[n++] = b;
  }
  executeBatched(p, fpass, n);
  const triangles = encodeDraws(p, dyn.list, 0, dyn.list.count, scene.resources);
  p.end();
  return triangles;
}

const CODE = { settingsOk: directSettingsOk, resize: resizeDirectPass, draw: executeDirectPass };
