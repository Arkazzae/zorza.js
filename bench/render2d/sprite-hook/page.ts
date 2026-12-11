import { createEngine2D, type BackendPreference } from '../../../src/2d/index.ts';
import { fail, finishChecks, frames, harness, readCanvas } from '../../../examples/lifecycle/harness.ts';
import { installGpuTimer } from '../../harness/gpu-timer.ts';

const args = new URLSearchParams(location.search);
const backend = (args.get('backend') ?? 'webgpu') as BackendPreference;
const mode = args.get('timings') ?? 'engine';
const audit = args.has('audit');
const uploadPhases = args.has('upload-phases');
const width = 896, height = 504, count = width * height, sourceFrames = 12;
const canvas = document.querySelector('canvas')!;
const input = Array.from({ length: sourceFrames }, (_, frame) => {
  const values = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const x = i % width, y = Math.floor(i / width);
    values[i] = ((x * 3 + y * 5 + frame) & 31) / 32;
  }
  return values;
});
const sample = `let p = vec2i(uv * vec2f(textureDimensions(field)));
let value = textureLoad(field, p, 0).r;
let contour = step(0.5, fract(value * 8.0));
return vec4f(contour, 0.0, 1.0 - contour, 1.0);`;
const wgsl = `
@group(0) @binding(0) var field: texture_2d<f32>;
struct Vertex { @builtin(position) position: vec4f, @location(0) uv: vec2f }
@vertex fn vertex(@location(0) aPosition: vec2f, @location(1) aUV: vec2f) -> Vertex {
  return Vertex(vec4f(aPosition, 0.0, 1.0), aUV);
}
@fragment fn fragment(in: Vertex) -> @location(0) vec4f {
  let uv = in.uv;
  ${sample}
}`;
const glVertex = `#version 300 es
in vec2 aPosition;
in vec2 aUV;
out vec2 uv;
void main() { gl_Position = vec4(aPosition, 0.0, 1.0); uv = aUV; }
`;
const glFragment = `#version 300 es
precision highp float;
uniform highp sampler2D field;
in vec2 uv;
out vec4 color;
void main() {
  ivec2 p = ivec2(uv * vec2(textureSize(field, 0)));
  float value = texelFetch(field, p, 0).r;
  float contour = step(0.5, fract(value * 8.0));
  color = vec4(contour, 0.0, 1.0 - contour, 1.0);
}
`;

const glPresent = `#version 300 es
precision highp float;
uniform highp sampler2D field;
out vec4 color;
void main() {
  vec3 c = texelFetch(field, ivec2(gl_FragCoord.xy), 0).rgb;
  vec3 encoded = mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(vec3(0.0031308), c));
  color = vec4(encoded, 1.0);
}
`;

async function glTimings(gl: WebGL2RenderingContext, update: (i: number) => void, paint: () => void): Promise<number[]> {
  const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
  if (!ext) return [];
  const queries: WebGLQuery[] = [];
  let tick = 0;
  try {
    await frames(() => {
      const query = gl.createQuery();
      if (!query) return false;
      queries.push(query);
      update(tick % sourceFrames);
      gl.beginQuery(ext.TIME_ELAPSED_EXT, query);
      paint();
      gl.endQuery(ext.TIME_ELAPSED_EXT);
      return ++tick < 24;
    });
    let poll = 0;
    await frames(() => ++poll < 60 && queries.some(query => !gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE)));
    if (gl.getParameter(ext.GPU_DISJOINT_EXT)) return [];
    return queries.flatMap(query => gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE)
      ? Number(gl.getQueryParameter(query, gl.QUERY_RESULT)) / 1e6 : []);
  } finally {
    for (const query of queries) gl.deleteQuery(query);
  }
}

