// GPU check of depth of field on WebGL 2: the renderer's passes (src/render/gl/dof.ts over shaders/gl/dof.glsl.ts) on a
// fixed frame, each stage against the CPU twin (src/render/dof-math.ts) fed the GPU's previous stage, as
// examples/dof-check/ holds the WebGPU passes to it. GL rows count from the bottom, so the page uploads the frame turned
// over (the rendered sub-rectangle from the texture's first row, as the renderer draws it) and turns each read-back
// stage upright before comparing. The frame is test/render/dof-math.test.ts's bands (2 m, 5 m in focus, 20 m) on a
// 128 × 90 target, whose 45 half-resolution rows leave a partial last row of tiles, with a near bar (1.5 m) across the
// bottom rows, so tiles counted from the wrong edge or a stage turned the wrong way fail. It runs twice: at full size,
// and with a 96 × 68 sub-rectangle rendered (render scale), whose taps must clamp inside it.
// Run with
//   node tools/build.ts && node tools/shot.ts --page examples/dof-check-gl/index.html --frames 5
// A failed check sets __zorza.error, so tools/shot.ts exits non-zero.

import { createMemory, type GlOwner } from '../../src/gpu/resources.ts';
import { createGlTexture } from '../../src/gpu/resources-gl.ts';
import { dofGather, dofPrefilter, dofTiles, type DofImage, type DofParams } from '../../src/render/dof-math.ts';
import { createGlDof, drawGlDof, fitGlDof } from '../../src/render/gl/dof.ts';
import { POST_BINDING } from '../../src/render/gl/programs.ts';
import { dofSizes, POST_FLOATS, PostStruct } from '../../src/render/post-settings.ts';
import { f32Index } from '../../src/render/struct-layout.ts';

const harness = { ready: false, error: null as string | null, frame: 0, stats: {} as Record<string, unknown>, backend: 'webgl2' };
Object.assign(globalThis, { __zorza: harness });

const W = 128, H = 90, NEAR = 0.1;
const P: DofParams = { k: 8, focusOverNear: 5 / NEAR, maxRadius: 12, samples: 64 };
/** Outside the rendered sub-rectangle: a colour and depth no tap may reach. */
const OUTSIDE = [1, 0, 1, 1], OUTSIDE_DEPTH = 1;

function toHalf(v: number): number {
  const f = new Float32Array([v]), x = new Uint32Array(f.buffer)[0];
  const sign = (x >>> 16) & 0x8000, e = ((x >>> 23) & 0xff) - 127 + 15, m = x & 0x7fffff;
  if (e <= 0) return sign | Math.round((m | 0x800000) / 2 ** (14 - e));
  if (e >= 31) return sign | 0x7c00;
  return sign | ((e << 10) + Math.round(m / 8192));
}
function fromHalf(h: number): number {
  const s = h & 0x8000 ? -1 : 1, e = (h >>> 10) & 0x1f, m = h & 0x3ff;
  return e === 0 ? s * m * 2 ** -24 : e === 31 ? (m ? NaN : s * Infinity) : s * (1 + m / 1024) * 2 ** (e - 15);
}

/** The frame over a W × H target, rendered into its top-left rw × rh (rows top to bottom, as the twin reads them). */
function fixture(rw: number, rh: number): { scene: DofImage; depth: Float32Array } {
  const data = new Float32Array(W * H * 4), depth = new Float32Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x;
    if (x >= rw || y >= rh) { data.set(OUTSIDE, i * 4); depth[i] = OUTSIDE_DEPTH; continue; }
    const bar = y >= rh - 10, dist = bar ? 1.5 : x < 40 ? 2 : x < 88 ? 5 : 20, on = ((x >> 2) + (y >> 2)) & 1;
    const c = bar ? (on ? [1, 0.6, 0] : [0.2, 0, 0.4]) : x < 40 ? (on ? [1, 0.1, 0.1] : [1, 1, 1]) : x < 88 ? (on ? [0.1, 0.8, 0.1] : [0, 0, 0]) : (on ? [0.1, 0.2, 1] : [1, 1, 1]);
    data.set([c[0], c[1], c[2], 1], i * 4);
    depth[i] = NEAR / dist;
  }
  // The scene as an RGBA16F target stores it.
  return { scene: { width: W, height: H, data: data.map((v) => fromHalf(toHalf(v))) }, depth };
}

