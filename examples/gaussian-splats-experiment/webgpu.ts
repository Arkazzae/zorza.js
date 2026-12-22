// The splat renderer on WebGPU (renderer.ts). Splats are instanced quads: the order is a per-instance vertex buffer
// of indices, the splat data a storage buffer the vertex stage reads. The vertex shader repeats project.ts, with y up.

import { fail } from '../../src/core/assert.ts';
import { CUTOFF, MAX_SIGMA } from './project.ts';
import type { SplatRenderer, SplatView, TriangleData } from './renderer.ts';

const SHADER = `
struct Frame { viewProj: mat4x4f, viewport: vec2f, blur: f32, near: f32 }
@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var<storage, read> splats: array<vec4u>;

struct Out { @builtin(position) position: vec4f, @location(0) color: vec4f, @location(1) corner: vec2f }

@vertex fn vs_splat(@builtin(vertex_index) vertex: u32, @location(0) index: u32) -> Out {
  let a = splats[index * 3u]; let b = bitcast<vec4f>(splats[index * 3u + 1u]); let c = bitcast<vec4f>(splats[index * 3u + 2u]);
  let clip = frame.viewProj * vec4f(bitcast<vec3f>(a.xyz), 1.0);
  var out: Out;
  if (!(clip.w > frame.near)) { out.position = vec4f(0.0, 0.0, 2.0, 1.0); return out; }
  let ndc = clip.xy / clip.w;
  let m = transpose(frame.viewProj);
  let ju = (m[0].xyz - ndc.x * m[3].xyz) * (0.5 * frame.viewport.x / clip.w);
  let jv = (m[1].xyz - ndc.y * m[3].xyz) * (0.5 * frame.viewport.y / clip.w);
  let cov = mat3x3f(b.x, b.y, b.z, b.y, b.w, c.x, b.z, c.x, c.y);
  let cu = cov * ju;
  let xx = dot(ju, cu) + frame.blur; let xy = dot(jv, cu); let yy = dot(jv, cov * jv) + frame.blur;
  let mean = 0.5 * (xx + yy); let spread = length(vec2f(0.5 * (xx - yy), xy));
  let major = mean + spread; let minor = max(mean - spread, 0.0);
  var axis = select(vec2f(xy, major - xx), vec2f(major - yy, xy), xx >= yy);
  let norm = length(axis);
  axis = select(vec2f(1.0, 0.0), axis / norm, norm > 1e-6 * mean);
  let corner = vec2f(f32(vertex & 1u), f32(vertex >> 1u)) * 2.0 - 1.0;
  let offset = axis * (corner.x * ${CUTOFF}.0 * min(sqrt(major), ${MAX_SIGMA}.0))
    + vec2f(-axis.y, axis.x) * (corner.y * ${CUTOFF}.0 * min(sqrt(minor), ${MAX_SIGMA}.0));
  out.position = vec4f(clip.xy + offset * 2.0 / frame.viewport * clip.w, clip.zw);
  out.color = unpack4x8unorm(a.w);
  out.corner = corner;
  return out;
}

@fragment fn fs_splat(v: Out) -> @location(0) vec4f {
  let r2 = dot(v.corner, v.corner);
  if (r2 > 1.0) { discard; }
  let alpha = v.color.a * exp(${(-0.5 * CUTOFF * CUTOFF).toFixed(3)} * r2);
  return vec4f(v.color.rgb * alpha, alpha);
}

struct Flat { @builtin(position) position: vec4f, @location(0) color: vec3f }
@vertex fn vs_triangle(@location(0) position: vec3f, @location(1) color: vec3f) -> Flat {
  return Flat(frame.viewProj * vec4f(position, 1.0), color);
}
@fragment fn fs_triangle(v: Flat) -> @location(0) vec4f { return vec4f(v.color, 1.0); }
`;

const FORMAT: GPUTextureFormat = 'rgba8unorm';

