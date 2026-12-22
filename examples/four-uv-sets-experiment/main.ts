// Experiment (0.9.0, four UV sets): the GPU time of vertex fetch for the layouts of layouts.ts, on raw WebGPU or
// WebGL 2 (?backend=webgl2). One grid of 1025 × 1025 vertices is drawn many times into a 4 × 4 target, so the time is
// the vertex stage's. Every attribute reaches the varyings, so no fetch can be compiled away, and two layouts of the
// same data must give the same pixel. The cases take turns frame by frame; the figure is the median of each.
// ?topology=points draws each vertex once as a point, so that triangle set-up does not set the pace.

const QUADS = 1024, STRIP = 14, SIZE = 4;
const params = new URLSearchParams(location.search);
const backend = params.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const INSTANCES = Number(params.get('instances') ?? 8);
const FRAMES = Number(params.get('frames') ?? 90);
const POINTS = params.get('topology') === 'points';
const WARMUP = 15;

/** The data a case fetches beyond position and normal/tangent: uv (vec4), then `more`, each 4 or 8 bytes. */
type More = 'uv' | 'color' | 'float2';
interface Case {
  name: string;
  more: readonly More[];
  /** `more` lives in a second buffer. */
  separate: boolean;
  /** The vertex shader reads the position alone, as a shadow or depth pass does; the buffers stay bound as they are. */
  depth?: boolean;
}

const CASES: readonly Case[] = [
  { name: 'two sets, 24 B (today)', more: [], separate: false },
  { name: 'two sets mixed, 24 + 8 float32x2 (today)', more: ['float2'], separate: true },
  { name: 'two + colour + lightmap, extra stream 24 + 4', more: ['color'], separate: true },
  { name: 'two + colour + lightmap, one stream 28', more: ['color'], separate: false },
  { name: 'four + colour + lightmap, extra stream 24 + 12', more: ['uv', 'uv', 'color'], separate: true },
  { name: 'four + colour + lightmap, one stream 36', more: ['uv', 'uv', 'color'], separate: false },
  { name: 'depth pass, main stream 24', more: [], separate: false, depth: true },
  { name: 'depth pass, one stream 28', more: ['color'], separate: false, depth: true },
  { name: 'depth pass, one stream 36', more: ['uv', 'uv', 'color'], separate: false, depth: true },
];

const bytesOf = (m: More): number => (m === 'float2' ? 8 : 4);

/** The grid's indices in narrow strips, vertices renumbered by first use (what a pack does with a cache optimiser). */
function geometry(): { indices: Uint32Array; order: Uint32Array; count: number } {
  const count = (QUADS + 1) * (QUADS + 1);
  const indices = new Uint32Array(QUADS * QUADS * 6);
  const remap = new Int32Array(count).fill(-1), order = new Uint32Array(count);
  let used = 0, n = 0;
  const put = (v: number): void => {
    if (remap[v] < 0) { order[used] = v; remap[v] = used++; }
    indices[n++] = remap[v];
  };
  for (let x0 = 0; x0 < QUADS; x0 += STRIP) {
    for (let y = 0; y < QUADS; y++) {
      for (let x = x0; x < Math.min(x0 + STRIP, QUADS); x++) {
        const a = y * (QUADS + 1) + x, b = a + 1, c = a + QUADS + 1, d = c + 1;
        put(a); put(b); put(c); put(b); put(d); put(c);
      }
    }
  }
  return { indices, order, count };
}