/** The post block writePostUniforms writes for this frame's sizes (the fields depth of field reads). */
function postUniform(rw: number, rh: number): Float32Array {
  const f = new Float32Array(POST_FLOATS), u = new Uint32Array(f.buffer);
  const at = (field: string): number => f32Index(PostStruct, field);
  f.set([rw / W, rh / H, rw >= W ? 1 : (rw - 0.5) / W, rh >= H ? 1 : (rh - 0.5) / H], at('sceneUv'));
  f.set([W, H, rw, rh], at('sceneSize'));
  u[at('mode') + 3] = P.samples;
  f.set([P.k, P.focusOverNear, P.maxRadius, 0], at('dof'));
  return f;
}

/** Rows of a top-to-bottom image turned into GL's order (and back). */
function turned<T extends Float32Array | Uint16Array>(data: T, width: number, height: number, channels: number): T {
  const out = data.slice() as T, row = width * channels;
  for (let y = 0; y < height; y++) out.set(data.subarray(y * row, (y + 1) * row), (height - 1 - y) * row);
  return out;
}

const VERTEX = `#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p.x * 2.0 - 1.0, 1.0 - p.y * 2.0, 0.0, 1.0);
}`;
// Writes an R32F texture into the depth renderbuffer, texel for texel.
const DEPTH_FRAGMENT = `#version 300 es
precision highp float;
uniform highp sampler2D src;
void main() { gl_FragDepth = texelFetch(src, ivec2(gl_FragCoord.xy), 0).r; }`;

function program(gl: WebGL2RenderingContext, fragment: string): WebGLProgram {
  const p = gl.createProgram()!;
  for (const [type, text] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, fragment]] as const) {
    const s = gl.createShader(type)!;
    gl.shaderSource(s, text);
    gl.compileShader(s);
    gl.attachShader(p, s);
  }
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(`depth writer: ${gl.getProgramInfoLog(p)}`);
  return p;
}

interface Stages { coc: DofImage; tiles: DofImage; gather: DofImage }

