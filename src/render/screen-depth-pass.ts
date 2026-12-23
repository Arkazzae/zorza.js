// A screen hook that reads depth (ScreenHookDesc.depth, screen-hooks.ts) as a pass of its own on WebGPU, loaded by
// screen-output.ts only for a scene that declares one. Per frame, right after the depth resolve (post-chain.ts
// executePost) and before the temporal resolve, depth of field and bloom:
//   1. the rendered rectangle of the scene colour is copied into the targets' screenCopy (targets.ts, made with the
//      targets when screenHook is set);
//   2. one full-screen draw at render size reads that copy and the single-sample scene depth and writes the scene
//      colour: the hook's distort picks where the copy is read, its grade changes the radiance.
// The frame uniform then holds the frame's jittered matrices (taa-frame.ts beginTaaFrame) and the depth is the
// jittered raster's, so what the hook computes lines up with the colour the temporal resolve accumulates. ScreenHookIn
// keeps its meaning: uv over the view, the view's output size, and the pixel as a position in output pixels (the view's
// origin plus the render pixel's centre scaled to the output size), from this pass's own uniform. A transparent canvas's
// premultiplied colour is made straight for the hook and premultiplied again by the coverage of the tap it read.
// Allocation-free per frame once a bind group exists for the targets' copy and depth.

import fullscreen from '../../shaders/fullscreen.wgsl.ts';
import { bindGroupLayout, pipelineLayout, renderPipeline, shaderModule, type PipelineCache } from '../gpu/pipeline-cache.ts';
import type { GpuMemory } from '../gpu/resources.ts';
import { createBuffer } from '../gpu/resources-webgpu.ts';
import { FRAME_WGSL } from './material-layout.ts';
import { SCREEN_DEPTH_FUNCTIONS, screenStructs, type ScreenHookDef } from './screen-hooks.ts';
import type { RenderTargets } from './targets.ts';

const FRAGMENT = 2;

/**
 * The pass's module. Every name it declares at module scope is one the output pass declares or composes, which
 * checkScreenHookDesc keeps a hook's own from taking.
 */
export function composeScreenDepthPass(def: ScreenHookDef, transparent: boolean): string {
  const p = def.params.length > 0;
  // A transparent canvas's colour is premultiplied: the hook sees it straight (black where nothing was drawn).
  const straight = transparent ? 'select(vec3f(0.0), c.rgb / c.a, c.a > 0.0)' : 'c.rgb';
  const fields = def.params.map((q) => `screenParams[${q.offset >> 2}].${'xyzw'.slice(q.offset & 3, (q.offset & 3) + q.width)}`);
  return `// ---- screen depth pass ${def.name}
${FRAME_WGSL}
${fullscreen}
@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var sceneColor: texture_2d<f32>;
@group(0) @binding(2) var linearSampler: sampler;
@group(0) @binding(3) var screenDepth: texture_depth_2d;
// The view's origin in output pixels (xy): a name the output pass declares, so a hook cannot take it.
@group(0) @binding(4) var<uniform> post: vec4f;
${p ? `@group(0) @binding(5) var<uniform> screenParams: array<vec4f, ${def.blocks}>;\n` : ''}${screenStructs(def.params)}
// The copy at a uv over the view, bilinear, within the rendered rectangle (the output pass's scene tap).
fn sceneTap(uv: vec2f) -> vec4f {
  let size = vec2f(textureDimensions(sceneColor));
  return textureSampleLevel(sceneColor, linearSampler, min(uv * frame.viewport.xy, frame.viewport.xy - 0.5) / size, 0.0);
}
fn sceneColorAt(uv: vec2f) -> vec3f {
  let c = sceneTap(uv);
  return ${straight};
}
${SCREEN_DEPTH_FUNCTIONS}

fn screenHookIn(v: FullscreenOut) -> ScreenHookIn {
  let pixel = post.xy + v.position.xy * frame.output.xy / frame.viewport.xy;
  return ScreenHookIn(v.uv, pixel, frame.output.xy, frame.time.x${p ? `, ScreenHookParams(${fields.join(', ')})` : ''});
}

${def.wgsl}

@fragment
fn fs_output(v: FullscreenOut) -> @location(0) vec4f {
  let hc = screenHookIn(v);
  var c = textureLoad(sceneColor, vec2i(v.position.xy), 0);
${def.distort ? '  c = sceneTap(distort(hc));\n' : ''}  var hdr = ${straight};
${def.grade ? '  hdr = grade(hc, hdr);\n' : ''}  return vec4f(hdr${transparent ? ' * c.a' : ''}, c.a);
}
`;
}