/** The buffers of one case: the values depend on the grid point alone, so layouts of one `more` hold the same data. */
function buffers(c: Case, order: Uint32Array): { main: Uint8Array; extra: Uint8Array | null; stride: number; extraStride: number } {
  const added = c.more.reduce((s, m) => s + bytesOf(m), 0);
  const stride = 24 + (c.separate ? 0 : added), extraStride = c.separate ? added : 0;
  const main = new DataView(new ArrayBuffer(order.length * stride));
  const extra = extraStride ? new DataView(new ArrayBuffer(order.length * extraStride)) : null;
  for (let i = 0; i < order.length; i++) {
    const v = order[i], x = v % (QUADS + 1), y = (v / (QUADS + 1)) | 0, o = i * stride;
    const u = Math.round(x / QUADS * 65535), w = Math.round(y / QUADS * 65535);
    [u, w, 32768, 65535].forEach((q, k) => main.setUint16(o + k * 2, q, true));
    [0, 0, 32767, 0].forEach((q, k) => main.setInt16(o + 8 + k * 2, q, true));
    [u, w, w, u].forEach((q, k) => main.setUint16(o + 16 + k * 2, q, true));
    let at = c.separate ? i * extraStride : o + 24;
    const to = c.separate ? extra! : main;
    for (const m of c.more) {
      if (m === 'color') to.setUint32(at, ((x * 3) & 255) | ((y * 5) & 255) << 8 | 0x80 << 16 | 0xff << 24, true);
      else if (m === 'uv') { to.setUint16(at, w, true); to.setUint16(at + 2, u, true); }
      else { to.setFloat32(at, x / QUADS, true); to.setFloat32(at + 4, y / QUADS, true); }
      at += bytesOf(m);
    }
  }
  return { main: new Uint8Array(main.buffer), extra: extra ? new Uint8Array(extra.buffer) : null, stride, extraStride };
}

interface Row { name: string; mainStride: number; extraStride: number; attributes: number; buffers: number; ms: number; p25: number; p75: number; pixel: number[] }

const harness = { ready: false, error: null as string | null, frame: 0, stats: {} as Record<string, unknown> };
(globalThis as unknown as { __zorza: typeof harness }).__zorza = harness;
const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
requestAnimationFrame(tick);

function summary(c: Case, times: number[], pixel: ArrayLike<number>): Row {
  const t = [...times].sort((a, b) => a - b), at = (q: number): number => Number(t[Math.floor(q * (t.length - 1))].toFixed(3));
  const added = c.more.reduce((s, m) => s + bytesOf(m), 0);
  return {
    name: c.name, mainStride: 24 + (c.separate ? 0 : added), extraStride: c.separate ? added : 0,
    attributes: c.depth ? 1 : 3 + c.more.length, buffers: c.separate && !c.depth ? 2 : 1,
    ms: at(0.5), p25: at(0.25), p75: at(0.75), pixel: Array.from(pixel),
  };
}

const canvas = document.createElement('canvas');
canvas.width = canvas.height = SIZE;

/** The varyings and their sum, written once for both shader languages. */
const moreNames = (c: Case): string[] => c.more.map((_, i) => `m${i}`);