function runGl(gl: WebGL2RenderingContext, scene: DofImage, depth: Float32Array, rw: number, rh: number): Stages {
  const owner: GlOwner = { gl, lost: false }, mem = createMemory();
  const post = gl.createBuffer();
  gl.bindBuffer(gl.UNIFORM_BUFFER, post);
  gl.bufferData(gl.UNIFORM_BUFFER, postUniform(rw, rh), gl.STATIC_DRAW);
  gl.bindBufferBase(gl.UNIFORM_BUFFER, POST_BINDING, post);

  // The scene colour, turned into GL's rows: the rendered sub-rectangle from the first row up.
  const sceneTex = createGlTexture(owner, mem, { label: 'scene', width: W, height: H, internalFormat: gl.RGBA16F, bytesPerTexel: 8 }, 'target');
  const glScene = new Float32Array(W * H * 4), glDepth = new Float32Array(W * H);
  for (let y = 0; y < H; y++) {
    // GL row y holds the rendered row rh − 1 − y, and the rows past the sub-rectangle hold what lies outside it.
    const src = y < rh ? rh - 1 - y : y;
    glScene.set(scene.data.subarray(src * W * 4, (src + 1) * W * 4), y * W * 4);
    glDepth.set(depth.subarray(src * W, (src + 1) * W), y * W);
  }
  gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, W, H, gl.RGBA, gl.HALF_FLOAT, Uint16Array.from(glScene, toHalf));
  const depthSrc = createGlTexture(owner, mem, { label: 'depth source', width: W, height: H, internalFormat: gl.R32F, bytesPerTexel: 4 });
  gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, W, H, gl.RED, gl.FLOAT, glDepth);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);

  // The main pass's framebuffer as the renderer has it: a depth renderbuffer (one sample here).
  const fbo = gl.createFramebuffer()!, rb = gl.createRenderbuffer()!;
  gl.bindRenderbuffer(gl.RENDERBUFFER, rb);
  gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT32F, W, H);
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, rb);
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  gl.viewport(0, 0, W, H);
  gl.enable(gl.DEPTH_TEST);
  gl.depthFunc(gl.ALWAYS);
  gl.depthMask(true);
  const writer = program(gl, DEPTH_FRAGMENT);
  gl.useProgram(writer);
  gl.uniform1i(gl.getUniformLocation(writer, 'src'), 0);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, depthSrc.handle);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  gl.disable(gl.DEPTH_TEST);

  const sampler = gl.createSampler()!;
  gl.samplerParameteri(sampler, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.samplerParameteri(sampler, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  const dof = createGlDof(gl);
  // The canvas is the target's size: the sub-rectangle is the render scale's.
  fitGlDof(owner, mem, dof, W, H, W, H);
  drawGlDof(dof, fbo, sceneTex.handle, sampler, rw, rh, 1);

  const read = (i: number): DofImage => {
    const t = dof.textures[i], data = new Float32Array(t.width * t.height * 4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, dof.framebuffers[i]);
    gl.readPixels(0, 0, t.width, t.height, gl.RGBA, gl.FLOAT, data);
    return { width: t.width, height: t.height, data: turned(data, t.width, t.height, 4) };
  };
  const stages = { coc: read(0), tiles: read(1), gather: read(2) };
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  const error = gl.getError();
  if (error !== gl.NO_ERROR) throw new Error(`WebGL error 0x${error.toString(16)}`);
  return stages;
}

interface Diff { max: number; mean: number; over: number; worst: string }

/** Per-pixel largest channel difference (channels `from` to `to`): its largest and mean, and the share of pixels over `tolerance`. */
function diff(got: DofImage, want: DofImage, from: number, to: number, tolerance: number): Diff {
  let max = 0, sum = 0, over = 0, worst = '';
  const n = got.width * got.height;
  for (let i = 0; i < n; i++) {
    let d = 0;
    for (let c = from; c < to; c++) d = Math.max(d, Math.abs(got.data[i * 4 + c] - want.data[i * 4 + c]));
    if (d > max) {
      max = d;
      const x = i % got.width, y = Math.floor(i / got.width), g = [...got.data.subarray(i * 4, i * 4 + 4)], w = [...want.data.subarray(i * 4, i * 4 + 4)];
      worst = `(${x}, ${y}) gl [${g.map((v) => v.toFixed(4))}] twin [${w.map((v) => v.toFixed(4))}]`;
    }
    sum += d;
    if (d > tolerance) over++;
  }
  return { max, mean: sum / n, over: over / n, worst };
}

/**
 * The prefilter's largest colour difference beyond what its filter may miss: the driver places a linear tap to 1/256 of
 * a texel, which the twin does not, so a channel may differ by that share of the steps between the texels the tap reads.
 */
function beyondFilter(got: DofImage, want: DofImage, scene: DofImage, rw: number, rh: number): number {
  let worst = 0;
  for (let y = 0; y < got.height; y++) for (let x = 0; x < got.width; x++) {
    const x0 = Math.floor(((x + 0.5) / got.width) * rw - 0.5), y0 = Math.floor(((y + 0.5) / got.height) * rh - 0.5);
    const o = (y * got.width + x) * 4;
    for (let c = 0; c < 3; c++) {
      const t = (i: number, j: number): number => scene.data[(Math.min(Math.max(y0 + j, 0), rh - 1) * W + Math.min(Math.max(x0 + i, 0), rw - 1)) * 4 + c];
      const alongX = Math.max(Math.abs(t(1, 0) - t(0, 0)), Math.abs(t(1, 1) - t(0, 1)));
      const alongY = Math.max(Math.abs(t(0, 1) - t(0, 0)), Math.abs(t(1, 1) - t(1, 0)));
      worst = Math.max(worst, Math.abs(got.data[o + c] - want.data[o + c]) - (alongX + alongY) / 256);
    }
  }
  return worst;
}

function check(gl: WebGL2RenderingContext, rw: number, rh: number, name: string): { checks: { name: string; pass: boolean }[]; stages: Record<string, Diff> } {
  const { scene, depth } = fixture(rw, rh);
  const got = runGl(gl, scene, depth, rw, rh);
  const [hw, hh] = dofSizes(W, H).half;
  const prefiltered = dofPrefilter(scene, depth, rw, rh, hw, hh, P);
  // Each stage from the GPU's previous one; the passes store RGBA16F (CoC, result) and R16F (tiles).
  const stages = {
    // Half floats: 2^-11 of the value; colour ≤ 1, CoC ≤ 12.
    prefilterColour: diff(got.coc, prefiltered, 0, 3, 1e-3),
    prefilterCoc: diff(got.coc, prefiltered, 3, 4, 1e-2),
    tiles: diff(got.tiles, dofTiles(got.coc), 0, 1, 0),
    // A few round(cos(a) · r) offsets land one pixel over (f32 rotation), each about one sample's share of a step.
    gather: diff(got.gather, dofGather(got.coc, got.tiles, P), 0, 4, 4e-3),
  };
  const lastTileRow = (got.tiles.height - 1) * got.tiles.width;
  // At full size every tap is at the middle of four texels, which 1/256 steps hold exactly.
  const colourOff = rw === W && rh === H ? stages.prefilterColour.max : beyondFilter(got.coc, prefiltered, scene, rw, rh);
  const checks = [
    { name: `${name}: prefilter colour`, pass: colourOff < 2e-3 },
    { name: `${name}: prefilter CoC`, pass: stages.prefilterCoc.max < 1e-2 },
    { name: `${name}: tiles`, pass: stages.tiles.max === 0 },
    { name: `${name}: gather`, pass: stages.gather.mean < 1e-3 && stages.gather.over < 0.02 && stages.gather.max < 0.1 },
    // The fixture is worth checking: the near bar reaches the last row of tiles, and the in-focus band (at x 76 of the
    // frame, 36 pixels from the near band and far above the bar) stays sharp.
    { name: `${name}: the near bar fills the last row of tiles`, pass: got.tiles.data[lastTileRow * 4] > 1 },
    { name: `${name}: the in-focus band away from the near ones stays sharp`, pass: got.gather.data[(4 * hw + Math.floor((76 * hw) / rw)) * 4 + 3] === 0 },
  ];
  return { checks, stages };
}

function main(): void {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const gl = canvas.getContext('webgl2');
  if (!gl) throw new Error('no WebGL 2 context');
  if (!gl.getExtension('EXT_color_buffer_float')) throw new Error('no EXT_color_buffer_float');
  const full = check(gl, W, H, 'full'), scaled = check(gl, 96, 68, 'render scale 0.75');
  const checks = [...full.checks, ...scaled.checks];
  harness.stats = { checks, full: full.stages, scaled: scaled.stages, renderer: gl.getParameter(gl.RENDERER) };
  const failed = checks.filter((c) => !c.pass).map((c) => c.name);
  if (failed.length > 0) harness.error = `WebGL 2 depth of field checks failed: ${failed.join(', ')} ${JSON.stringify({ full: full.stages, scaled: scaled.stages })}`;
  harness.ready = true;
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

try {
  main();
} catch (e) {
  harness.error = e instanceof Error ? `${e.message}\n${e.stack}` : String(e);
}