async function glPhases(gl: WebGL2RenderingContext, paint: () => void) {
  const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
  if (!ext) throw new Error('Contour phase profiling requires GL timer queries');
  const methods = ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced'] as const;
  const calls = ['bindFramebuffer', 'bindBuffer', 'activeTexture', 'bindTexture', 'texImage2D',
    'texSubImage2D', 'clear', 'clearBufferfv', 'uniform1f', 'uniform4f', 'uniform4fv'] as const;
  const drawsByMethod: Record<string, number> = Object.fromEntries(methods.map(name => [name, 0]));
  const callsPerPaint: Record<string, number> = Object.fromEntries(calls.map(name => [name, 0]));
  const wrap = (name: typeof methods[number] | typeof calls[number], observe: () => void) => {
    const original = gl[name];
    Object.defineProperty(gl, name, { configurable: true, value: (...args: unknown[]) => {
      Reflect.apply(original, gl, args);
      observe();
    } });
  };
  const phases: [WebGLQuery, WebGLQuery][] = [];
  let active: WebGLQuery | null = null;
  let draws = 0, expectedDraws: number | undefined;
  try {
    for (const name of methods) wrap(name, () => {
      drawsByMethod[name]++;
      if (!active || ++draws !== 1) return;
      gl.endQuery(ext.TIME_ELAPSED_EXT);
      active = phases[phases.length - 1][1];
      gl.beginQuery(ext.TIME_ELAPSED_EXT, active);
    });
    for (const name of calls) wrap(name, () => { callsPerPaint[name]++; });
    let problem: unknown;
    await frames(() => {
      try {
        const first = gl.createQuery(), rest = gl.createQuery();
        if (!first || !rest) {
          if (first) gl.deleteQuery(first);
          if (rest) gl.deleteQuery(rest);
          throw new Error('Could not create contour phase queries');
        }
        phases.push([first, rest]);
        draws = 0;
        active = first;
        gl.beginQuery(ext.TIME_ELAPSED_EXT, active);
        paint();
        gl.endQuery(ext.TIME_ELAPSED_EXT);
        active = null;
        expectedDraws ??= draws;
        if (draws !== expectedDraws || draws < 1 || draws > 2) throw new Error('Unexpected draws in contour phase profile');
        return phases.length < 24;
      } catch (error) {
        problem = error;
        return false;
      }
    });
    if (problem) throw problem;
    let poll = 0;
    await frames(() => ++poll < 90 && phases.some(pair => pair.some(query => !gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE))));
    if (gl.getParameter(ext.GPU_DISJOINT_EXT) ||
      phases.some(pair => pair.some(query => !gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE)))) {
      throw new Error('Contour phase queries did not yield clean GPU timing');
    }
    const result = (query: WebGLQuery) => Number(gl.getQueryParameter(query, gl.QUERY_RESULT)) / 1e6;
    return {
      draws: expectedDraws, drawsByMethod, callsPerPaint: Object.fromEntries(
        Object.entries(callsPerPaint).map(([name, count]) => [name, count / phases.length])),
      contourMs: phases.map(([first]) => result(first)),
      presentationMs: expectedDraws === 2 ? phases.map(([, rest]) => result(rest)) : [],
    };
  } finally {
    if (active) gl.endQuery(ext.TIME_ELAPSED_EXT);
    for (const pair of phases) for (const query of pair) gl.deleteQuery(query);
    for (const name of [...methods, ...calls]) Reflect.deleteProperty(gl, name);
  }
}

