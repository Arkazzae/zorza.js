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
// What a scene needs to draw this way is decided when it is built (directVariantsOk): every forward variant it can
// draw is an opaque or mask variant whose text FRAME_DIRECT can wrap, the tier renders at full size, and the scene is
// neither editable nor fogged in display space. Its FRAME_DIRECT pipelines compile with the scene, and its static
// chunks get bundles of their own (recordDirectBundles), so a frame can switch ways without compiling. Each way makes
// its colour targets on its first frame (and on resize) and keeps them; the depth target is one for both ways once the
// HDR way's exists at the canvas's size (resizeDirectPass), so after both have run there is one depth, not two.

import { releaseTexture, type GpuMemory } from '../gpu/resources.ts';
import { createTexture } from '../gpu/resources-webgpu.ts';
import type { DrawResources } from './draw-list.ts';
import { encodeDraws } from './draw-list-webgpu.ts';
import type { DynamicSet } from './dynamic-draws.ts';
import { DIRECT_NAMES, directReady, FRAME_DIRECT, frameSpecializedWgsl } from './forward-frame.ts';
import { DEPTH_FORMAT, moduleFeatures, type ForwardPipelines } from './forward-pipelines.ts';
import type { PipelineTable } from './pipeline-table.ts';
import { baseVariant, variantHook, variantWord } from './forward-variants.ts';
import { isShaderDef } from './hook-core.ts';
import { ALPHA_BLEND, FEATURE_ADDITIVE, FEATURE_DISPLAY_COLOR, FEATURE_GLASS, FEATURE_IMPOSTOR } from './materials.ts';
import type { PostChain } from './post-chain.ts';
import { depthTargetDesc, type RenderTargets } from './targets.ts';
import { executeBatched, type ChunkVisibility, type ForwardPass } from './forward-pass.ts';
import type { StaticWorld } from './static-world.ts';
import { forwardModuleWgsl } from '../../shaders/forward.wgsl.ts';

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

/**
 * Whether every variant a scene can draw can be drawn straight into the canvas: opaque or mask, not glass, additive,
 * an impostor or in display colour, not a rung-2 definition, and with a hook that takes none of FRAME_DIRECT's names
 * and whose text keeps the entry points it wraps.
 */
export function directVariantsOk(fp: ForwardPipelines, variants: Iterable<number>): boolean {
  for (const v of variants) {
    if (((baseVariant(v) % 6) / 2 | 0) === ALPHA_BLEND) return false;
    const word = variantWord(fp.features, v);
    if ((word & (FEATURE_GLASS | FEATURE_ADDITIVE | FEATURE_IMPOSTOR | FEATURE_DISPLAY_COLOR)) !== 0) return false;
    const id = variantHook(fp.features, v);
    if (id !== 0) {
      const hook = fp.hooks.list[id];
      if (hook === null || hook === undefined || isShaderDef(hook)) return false;
      for (const d of hook.module.decls) if (!d.env && DIRECT_NAMES.includes(d.name)) return false;
    } else if (!directReady(forwardModuleWgsl(moduleFeatures(word)))) return false;
  }
  return true;
}

/** Checks that FRAME_DIRECT composes onto a frame set's base text (load time; throws when the forward text changed). */
export function checkDirectText(frame: number): void {
  frameSpecializedWgsl(forwardModuleWgsl(0), frame | FRAME_DIRECT, 'forward direct');
}

/** Records each static chunk's opaque bundle with the FRAME_DIRECT pipelines (scene build). */
export function recordDirectBundles(
  device: GPUDevice, world: StaticWorld, pipelines: PipelineTable, format: GPUTextureFormat, sampleCount: number,
): (GPURenderBundle | null)[] {
  const resources: DrawResources = { ...world.resources, pipelines };
  const out: (GPURenderBundle | null)[] = [];
  for (let c = 0; c < world.chunkCount; c++) {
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
  // with it on draws the HDR way: temporal antialiasing and screen-space reflections among them, as bloom and depth of
  // field. test/render/direct-pass.test.ts fails for a PostSettings field that is neither tested here nor listed there
  // as one the direct way honours or as a parameter of an effect that is off.
  return s.directOutput && s.bloom <= 0 && !s.depthOfField && !s.autoExposure && !s.taa && !s.ssr && s.vignette <= 0 && s.grain <= 0 && !s.debugRamp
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