async function webgpu(): Promise<{ rows: Row[]; limits: Record<string, unknown> }> {
  const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter) throw new Error('no WebGPU adapter');
  if (!adapter.features.has('timestamp-query')) throw new Error('no timestamp-query');
  // No requiredLimits for attributes, buffers, textures or samplers: src/gpu/gpu.ts raises none of the four either.
  const device = await adapter.requestDevice({ requiredFeatures: ['timestamp-query'] });
  device.addEventListener('uncapturederror', e => { harness.error = (e as GPUUncapturedErrorEvent).error.message; });
  const names = ['maxVertexAttributes', 'maxVertexBuffers', 'maxVertexBufferArrayStride', 'maxSampledTexturesPerShaderStage', 'maxSamplersPerShaderStage', 'maxInterStageShaderVariables'] as const;
  const limits = Object.fromEntries(names.map(n => [n, { device: device.limits[n], adapter: adapter.limits[n] }]));

  const geo = geometry();
  const make = (data: Uint8Array | Uint32Array, usage: number): GPUBuffer => {
    const b = device.createBuffer({ size: data.byteLength, usage: usage | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(b, 0, data as Uint8Array<ArrayBuffer>);
    return b;
  };
  const indexBuffer = make(geo.indices, GPUBufferUsage.INDEX);
  const target = device.createTexture({ size: [SIZE, SIZE], format: 'rgba8unorm', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
  const view = target.createView();
  const shared = new Map<string, GPUBuffer>();

  const built = CASES.map(c => {
    const data = buffers(c, geo.order);
    const key = `${c.more.join()}|${c.separate}`;
    let main = shared.get(`${key}|main`), extra = shared.get(`${key}|extra`);
    if (!main) shared.set(`${key}|main`, main = make(data.main, GPUBufferUsage.VERTEX));
    if (!extra && data.extra) shared.set(`${key}|extra`, extra = make(data.extra, GPUBufferUsage.VERTEX));
    const base: GPUVertexAttribute[] = [{ shaderLocation: 0, offset: 0, format: 'unorm16x4' }];
    if (!c.depth) base.push({ shaderLocation: 1, offset: 8, format: 'snorm16x4' }, { shaderLocation: 2, offset: 16, format: 'unorm16x4' });
    let offset = c.separate ? 0 : 24;
    const added: GPUVertexAttribute[] = c.depth ? [] : c.more.map((m, i) => {
      const a: GPUVertexAttribute = { shaderLocation: 5 + i, offset, format: m === 'color' ? 'unorm8x4' : m === 'uv' ? 'unorm16x2' : 'float32x2' };
      offset += bytesOf(m);
      return a;
    });
    const layouts: GPUVertexBufferLayout[] = [{ arrayStride: data.stride, attributes: c.separate ? base : [...base, ...added] }];
    if (c.separate && !c.depth) layouts.push({ arrayStride: data.extraStride, attributes: added });
    const names = c.depth ? [] : moreNames(c);
    const code = `
struct V { @builtin(position) p: vec4f, @location(0) n: vec4f, @location(1) uv: vec4f${names.map((n, i) => `, @location(${2 + i}) ${n}: vec4f`).join('')} };
@vertex fn vs(@location(0) pos: vec4f, @builtin(instance_index) k: u32${c.depth ? '' : ', @location(1) nt: vec4f, @location(2) uv: vec4f'}${added.map((a, i) => `, @location(${a.shaderLocation}) m${i}: ${c.more[i] === 'color' ? 'vec4f' : 'vec2f'}`).join('')}) -> V {
  var o: V;
  o.p = vec4f(pos.xy * 1.8 - 0.9, f32(k) / 64.0, 1.0);
  ${c.depth ? 'o.uv = pos;' : 'o.n = nt; o.uv = uv;'}
  ${names.map((n, i) => `o.${n} = ${c.more[i] === 'color' ? n : `vec4f(${n}, ${n})`};`).join(' ')}
  return o;
}
@fragment fn fs(v: V) -> @location(0) vec4f { return fract(v.n + v.uv * 0.7${names.map((n, i) => ` + v.${n} * ${(0.31 + i * 0.17).toFixed(2)}`).join('')}); }`;
    const module = device.createShaderModule({ code });
    const pipeline = device.createRenderPipeline({
      layout: 'auto', vertex: { module, entryPoint: 'vs', buffers: layouts },
      fragment: { module, entryPoint: 'fs', targets: [{ format: 'rgba8unorm' }] }, primitive: { topology: POINTS ? 'point-list' : 'triangle-list' },
    });
    return { c, pipeline, main, extra: c.separate && !c.depth ? extra! : null };
  });

  const set = device.createQuerySet({ type: 'timestamp', count: 2 });
  const resolve = device.createBuffer({ size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
  const read = device.createBuffer({ size: 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  const pixels = device.createBuffer({ size: 256 * SIZE, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  const times: number[][] = built.map(() => []);
  const pixel: number[][] = built.map(() => []);
  for (let frame = 0; frame < WARMUP + FRAMES; frame++) {
    for (let k = 0; k < built.length; k++) {
      const i = (k + frame) % built.length, b = built[i];
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginRenderPass({
        colorAttachments: [{ view, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }],
        timestampWrites: { querySet: set, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 },
      });
      pass.setPipeline(b.pipeline);
      pass.setVertexBuffer(0, b.main);
      if (b.extra) pass.setVertexBuffer(1, b.extra);
      pass.setIndexBuffer(indexBuffer, 'uint32');
      if (POINTS) pass.draw(geo.count, INSTANCES); else pass.drawIndexed(geo.indices.length, INSTANCES);
      pass.end();
      encoder.resolveQuerySet(set, 0, 2, resolve, 0);
      encoder.copyBufferToBuffer(resolve, 0, read, 0, 16);
      const last = frame === WARMUP + FRAMES - 1;
      if (last) encoder.copyTextureToBuffer({ texture: target }, { buffer: pixels, bytesPerRow: 256 }, [SIZE, SIZE]);
      device.queue.submit([encoder.finish()]);
      await read.mapAsync(GPUMapMode.READ);
      const [start, end] = new BigUint64Array(read.getMappedRange());
      if (frame >= WARMUP) times[i].push(Number(end - start) / 1e6);
      read.unmap();
      if (last) {
        await pixels.mapAsync(GPUMapMode.READ);
        pixel[i] = Array.from(new Uint8Array(pixels.getMappedRange(), 2 * 256 + 8, 4));
        pixels.unmap();
      }
    }
  }
  return { rows: built.map((b, i) => summary(b.c, times[i], pixel[i])), limits };
}

async function webgl2(): Promise<{ rows: Row[]; limits: Record<string, unknown> }> {
  const gl = canvas.getContext('webgl2', { antialias: false, powerPreference: 'high-performance' });
  if (!gl) throw new Error('no WebGL 2 context');
  const timer = gl.getExtension('EXT_disjoint_timer_query_webgl2');
  if (!timer) throw new Error('no EXT_disjoint_timer_query_webgl2');
  const names = ['MAX_VERTEX_ATTRIBS', 'MAX_TEXTURE_IMAGE_UNITS', 'MAX_VERTEX_TEXTURE_IMAGE_UNITS', 'MAX_COMBINED_TEXTURE_IMAGE_UNITS', 'MAX_VARYING_VECTORS'] as const;
  const debug = gl.getExtension('WEBGL_debug_renderer_info');
  const limits: Record<string, unknown> = Object.fromEntries(names.map(n => [n, gl.getParameter(gl[n])]));
  limits.renderer = debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : null;
  const geo = geometry();
  const indexBuffer = gl.createBuffer();
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, geo.indices as Uint32Array<ArrayBuffer>, gl.STATIC_DRAW);
  const make = (data: Uint8Array): WebGLBuffer => {
    const b = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, b);
    gl.bufferData(gl.ARRAY_BUFFER, data as Uint8Array<ArrayBuffer>, gl.STATIC_DRAW);
    return b;
  };
  const shared = new Map<string, WebGLBuffer>();
  const compile = (type: number, source: string): WebGLShader => {
    const s = gl.createShader(type)!;
    gl.shaderSource(s, source);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? 'shader');
    return s;
  };

  const built = CASES.map(c => {
    const data = buffers(c, geo.order);
    const key = `${c.more.join()}|${c.separate}`;
    let main = shared.get(`${key}|main`), extra = shared.get(`${key}|extra`);
    if (!main) shared.set(`${key}|main`, main = make(data.main));
    if (!extra && data.extra) shared.set(`${key}|extra`, extra = make(data.extra));
    const names = c.depth ? [] : moreNames(c);
    const vs = `#version 300 es
layout(location = 0) in vec4 pos;
${c.depth ? '' : 'layout(location = 1) in vec4 nt; layout(location = 2) in vec4 uv;'}
${names.map((n, i) => `layout(location = ${5 + i}) in ${c.more[i] === 'color' ? 'vec4' : 'vec2'} ${n};`).join('\n')}
out vec4 v_n; out vec4 v_uv;${names.map(n => ` out vec4 v_${n};`).join('')}
void main() {
  gl_Position = vec4(pos.xy * 1.8 - 0.9, float(gl_InstanceID) / 64.0, 1.0);
  gl_PointSize = 1.0;
  ${c.depth ? 'v_n = vec4(0.0); v_uv = pos;' : 'v_n = nt; v_uv = uv;'}
  ${names.map((n, i) => `v_${n} = ${c.more[i] === 'color' ? n : `vec4(${n}, ${n})`};`).join(' ')}
}`;
    const fs = `#version 300 es
precision highp float;
in vec4 v_n; in vec4 v_uv;${names.map(n => ` in vec4 v_${n};`).join('')}
out vec4 o;
void main() { o = fract(v_n + v_uv * 0.7${names.map((n, i) => ` + v_${n} * ${(0.31 + i * 0.17).toFixed(2)}`).join('')}); }`;
    const program = gl.createProgram();
    gl.attachShader(program, compile(gl.VERTEX_SHADER, vs));
    gl.attachShader(program, compile(gl.FRAGMENT_SHADER, fs));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program) ?? 'link');
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer);
    const attribute = (location: number, size: number, type: number, normalized: boolean, stride: number, offset: number): void => {
      gl.enableVertexAttribArray(location);
      gl.vertexAttribPointer(location, size, type, normalized, stride, offset);
    };
    gl.bindBuffer(gl.ARRAY_BUFFER, main);
    attribute(0, 4, gl.UNSIGNED_SHORT, true, data.stride, 0);
    if (!c.depth) {
      attribute(1, 4, gl.SHORT, true, data.stride, 8);
      attribute(2, 4, gl.UNSIGNED_SHORT, true, data.stride, 16);
      let offset = c.separate ? 0 : 24;
      if (c.separate) gl.bindBuffer(gl.ARRAY_BUFFER, extra!);
      c.more.forEach((m, i) => {
        const stride = c.separate ? data.extraStride : data.stride;
        if (m === 'color') attribute(5 + i, 4, gl.UNSIGNED_BYTE, true, stride, offset);
        else attribute(5 + i, 2, m === 'uv' ? gl.UNSIGNED_SHORT : gl.FLOAT, m === 'uv', stride, offset);
        offset += bytesOf(m);
      });
    }
    gl.bindVertexArray(null);
    return { c, program, vao };
  });

  gl.viewport(0, 0, SIZE, SIZE);
  gl.clearColor(0, 0, 0, 0);
  const times: number[][] = built.map(() => []);
  const pixel: number[][] = built.map(() => []);
  const query = gl.createQuery();
  const next = (): Promise<number> => new Promise(requestAnimationFrame);
  for (let frame = 0; frame < WARMUP + FRAMES; frame++) {
    for (let k = 0; k < built.length; k++) {
      const i = (k + frame) % built.length, b = built[i];
      gl.useProgram(b.program);
      gl.bindVertexArray(b.vao);
      gl.beginQuery(timer.TIME_ELAPSED_EXT, query);
      gl.clear(gl.COLOR_BUFFER_BIT);
      if (POINTS) gl.drawArraysInstanced(gl.POINTS, 0, geo.count, INSTANCES); else gl.drawElementsInstanced(gl.TRIANGLES, geo.indices.length, gl.UNSIGNED_INT, 0, INSTANCES);
      gl.endQuery(timer.TIME_ELAPSED_EXT);
      if (frame === WARMUP + FRAMES - 1) {
        const out = new Uint8Array(4);
        gl.readPixels(2, 2, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, out);
        pixel[i] = Array.from(out);
      }
      gl.flush();
      while (!gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE)) await next();
      if (frame >= WARMUP && !gl.getParameter(timer.GPU_DISJOINT_EXT)) times[i].push(Number(gl.getQueryParameter(query, gl.QUERY_RESULT)) / 1e6);
    }
  }
  if (gl.getError() !== gl.NO_ERROR) throw new Error('GL error');
  return { rows: built.map((b, i) => summary(b.c, times[i], pixel[i])), limits };
}

const out = document.getElementById('out')!;
try {
  const result = await (backend === 'webgl2' ? webgl2() : webgpu());
  const rows = result.rows;
  // Two layouts of the same data draw the same pixel, or an attribute is not read where it was written.
  for (const [a, b] of POINTS ? [] : [[2, 3], [4, 5]]) {
    if (rows[a].pixel.join() !== rows[b].pixel.join()) throw new Error(`${rows[a].name} drew ${rows[a].pixel}, ${rows[b].name} drew ${rows[b].pixel}`);
  }
  if (!POINTS && rows.some(r => !r.pixel.some(v => v > 0))) throw new Error('a case drew nothing');
  harness.stats = { backend, topology: POINTS ? 'points' : 'triangles', vertices: (QUADS + 1) ** 2, instances: INSTANCES, frames: FRAMES, ...result };
  out.textContent = JSON.stringify(harness.stats, null, 1);
  harness.ready = true;
} catch (error) {
  harness.error = error instanceof Error ? error.message : String(error);
  out.textContent = harness.error;
}

export {};