async function main(): Promise<void> {
  if (uploadPhases && (backend !== 'webgpu' || mode !== 'engine')) {
    throw new Error('Upload phase profiling requires Zorza WebGPU');
  }
  const timer = backend === 'webgpu' && mode !== 'canvas2d' ? installGpuTimer() : null;
  if (timer) timer.captureViews = false;
  const image = new ImageData(width, height), packedPixels = new Uint32Array(image.data.buffer);
  const bytes = new Uint8Array(image.data.buffer);
  function paintOnCpu(frame: number): void {
    const data = input[frame];
    for (let i = 0; i < count; i++) packedPixels[i] = (data[i] * 16 & 1) === 0 ? 0xffff0000 : 0xff0000ff;
  }

  let update: (frame: number) => void, paint: () => void, dispose: () => void;
  let nativeValidation: { gpuErrors: number; lateCompiles: number } | undefined;
  let observed = mode === 'canvas2d' ? 'canvas2d' : backend;
  if (mode === 'canvas2d') {
    canvas.width = width; canvas.height = height;
    const context = canvas.getContext('2d', { alpha: false })!;
    update = paintOnCpu;
    paint = () => context.putImageData(image, 0, 0);
    dispose = () => {};
  } else if (mode === 'pixi' || mode === 'pixi-srgb') {
    const presentSrgb = mode === 'pixi-srgb';
    if (presentSrgb && backend !== 'webgl2') throw new Error('Pixi sRGB presentation diagnostic requires WebGL 2');
    const module = './pixi.min.mjs';
    const { BufferImageSource, Container, Mesh, MeshGeometry, RenderTexture, Shader, WebGLRenderer, WebGPURenderer } = await import(module);
    const renderer = backend === 'webgpu' ? new WebGPURenderer() : new WebGLRenderer();
    await renderer.init({ canvas, width, height, resolution: 1, antialias: false, backgroundAlpha: 1 });
    const scene = new Container();
    const source = new BufferImageSource({ resource: input[0], width, height, format: 'r32float', scaleMode: 'nearest' });
    const shader = Shader.from({
      gpu: {
        vertex: { source: wgsl, entryPoint: 'vertex' }, fragment: { source: wgsl, entryPoint: 'fragment' },
        gpuLayout: [[{ binding: 0, visibility: 2, texture: { sampleType: 'unfilterable-float' } }]],
      },
      gl: { vertex: glVertex, fragment: glFragment },
      resources: { field: source },
    });
    scene.addChild(new Mesh({
      geometry: new MeshGeometry({
        positions: new Float32Array([-1, 1, 1, 1, 1, -1, -1, -1]),
        uvs: new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]), indices: new Uint32Array([0, 1, 2, 0, 2, 3]),
      }),
      shader,
    }));
    update = frame => { source.resource = input[frame]; source.update(); };
    if (presentSrgb) {
      // Match Zorza's linear-blend sRGB target and presentation pass.
      const target = RenderTexture.create({ width, height, format: 'rgba8unorm-srgb', scaleMode: 'nearest' });
      const pass = new Mesh({
        geometry: new MeshGeometry({
          positions: new Float32Array([-1, -1, 3, -1, -1, 3]),
          uvs: new Float32Array([0, 0, 2, 0, 0, 2]), indices: new Uint32Array([0, 1, 2]),
        }),
        shader: Shader.from({ gl: { vertex: glVertex, fragment: glPresent }, resources: { field: target.source } }),
      });
      const offscreen = { container: scene, target, clear: true };
      paint = () => { renderer.render(offscreen); renderer.render(pass); };
      dispose = () => { renderer.destroy(); target.destroy(true); };
    } else {
      paint = () => renderer.render(scene);
      dispose = () => renderer.destroy();
    }
  } else {
    const engine = await createEngine2D(canvas, {
      backend, onError: message => { throw new Error(message); },
      spriteHooks: [{ name: 'contour', sourceFormat: 'r32float',
        wgsl: `fn sprite(i: SpriteHookIn) -> vec4f { let uv = i.uv; ${sample.replaceAll('field', 'source')} }` }],
    });
    observed = engine.backend;
    engine.resize(width, height);
    const camera = engine.createCamera({ x: width / 2, y: height / 2 });
    const scene = engine.createScene({ lineCapacity: 0, spriteCapacity: 1 });
    const texture = engine.createTexture({ width, height, format: 'r32float' });
    scene.addSprite({ texture, hook: { name: 'contour' } });
    update = frame => engine.writeTexture(texture, input[frame]);
    paint = () => engine.render(scene, camera);
    dispose = () => {
      nativeValidation = { gpuErrors: engine.stats.gpuErrors, lateCompiles: engine.stats.lateCompiles };
      if (nativeValidation.gpuErrors || nativeValidation.lateCompiles) throw new Error('Zorza reported GPU errors or late compiles');
      engine.destroy();
    };
  }

  const phasesCpu: { updateMs: number; nativeWriteMs: number; drawMs: number; wholeMs: number }[] = [];
  let writeCalls = 0, nativeWriteMs = 0;
  const queuePrototype = uploadPhases ? GPUQueue.prototype : undefined;
  const writeTexture = queuePrototype?.writeTexture;
  if (queuePrototype && writeTexture) {
    queuePrototype.writeTexture = function (...args) {
      const start = performance.now();
      Reflect.apply(writeTexture, this, args);
      nativeWriteMs += performance.now() - start;
      writeCalls++;
    };
  }
  function profile(frame: number, start: number, record: boolean): void {
    writeCalls = 0;
    nativeWriteMs = 0;
    update(frame);
    const updated = performance.now();
    paint();
    const finished = performance.now();
    if (writeCalls !== 1) throw new Error(`expected one native write per update, got ${writeCalls}`);
    if (record) phasesCpu.push({ updateMs: updated - start, nativeWriteMs, drawMs: finished - updated, wholeMs: finished - start });
  }
  const cpu: number[] = [], intervals: number[] = [];
  let previous = 0, tick = 0, firstFrameMs = 0;
  let result: Uint8ClampedArray | undefined;
  let firstDrawMs: number;
  const start = performance.now();
  try {
    if (uploadPhases) profile(0, start, true);
    else { update(0); paint(); }
    firstDrawMs = performance.now() - start;
    let problem: unknown;
    await frames(now => {
      try {
        const startDraw = performance.now();
        if (tick === 0) firstFrameMs = startDraw - start;
        if (uploadPhases) profile(tick % sourceFrames, startDraw, tick >= 24);
        else { update(tick % sourceFrames); paint(); }
        if (tick >= 24) {
          cpu.push(uploadPhases ? phasesCpu[phasesCpu.length - 1].wholeMs : performance.now() - startDraw);
          intervals.push(now - previous);
        }
        previous = now;
        if (tick === 95) result = readCanvas(canvas);
        return tick++ < 95;
      } catch (error) {
        problem = error;
        return false;
      }
    });
    if (problem) throw problem;
  } finally {
    if (queuePrototype && writeTexture) queuePrototype.writeTexture = writeTexture;
  }
  paintOnCpu(95 % sourceFrames);
  let maxDiff = 0;
  for (let i = 0; i < bytes.length; i++) maxDiff = Math.max(maxDiff, Math.abs(bytes[i] - result![i]));
  if (maxDiff) throw new Error(`contour raster differs by ${maxDiff}`);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(result!)));
  let timings: readonly number[] = [];
  const gl = backend === 'webgl2' && mode !== 'canvas2d' ? canvas.getContext('webgl2') : null;
  const info = gl?.getExtension('WEBGL_debug_renderer_info');
  const glRenderer = gl && info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : null;
  if (timer?.available) {
    timer.beginWindow();
    let frame = 0;
    await frames(() => {
      update(frame % sourceFrames);
      timer.beginFrame(frame);
      paint();
      timer.endFrame();
      return ++frame < 24;
    });
    await timer.drain();
    timings = timer.busy;
  } else if (gl) timings = await glTimings(gl, update, paint);
  // The split queries use a pre-uploaded field on all lanes, so the profile
  // measures the two draws under the same texture-update scope.
  const phases = args.has('gl-phases') && gl ? await glPhases(gl, paint) : undefined;
  if (audit && mode !== 'canvas2d' && (timings.length !== 24 || timings.some(ms => !Number.isFinite(ms) || ms <= 0))) {
    throw new Error('Expected 24 finite positive hardware GPU samples');
  }
  if (audit) {
    for (let frame = 0; frame < sourceFrames; frame++) {
      update(frame);
      paint();
      const observed = readCanvas(canvas);
      paintOnCpu(frame);
      if (observed.some((channel, i) => channel !== bytes[i])) {
        throw new Error(`contour texture update differs at input frame ${frame}`);
      }
    }
  }
  const percentile = (values: readonly number[], p: number): number | undefined =>
    values.slice().sort((a, b) => a - b)[Math.ceil(values.length * p) - 1];

  dispose();
  harness.stats.hookTiming = {
    mode, backend: observed, glRenderer, firstDrawMs, firstFrameMs, maxDiff,
    hash: Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join(''),
    frameP99Ms: percentile(intervals, 0.99), cpuMeanMs: cpu.reduce((sum, item) => sum + item, 0) / cpu.length,
    cpuP99Ms: percentile(cpu, 0.99), gpuMs: percentile(timings, 0.5), gpuSamples: timings.length, phases,
    ...(uploadPhases && { firstUsePhasesMs: phasesCpu[0], warmedPhasesMs: phasesCpu.slice(1) }),
    ...(audit && {
      referenceFrames: sourceFrames,
      cpuSampleMs: cpu, frameSampleMs: intervals, gpuSampleMs: timings,
      gpuPasses: timer?.passFrame?.passes.map(({ label, startMs, endMs }) => ({ label, startMs, endMs })),
      nativeValidation,
    }),
  };
  finishChecks();
  const animate = (): void => { harness.frame++; requestAnimationFrame(animate); };
  requestAnimationFrame(animate);
}
main().catch(error => fail(String(error)));