/** A scene's depth hook pass (screen-output.ts): its pipeline, and what the renderer sets for each frame. */
export interface ScreenDepthPass {
  /** This frame's view origin in output pixels (0 for a single-camera frame), set before the post chain runs. */
  x: number;
  y: number;
  /** The copy, then the hook's draw into the scene colour (post-chain.ts executePost). */
  encode(encoder: GPUCommandEncoder, t: RenderTargets): void;
}

/**
 * Makes the pipeline for scenes of colour format `format` (load time); the returned function makes a scene's pass
 * over its parameter buffer (null without parameters) and the engine's frame uniform, in `mem`.
 */
export async function screenDepthPipeline(
  cache: PipelineCache, def: ScreenHookDef, format: GPUTextureFormat, transparent: boolean,
): Promise<(mem: GpuMemory, frame: GPUBuffer, params: GPUBuffer | null) => ScreenDepthPass> {
  const device = cache.device, variant = transparent ? '.transparent' : '';
  const module = shaderModule(cache, `screen.depth.${def.name}${variant}`, composeScreenDepthPass(def, transparent));
  const entries: GPUBindGroupLayoutEntry[] = [
    { binding: 0, visibility: FRAGMENT, buffer: { type: 'uniform' } },
    { binding: 1, visibility: FRAGMENT, texture: { sampleType: 'float' } },
    { binding: 2, visibility: FRAGMENT, sampler: { type: 'filtering' } },
    { binding: 3, visibility: FRAGMENT, texture: { sampleType: 'depth' } },
    { binding: 4, visibility: FRAGMENT, buffer: { type: 'uniform' } },
  ];
  if (def.blocks > 0) entries.push({ binding: 5, visibility: FRAGMENT, buffer: { type: 'uniform' } });
  const key = `screen.depth${def.blocks > 0 ? '.params' : ''}`;
  const layout = bindGroupLayout(cache, key, entries);
  const pipeline = await renderPipeline(cache, `screen.depth.${def.name}${variant}.${format}`, {
    layout: pipelineLayout(cache, key, [layout]),
    vertex: { module, entryPoint: 'vs_fullscreen' },
    fragment: { module, entryPoint: 'fs_output', targets: [{ format }] },
    primitive: { topology: 'triangle-list' },
  });
  return (mem, frame, params) => {
    const origin = new Float32Array(4);
    const uniform = createBuffer(device, mem, `screen.depth.${def.name}`, origin.byteLength, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    const sampler = device.createSampler({ label: 'screen depth pass', magFilter: 'linear', minFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' });
    // One bind group per targets (the engine's and each view's), made again when their copy or depth is.
    const groups = new WeakMap<RenderTargets, { copy: GPUTextureView; depth: GPUTextureView; group: GPUBindGroup }>();
    const color: GPURenderPassColorAttachment = { view: undefined as unknown as GPUTextureView, loadOp: 'load', storeOp: 'store' };
    const desc: GPURenderPassDescriptor = { label: 'screen hook', colorAttachments: [color] };
    const src = { texture: undefined as unknown as GPUTexture }, dst = { texture: undefined as unknown as GPUTexture };
    const size = { width: 0, height: 0, depthOrArrayLayers: 1 };
    const pass: ScreenDepthPass = {
      x: 0, y: 0,
      encode(encoder, t) {
        const copy = t.screenCopyView!, depth = t.sceneDepthView!, rw = t.renderWidth, rh = t.renderHeight;
        src.texture = t.scene!; dst.texture = t.screenCopy!; size.width = rw; size.height = rh;
        encoder.copyTextureToTexture(src, dst, size);
        origin[0] = pass.x; origin[1] = pass.y;
        // Views of one scene draw one after another, each its own submission: each writes its origin before its own.
        device.queue.writeBuffer(uniform, 0, origin.buffer, 0, origin.byteLength);
        let g = groups.get(t);
        if (g === undefined || g.copy !== copy || g.depth !== depth) {
          const bound: GPUBindGroupEntry[] = [
            { binding: 0, resource: { buffer: frame } }, { binding: 1, resource: copy }, { binding: 2, resource: sampler },
            { binding: 3, resource: depth }, { binding: 4, resource: { buffer: uniform } },
          ];
          if (params !== null) bound.push({ binding: 5, resource: { buffer: params } });
          g = { copy, depth, group: device.createBindGroup({ label: `screen.depth.${def.name}`, layout, entries: bound }) };
          groups.set(t, g);
        }
        color.view = t.sceneView!;
        const p = encoder.beginRenderPass(desc);
        p.setViewport(0, 0, rw, rh, 0, 1);
        p.setScissorRect(0, 0, rw, rh);
        p.setPipeline(pipeline);
        p.setBindGroup(0, g.group);
        p.draw(3);
        p.end();
      },
    };
    return pass;
  };
}