export async function createWebGpuRenderer(canvas: HTMLCanvasElement): Promise<SplatRenderer & { gpuMilliseconds(view: SplatView): Promise<number | null> }> {
  const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' }) ?? fail('splats: no WebGPU adapter');
  const timing = adapter.features.has('timestamp-query');
  const device = await adapter.requestDevice({
    requiredFeatures: timing ? ['timestamp-query'] : [],
    requiredLimits: {
      maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize,
      maxBufferSize: adapter.limits.maxBufferSize,
    },
  });
  const errors: string[] = [];
  device.addEventListener('uncapturederror', (e) => errors.push((e as GPUUncapturedErrorEvent).error.message));
  const context = (canvas.getContext('webgpu') as GPUCanvasContext | null) ?? fail('splats: the canvas gives no WebGPU context');
  context.configure({ device, format: FORMAT, alphaMode: 'opaque' });
  const width = canvas.width, height = canvas.height;
  const module = device.createShaderModule({ code: SHADER });
  const layout = device.createBindGroupLayout({ entries: [
    { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform' } },
    { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
  ] });
  const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] });
  const splatPipeline = await device.createRenderPipelineAsync({
    layout: pipelineLayout,
    vertex: { module, entryPoint: 'vs_splat', buffers: [{ arrayStride: 4, stepMode: 'instance', attributes: [{ shaderLocation: 0, offset: 0, format: 'uint32' }] }] },
    fragment: { module, entryPoint: 'fs_splat', targets: [{ format: FORMAT, blend: {
      color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
    } }] },
    primitive: { topology: 'triangle-strip' },
    depthStencil: { format: 'depth32float', depthCompare: 'greater', depthWriteEnabled: false },
  });
  const trianglePipeline = await device.createRenderPipelineAsync({
    layout: pipelineLayout,
    vertex: { module, entryPoint: 'vs_triangle', buffers: [{ arrayStride: 24, attributes: [
      { shaderLocation: 0, offset: 0, format: 'float32x3' }, { shaderLocation: 1, offset: 12, format: 'float32x3' },
    ] }] },
    fragment: { module, entryPoint: 'fs_triangle', targets: [{ format: FORMAT }] },
    depthStencil: { format: 'depth32float', depthCompare: 'greater', depthWriteEnabled: true },
  });
  const uniforms = new Float32Array(20);
  const uniform = device.createBuffer({ size: uniforms.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const depth = device.createTexture({ size: [width, height], format: 'depth32float', usage: GPUTextureUsage.RENDER_ATTACHMENT });
  const offscreen = device.createTexture({ size: [width, height], format: FORMAT, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
  const offscreenView = offscreen.createView();
  const rowBytes = Math.ceil(width * 4 / 256) * 256;
  const readback = device.createBuffer({ size: rowBytes * height, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  const querySet = timing ? device.createQuerySet({ type: 'timestamp', count: 2 }) : null;
  const resolve = device.createBuffer({ size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
  const stamps = device.createBuffer({ size: 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  let data: GPUBuffer | null = null, orders: GPUBuffer | null = null, triangles: GPUBuffer | null = null;
  let group: GPUBindGroup | null = null, count = 0, triangleVertices = 0;
  const color: GPURenderPassColorAttachment = { view: offscreenView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] };
  const clear = color.clearValue as number[];
  const pass: GPURenderPassDescriptor = {
    colorAttachments: [color],
    depthStencilAttachment: { view: depth.createView(), depthLoadOp: 'clear', depthStoreOp: 'discard', depthClearValue: 0 },
  };
  const submit: GPUCommandBuffer[] = [];
  const encode = (encoder: GPUCommandEncoder, view: SplatView, target: GPUTextureView, timed: boolean): void => {
    uniforms.set(view.viewProj);
    uniforms[16] = width; uniforms[17] = height; uniforms[18] = view.blur; uniforms[19] = view.near;
    device.queue.writeBuffer(uniform, 0, uniforms);
    color.view = target;
    clear[0] = view.background[0]; clear[1] = view.background[1]; clear[2] = view.background[2];
    pass.timestampWrites = timed && querySet ? { querySet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 } : undefined;
    const p = encoder.beginRenderPass(pass);
    p.setBindGroup(0, group!);
    if (triangleVertices > 0) {
      p.setPipeline(trianglePipeline);
      p.setVertexBuffer(0, triangles!);
      p.draw(triangleVertices);
    }
    p.setPipeline(splatPipeline);
    p.setVertexBuffer(0, orders!);
    p.draw(4, count);
    p.end();
  };
  const run = (encoder: GPUCommandEncoder): void => {
    submit[0] = encoder.finish();
    device.queue.submit(submit);
  };
  let sceneBytes = 0;
  return {
    backend: 'webgpu',
    adapter: `${adapter.info.vendor} ${adapter.info.architecture} ${adapter.info.description}`,
    get gpuBytes() { return sceneBytes + width * height * 4; },
    setScene(splats, n, tris) {
      data?.destroy(); orders?.destroy(); triangles?.destroy();
      count = n;
      data = device.createBuffer({ size: splats.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      device.queue.writeBuffer(data, 0, splats);
      orders = device.createBuffer({ size: n * 4, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
      triangleVertices = tris.length / 6;
      triangles = device.createBuffer({ size: Math.max(4, tris.byteLength), usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
      if (tris.length > 0) device.queue.writeBuffer(triangles, 0, tris);
      sceneBytes = splats.byteLength + n * 4 + tris.byteLength;
      group = device.createBindGroup({ layout, entries: [{ binding: 0, resource: { buffer: uniform } }, { binding: 1, resource: { buffer: data } }] });
    },
    setOrder(order) { device.queue.writeBuffer(orders!, 0, order); },
    draw(view) {
      const encoder = device.createCommandEncoder();
      encode(encoder, view, context.getCurrentTexture().createView(), false);
      run(encoder);
    },
    async read(view) {
      const encoder = device.createCommandEncoder();
      encode(encoder, view, offscreenView, false);
      encoder.copyTextureToBuffer({ texture: offscreen }, { buffer: readback, bytesPerRow: rowBytes }, [width, height]);
      run(encoder);
      await readback.mapAsync(GPUMapMode.READ);
      const mapped = new Uint8Array(readback.getMappedRange());
      const out = new Uint8Array(width * height * 4);
      for (let y = 0; y < height; y++) out.set(mapped.subarray(y * rowBytes, y * rowBytes + width * 4), y * width * 4);
      readback.unmap();
      return out;
    },
    async gpuMilliseconds(view) {
      if (!querySet) return null;
      const encoder = device.createCommandEncoder();
      encode(encoder, view, offscreenView, true);
      encoder.resolveQuerySet(querySet, 0, 2, resolve, 0);
      encoder.copyBufferToBuffer(resolve, 0, stamps, 0, 16);
      run(encoder);
      await stamps.mapAsync(GPUMapMode.READ);
      const t = new BigUint64Array(stamps.getMappedRange());
      const ms = Number(t[1] - t[0]) / 1e6;
      stamps.unmap();
      return ms;
    },
    finish: () => device.queue.onSubmittedWorkDone().then(() => undefined),
    errors: () => errors,
    destroy() { device.destroy(); },
  };
}

export type { TriangleData };
