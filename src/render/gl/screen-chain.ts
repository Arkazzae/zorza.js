// A screen pass chain on WebGL 2 (screen-chain.ts is the WebGPU twin, screen-chain-plan.ts plans both), loaded only for a
// scene that gives a list of passes. Every pass is a full-screen program of its own, linked while the scene loads. A
// pass that writes the scene colour reads a copy of it (copyTexSubImage2D) and draws into the framebuffer that holds it;
// one with its own target draws into a framebuffer of the chain's. GL rows: a rectangle starts at a texture's first row,
// its bottom, so a uv from the top left reads row height − 1 − y. An 8-bit scene target holds c / (1 + max(c))
// (forward.glsl.ts RANGE_COMPRESSED), and so does every 'color' target before the output pass: decoded for the hook and
// encoded again after it.
//
// Each view keeps its targets in the memory scope it is given, framebuffers included, so releasing the scope deletes
// them. They are made the first frame the view runs the chain and again when its targets' size changes.

import { fail } from '../../core/assert.ts';
import { linkProgram } from '../../gpu/gl.ts';
import { COUNT_NONE, record, release, type GlObject, type GlOwner, type GlTexture, type GpuMemory } from '../../gpu/resources.ts';
import { createGlBuffer, createGlTexture } from '../../gpu/resources-gl.ts';
import { hookGlslNames } from '../../gpu/hooks/wgsl-glsl.ts';
import { FRAME_GLSL, GLSL_HEADER } from '../../../shaders/gl/common.glsl.ts';
import { OUTPUT_VERTEX_GLSL } from '../../../shaders/gl/output.glsl.ts';
import { SCREEN_PARAMS_BINDING, SCREEN_PARAMS_BLOCK, type ScreenPassDesc } from '../hook-core.ts';
import { BEFORE_VOLUMES, chainOnly, planScreenChain, type PlannedPass, type ScreenChainPlan } from '../screen-chain-plan.ts';
import type { ScreenHookDef } from '../screen-hooks.ts';
import { atOutputSize, chainValues, historyHolds, isLate, KeptViews, lacksMotion, PassRests, runsIn, targetSize, type ChainTemporal, type HistoryKey, type KeptView, type SceneChain } from '../screen-chain-shared.ts';
import { glslIdentifiers } from './identifiers.ts';
import type { GlPassTiming } from './pass-times.ts';
import { DEPTH_PASS_FRAME_BINDING } from './screen-depth-pass.ts';
import { glScreenDecls, glScreenParamsBlock } from './screen-decls.ts';
import type { Targets } from './views-gl.ts';
import type { QualityKnobs } from '../quality.ts';
import { GL_SCREEN_ENGINE_NAMES } from './screen-hooks.ts';

const ZEROS = new Float32Array(4);

/** vec4 of a pass's rectangles before its sources': the view's origin, and the scene colour's rectangle. */
const HEAD = 2;
/** vec4 after its sources' of a pass that reads motion: the background's reprojection matrix. */
const MOTION = 4;

/** The vec4 of a pass's rectangles. */
const rectCount = (pass: PlannedPass): number => HEAD + pass.sources.length + (pass.def.effect?.motion === true ? MOTION : 0);

/** How the scene target is stored: whether it is range-compressed, and a transparent canvas's premultiplied colour. */
export interface GlChainContext {
  readonly rangeCompressed: boolean;
  readonly transparent: boolean;
}

/** Whether the colour-format textures a pass of `stage` reads and writes are range-compressed. */
function compresses(c: GlChainContext, pass: PlannedPass): boolean {
  return c.rangeCompressed && pass.stage !== 'after-output';
}

/**
 * An engine-owned pass's fragment stage (ScreenEffect): the declarations a hook pass has, the velocity after the
 * inputs, then its source, which declares `main`. Rows stay GL's: it works in gl_FragCoord texels.
 */
function composeGlEffectPass(pass: PlannedPass, source: string, motion: boolean, transparent: boolean): string {
  const def = pass.def;
  return `${GLSL_HEADER}// ---- screen pass ${pass.name}: effect ${def.name}
${FRAME_GLSL}
uniform highp sampler2D sceneColor;
${def.depth ? 'uniform highp sampler2D screenDepth;\n' : ''}uniform vec4 screenRects[${rectCount(pass)}];
${glScreenParamsBlock(def)}${
  pass.sources.map((_, k) => `uniform highp sampler2D screenInput${k};\n`).join('')}${
  motion ? 'uniform highp sampler2D velocityTex;\n' : ''}const bool TRANSPARENT = ${transparent};
out vec4 fragColor;
${source}`;
}

/** One pass's fragment stage. */
export function composeGlScreenPass(plan: ScreenChainPlan, pass: PlannedPass, c: GlChainContext): string {
  if (pass.def.effect !== undefined) return composeGlEffectPass(pass, pass.def.effect.source, pass.def.effect.motion, c.transparent);
  const def = pass.def, decls = glScreenDecls(def), packed = compresses(c, pass);
  const straight = c.transparent ? '(c.a > 0.0 ? c.rgb / c.a : vec3(0.0))' : 'c.rgb';
  const tap = (texture: string, rect: string): string => `{
  vec2 size = vec2(textureSize(${texture}, 0));
  return textureLod(${texture}, min(vec2(uv.x, 1.0 - uv.y) * ${rect}, ${rect} - 0.5) / size, 0.0);
}`;
  const sources = pass.sources.map((s, k) => {
    // The forward pass's opaque picture: linear radiance (an HDR target), premultiplied on a transparent canvas.
    if (s.pass === BEFORE_VOLUMES) return `uniform highp sampler2D screenInput${k};
vec4 screenInputTap${k}(vec2 uv) ${tap(`screenInput${k}`, `screenRects[${HEAD + k}].xy`)}
vec4 screenInputRead${k}(vec2 uv) {
  vec4 c = screenInputTap${k}(uv);
  return vec4(${straight}, 1.0);
}`;
    const source = plan.passes[s.pass], color = source.format === 'color';
    // Decoded as its writer stored it, which another stage may have done otherwise than this one.
    const written = color && compresses(c, source);
    const value = !color ? '' : written === packed ? `decodeScene(screenInputTap${k}(uv).rgb), `
      : written ? 'stored / max(1.0 - max(stored.r, max(stored.g, stored.b)), 1.0 / 256.0), ' : `screenInputTap${k}(uv).rgb, `;
    const stored = written && !packed ? `  vec3 stored = screenInputTap${k}(uv).rgb;\n` : '';
    // '<pass>@last': the stored four values (a colour decoded), zeros while there are none or a value is not finite.
    const last = `  if (screenRects[${HEAD + k}].z == 0.0) { return vec4(0.0); }
  vec4 value = screenInputTap${k}(uv);
  if (any(equal(floatBitsToUint(value) & uvec4(0x7f800000u), uvec4(0x7f800000u)))) { return vec4(0.0); }
  return ${color ? `vec4(${value}value.a)` : 'value'};`;
    const read = s.last ? last : s.history
      ? `  if (screenRects[${HEAD + k}].z == 0.0) { return vec4(0.0); }
  vec4 r = vec4(${color ? value : `screenInputTap${k}(uv).rgb, `}1.0);
  // screen-chain.ts: what is not finite (by the bits) is read as black, so it does not stay in the history.
  return all(notEqual(floatBitsToUint(r.rgb) & 0x7f800000u, uvec3(0x7f800000u))) ? r : vec4(0.0, 0.0, 0.0, 1.0);`
      : color ? `  return vec4(${value}screenInputTap${k}(uv).a);` : `  return screenInputTap${k}(uv);`;
    return `uniform highp sampler2D screenInput${k};
vec4 screenInputTap${k}(vec2 uv) ${tap(`screenInput${k}`, `screenRects[${HEAD + k}].xy`)}
vec4 screenInputRead${k}(vec2 uv) {
${stored}${read}
}`;
  }).join('\n');
  const aliases = pass.inputs.map((i) => `vec4 ${i.alias}At(vec2 uv) { return ${
    i.kind === 'color' ? 'vec4(sceneColorAt(uv), 1.0)' : i.kind === 'depth' ? 'vec4(sceneDepthAt(uv), 0.0, 0.0, 1.0)' : `screenInputRead${i.source}(uv)`
  }; }`).join('\n');
  const depth = def.depth ? `uniform highp sampler2D screenDepth;
float sceneDepthAt(vec2 uv) {
  ivec2 pixel = clamp(ivec2(uv * frame.viewport.xy), ivec2(0), ivec2(frame.viewport.xy) - ivec2(1));
  return texelFetch(screenDepth, ivec2(pixel.x, int(frame.viewport.y) - 1 - pixel.y), 0).r;
}
vec3 sceneWorldAt(vec2 uv, float depth) {
  vec4 p = frame.invViewProj * vec4(uv * vec2(2.0, -2.0) + vec2(-1.0, 1.0), depth, 1.0);
  float w = max(p.w, 1e-8);
  return (p.xyz + frame.camera.xyz * (w - p.w)) / w;
}
vec4 sceneProject(vec3 world) {
  vec4 p = frame.viewProj * vec4(world, 1.0);
  return vec4(p.xy * vec2(0.5, -0.5) + vec2(0.5 * p.w), p.zw);
}
` : '';
  const typed = (def.textures ?? []).map((t) => `uniform highp ${t.dimension === '3d' ? 'sampler3D' : 'sampler2DArray'} ${t.name};\n`).join('');
  // The scene colour is encoded as the pass's stage says: a copy made after the output pass holds display colour.
  const base = `${GLSL_HEADER}${packed ? '#define RANGE_COMPRESSED\n' : ''}// ---- screen pass ${pass.name}: hook ${def.name}
${FRAME_GLSL}
uniform highp sampler2D sceneColor;
uniform vec4 screenRects[${HEAD + pass.sources.length}];
in vec2 v_uv;
out vec4 fragColor;
${decls.text}
vec3 decodeScene(vec3 c) {
#ifdef RANGE_COMPRESSED
  c /= max(1.0 - max(c.r, max(c.g, c.b)), 1.0 / 256.0);
#endif
  return c;
}
vec3 encodeScene(vec3 c) {
#ifdef RANGE_COMPRESSED
  c /= 1.0 + max(c.r, max(c.g, c.b));
#endif
  return c;
}
vec4 sceneTap(vec2 uv) ${tap('sceneColor', 'screenRects[1].xy')}
vec3 sceneColorAt(vec2 uv) {
  vec4 c = sceneTap(uv);
  return decodeScene(${straight});
}
${depth}${sources}
${typed}${aliases}
ScreenHookIn screenHookIn() {
  return ScreenHookIn(v_uv, screenRects[0].xy + v_uv * frame.output_.xy, frame.output_.xy, frame.time.x${decls.params});
}
`;
  const hook = hookGlslNames(def.module, { reserved: glslIdentifiers(base) });
  const read = pass.writesColor
    ? `  vec4 c = texelFetch(sceneColor, ivec2(gl_FragCoord.xy), 0);
${def.distort ? `  c = sceneTap(${hook.name('distort')}(hc));\n` : ''}`
    : `  vec4 c = sceneTap(${def.distort ? `${hook.name('distort')}(hc)` : 'v_uv'});\n`;
  const out = pass.writesColor ? `vec4(encodeScene(hdr)${c.transparent ? ' * c.a' : ''}, c.a)`
    : `vec4(${pass.format === 'color' ? 'encodeScene(hdr)' : 'hdr'}, 1.0)`;
  return `${base}
${hook.text}
void main() {
  ScreenHookIn hc = screenHookIn();
${read}  vec3 hdr = decodeScene(${straight});
${def.four ? `  fragColor = ${hook.name(def.display ? 'display' : 'grade')}(hc, ${def.display && def.grade ? `${hook.name('grade')}(hc, hdr)` : 'hdr'});` : `${def.grade ? `  hdr = ${hook.name('grade')}(hc, hdr);\n` : ''}${def.display ? `  hdr = ${hook.name('display')}(hc, hdr);\n` : ''}  fragColor = ${out};`}
}
`;
}

/** What a chain reads of a camera view's destination (views-gl.ts GlViewDestination). */
interface GlChainDestination {
  readonly x: number;
  readonly y: number;
  readonly fresh?: boolean;
  readonly clear: boolean;
}

/** Where one view draws this frame, reused. */
interface GlChainFrame {
  x: number;
  y: number;
  frame: number;
  camera: object;
  cuts: number;
  /** With a temporal resolve running, the view's record finds this frame continuous with its last (historyHolds). */
  continuous: boolean;
  fresh: boolean;
  intoTexture: boolean;
  /** The rendered rectangle and the view's output size. */
  renderWidth: number;
  renderHeight: number;
  width: number;
  height: number;
  /** The view's temporal resolve when it runs this frame (gl/taa.ts), else null. */
  temporal?: (ChainTemporal & { velocityTexture(): WebGLTexture | null }) | null;
}

interface Target {
  readonly texture: GlTexture;
  readonly fbo: WebGLFramebuffer;
  readonly object: GlObject;
}

/** One view's chain for the frame (gl/renderer.ts calls it). */
export interface GlChainRun {
  /**
   * The passes before (`after` false) or after the temporal resolve: `scene` is the framebuffer holding the scene
   * colour, `depth` its single-sample depth (null when no pass reads it).
   */
  encode(after: boolean, scene: WebGLFramebuffer, depth: WebGLTexture | null): void;
  /** What the output pass draws into when the view has passes after it, else null. */
  readonly display: WebGLFramebuffer | null;
  /**
   * The passes after the output pass, then the result into the canvas, or into the rectangle of it that `dest` says,
   * after clearing the whole canvas if `dest` says so.
   */
  finish(depth: WebGLTexture | null, dest: GlChainDestination | null): void;
}

export interface GlScreenChain extends SceneChain {
  /** zorzajs/pass-times while it measures (pass-times.ts). */
  timing: GlPassTiming | null;
  /** Whether the passes of a view read depth; `intoTexture`: it draws into a texture. */
  needsDepth(intoTexture: boolean): boolean;
  /** Whether a pass that runs reads 'beforeVolumes', so the main pass keeps its opaque picture. */
  keepsPicture(intoTexture: boolean): boolean;
  /**
   * The chain for this frame of the view that draws with `targets`, its own made in `mem`. `dest` is where a camera
   * view draws (null for the single camera), `continuous` whether its record finds this frame continuous with its last
   * (historyHolds); the four sizes are the rendered rectangle and the view's output.
   */
  begin(
    targets: Targets, mem: GpuMemory, dest: GlChainDestination | null, intoTexture: boolean, frame: number, camera: object,
    cuts: number, continuous: boolean, renderWidth: number, renderHeight: number, width: number, height: number,
    temporal: GlChainFrame['temporal'],
  ): GlChainRun;
  /** Writes the parameters changed since the last frame; returns the bytes. */
  upload(): number;
  /** Releases the canvas's opaque picture from `mem`, when the scene that read it goes. */
  dropPicture(mem: GpuMemory): void;
}

interface PassProgram {
  readonly program: WebGLProgram;
  readonly rects: WebGLUniformLocation | null;
}

class ViewState implements GlChainRun {
  width = 0; height = 0; canvasWidth = 0; canvasHeight = 0; color: GlTexture | null = null;
  slots: (Target | null)[] = [];
  /** The two textures of each pass that has a pair. */
  histories: (readonly Target[] | null)[] = [];
  /** The store of this view's kept passes, or null in a chain that keeps none. */
  kept: KeptView<Target> | null = null;
  screen: Target | null = null;
  display: WebGLFramebuffer | null = null;
  parity = 0;
  holds = false;
  intoTexture = false;
  temporal: GlChainFrame['temporal'] = null;
  renderWidth = 0; renderHeight = 0;
  x = 0; y = 0;
  /** The view's targets this frame, whose opaque picture an input 'beforeVolumes' reads. */
  targets: Targets | null = null;
  readonly used: Int32Array;
  readonly before: Int32Array;
  readonly rects: Float32Array[];
  /** PassRests.count of each pass at the last frame this view ran it, and at the last clear of each of its textures. */
  readonly seen: Uint32Array;
  readonly cleared: Uint32Array;
  readonly key: HistoryKey = { frame: -1, camera: null, cuts: 0 };

  private readonly chain: Chain;
  private readonly mem: GpuMemory;

  constructor(chain: Chain, mem: GpuMemory) {
    this.chain = chain;
    this.mem = mem;
    this.used = new Int32Array(chain.plan.passes.length * 2);
    this.before = new Int32Array(chain.plan.passes.length * 2);
    this.rects = chain.plan.passes.map((p) => new Float32Array(rectCount(p) * 4));
    this.seen = new Uint32Array(chain.plan.passes.length);
    this.cleared = new Uint32Array(chain.plan.passes.length * 2);
  }

  private free(t: Target | null): void {
    if (t === null) return;
    release(this.mem, t.texture);
    release(this.mem, t.object);
  }

  /** Makes the view's targets for the sizes of `targets`, releasing those it had. */
  allocate(targets: Targets): void {
    for (const s of this.slots) this.free(s);
    for (const [i, h] of this.histories.entries()) if (h !== null && !this.chain.plan.passes[i].keep) for (const t of h) this.free(t);
    this.free(this.screen);
    this.slots = []; this.histories = []; this.screen = null; this.display = null;
    this.cleared.fill(0);
    const { plan } = this.chain, size = this.chain.size;
    const needed = new Set<number>();
    for (const p of plan.passes) if (runsIn(p, this.intoTexture)) needed.add(p.writesColor ? p.copySlot : p.slot);
    this.slots = plan.slots.map((s, i) => {
      if (!needed.has(i)) return null;
      targetSize(s, s.display ? this.canvasWidth : targets.width, s.display ? this.canvasHeight : targets.height, size, 0);
      return this.chain.target(this.mem, `screen chain ${i}`, s.format, s.display, size[0], size[1]);
    });
    this.histories = plan.passes.map((p, i) => {
      if (!p.pair || !runsIn(p, this.intoTexture)) return null;
      const late = p.stage === 'after-output';
      targetSize(p, late ? this.canvasWidth : targets.width, late ? this.canvasHeight : targets.height, size, 0);
      const make = (mem = this.mem): Target => this.chain.target(mem, `screen history ${p.name}`, p.format, late, size[0], size[1]);
      if (p.keep) { const m = this.chain.sceneMem; return this.kept!.pairs[i] ??= [make(m), make(m)]; }
      return [make(), make()];
    });
    if (plan.afterOutput && !this.intoTexture) {
      this.screen = this.chain.target(this.mem, 'screen chain display', 'color', true, this.canvasWidth, this.canvasHeight);
    }
  }

  encode(after: boolean, scene: WebGLFramebuffer, depth: WebGLTexture | null): void {
    const passes = this.chain.plan.passes, stage = after ? 'after-temporal' : 'before-temporal';
    for (let i = 0; i < passes.length; i++) {
      const p = passes[i];
      if (p.stage !== stage || !runsIn(p, this.intoTexture)) continue;
      if (this.chain.rests.off[i] !== 0) { this.rest(i); continue; }
      if (lacksMotion(p, this.temporal ?? null)) {
        // Its readers must not see an earlier frame's motion. A pass on the scene colour just leaves it as it is.
        if (!p.writesColor) this.clear(i);
        continue;
      }
      if (p.def.effect?.motion === true) this.rects[i].set(this.temporal!.reproject, (HEAD + p.sources.length) * 4);
      this.draw(i, scene, depth);
    }
  }

  /** Which of its textures pass `i` draws this frame: 0, or the turn of a pair. */
  private turn(i: number): number {
    const p = this.chain.plan.passes[i];
    return !p.pair ? 0 : p.keep ? this.kept!.parity : this.parity;
  }

  private clear(i: number): void {
    const p = this.chain.plan.passes[i], gl = this.chain.owner.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, p.pair ? this.histories[i]![this.turn(i)].fbo : this.slots[p.slot]!.fbo);
    gl.clearBufferfv(gl.COLOR, 0, ZEROS);
  }

  /** screen-chain.ts ViewState.rest. */
  private rest(i: number): void {
    const rests = this.chain.rests, at = i * 2 + this.turn(i);
    if (this.chain.plan.passes[i].writesColor || (rests.shared[i] === 0 && this.cleared[at] === rests.count[i])) return;
    if (!rests.read(i, this.intoTexture)) return;
    this.cleared[at] = rests.count[i];
    this.clear(i);
  }

  private draw(i: number, scene: WebGLFramebuffer | null, depth: WebGLTexture | null): void {
    const chain = this.chain, gl = chain.owner.gl, plan = chain.plan, pass = plan.passes[i], late = pass.stage === 'after-output';
    const full = atOutputSize(pass, this.temporal ?? null);
    const rw = full ? this.canvasWidth : this.renderWidth, rh = full ? this.canvasHeight : this.renderHeight;
    let w = rw, h = rh, into: WebGLFramebuffer, color: WebGLTexture;
    if (pass.writesColor) {
      const copy = this.slots[pass.copySlot]!.texture.handle;
      into = late ? this.screen!.fbo : scene!;
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, copy);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, into);
      gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 0, 0, rw, rh);
      color = copy;
    } else {
      w = this.used[i * 2]; h = this.used[i * 2 + 1];
      into = pass.pair ? this.histories[i]![pass.keep ? this.kept!.parity : this.parity].fbo : this.slots[pass.slot]!.fbo;
      if (pass.keep) this.kept!.written[i] = chain.rests.count[i];
      color = late ? this.screen!.texture.handle : this.color!.handle;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, into);
    gl.viewport(0, 0, w, h);
    const made = chain.programs[i];
    gl.useProgram(made.program);
    gl.uniform4fv(made.rects, this.rects[i]);
    const sources = pass.sources.length, motion = pass.def.effect?.motion === true, units = 2 + sources + (motion ? 1 : 0);
    for (let u = 0; u < units; u++) {
      let texture: WebGLTexture | null = color;
      if (u === 1) texture = pass.def.depth ? depth : null;
      else if (motion && u === 2 + sources) texture = this.temporal!.velocityTexture();
      else if (u > 1) {
        const s = pass.sources[u - 2], source = plan.passes[s.pass];
        texture = s.pass === BEFORE_VOLUMES ? this.targets!.opaque!.handle : (source.pair ? this.histories[s.pass]![(source.keep ? this.kept!.parity : this.parity) ^ (isLate(s) ? 1 : 0)] : this.slots[source.slot]!).texture.handle;
      }
      gl.activeTexture(gl.TEXTURE0 + u);
      gl.bindSampler(u, u === 1 ? null : chain.sampler);
      gl.bindTexture(gl.TEXTURE_2D, texture);
    }
    const params = chain.params[i];
    if (params !== null) gl.bindBufferBase(gl.UNIFORM_BUFFER, SCREEN_PARAMS_BINDING, params.handle);
    // Typed textures take the units after the sources'.
    const bound = pass.textures;
    if (bound !== undefined) for (let k = 0; k < bound.length; k++) {
      const texture = chain.textures[i][k];
      gl.activeTexture(gl.TEXTURE0 + units + k);
      gl.bindSampler(units + k, chain.typed);
      gl.bindTexture(texture.target!, texture.handle);
    }
    chain.timing?.begin(i);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    chain.timing?.end();
    if (bound !== undefined) for (let k = bound.length - 1; k >= 0; k--) {
      gl.activeTexture(gl.TEXTURE0 + units + k);
      gl.bindSampler(units + k, null);
      gl.bindTexture(chain.textures[i][k].target!, null);
    }
    // Nothing stays bound that a later draw could be drawing into.
    for (let u = units - 1; u >= 0; u--) {
      gl.activeTexture(gl.TEXTURE0 + u);
      gl.bindSampler(u, null);
      gl.bindTexture(gl.TEXTURE_2D, null);
    }
  }

  finish(depth: WebGLTexture | null, dest: GlChainDestination | null): void {
    const gl = this.chain.owner.gl, passes = this.chain.plan.passes, x = dest === null ? 0 : dest.x;
    // A view's rectangle counts rows from the top, GL from the bottom.
    const y = dest === null ? 0 : gl.drawingBufferHeight - dest.y - this.canvasHeight;
    for (let i = 0; i < passes.length; i++) {
      if (passes[i].stage !== 'after-output') continue;
      if (this.chain.rests.off[i] !== 0) this.rest(i);
      else this.draw(i, null, depth);
    }
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.screen!.fbo);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
    if (dest?.clear === true) {
      gl.disable(gl.SCISSOR_TEST);
      gl.clearColor(0, 0, 0, this.chain.transparent ? 0 : 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }
    const w = this.canvasWidth, h = this.canvasHeight;
    gl.blitFramebuffer(0, 0, w, h, x, y, x + w, y + h, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }
}

class Chain implements GlScreenChain {
  timing: GlPassTiming | null = null;
  readonly rests: PassRests;
  private readonly at: GlChainFrame = {
    x: 0, y: 0, frame: 0, camera: null as unknown as object, cuts: 0, continuous: false, fresh: false, intoTexture: false,
    renderWidth: 0, renderHeight: 0, width: 0, height: 0,
  };
  private readonly views = new WeakMap<Targets, ViewState>();
  private readonly keeps: KeptViews<Target> | null;
  readonly sceneMem: GpuMemory;
  private canvasTargets: Targets | null = null;
  readonly size = new Int32Array(2);
  readonly params: ({ readonly handle: WebGLBuffer } | null)[];
  readonly sampler: WebGLSampler;
  /** What typed textures are sampled with: linear between texels and levels, clamped. */
  readonly typed: WebGLSampler;
  /** Per pass: the typed textures of its hook, made here, before the scene's upload asks for them. */
  readonly textures: readonly (readonly GlTexture[])[];

  readonly owner: GlOwner;
  readonly plan: ScreenChainPlan;
  readonly programs: readonly PassProgram[];
  private readonly context: GlChainContext;

  constructor(owner: GlOwner, mem: GpuMemory, plan: ScreenChainPlan, programs: readonly PassProgram[], context: GlChainContext) {
    this.owner = owner;
    this.plan = plan;
    this.programs = programs;
    this.sceneMem = mem;
    this.keeps = plan.passes.some((p) => p.keep) ? new KeptViews(plan.passes.length) : null;
    this.rests = new PassRests(plan);
    this.context = context;
    const gl = owner.gl;
    this.params = plan.passes.map((p) => {
      p.values.dirty = false;
      if (p.def.blocks === 0) return null;
      const buffer = createGlBuffer(owner, mem, `screen.${p.name}.params`, p.values.data.byteLength, gl.UNIFORM_BUFFER);
      gl.bufferSubData(gl.UNIFORM_BUFFER, 0, p.values.data);
      gl.bindBuffer(gl.UNIFORM_BUFFER, null);
      return buffer;
    });
    const sampler = gl.createSampler()!;
    this.sampler = sampler;
    record(mem, { label: 'screen chain sampler', gl, destroy: () => { if (!owner.lost) gl.deleteSampler(sampler); } }, COUNT_NONE, 0);
    gl.samplerParameteri(sampler, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.samplerParameteri(sampler, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.textures = plan.passes.map((p) => (p.textures ?? []).map((d) => d.texels!.make(owner, mem, d) as GlTexture));
    const typed = this.typed = gl.createSampler()!;
    record(mem, { label: 'screen chain typed sampler', gl, destroy: () => { if (!owner.lost) gl.deleteSampler(typed); } }, COUNT_NONE, 0);
    gl.samplerParameteri(typed, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.samplerParameteri(typed, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    for (const wrap of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R]) gl.samplerParameteri(typed, wrap, gl.CLAMP_TO_EDGE);
  }

  get transparent(): boolean { return this.context.transparent; }

  /**
   * Releases the canvas's opaque picture with the scene whose passes read it. A frame that needs it again, for glass or
   * another scene's passes, makes it again (gl/renderer.ts fitOpaque); a view's goes with its list.
   */
  dropPicture(mem: GpuMemory): void {
    const t = this.canvasTargets;
    if (t === null || t.opaque === null) return;
    release(mem, t.opaque);
    t.opaque = null; t.opaqueBytes = 0;
    for (const f of t.opaqueLevels) this.owner.gl.deleteFramebuffer(f);
    t.opaqueLevels.length = 0;
  }

  needsDepth(intoTexture: boolean): boolean {
    return this.rests.depth(intoTexture);
  }

  keepsPicture(intoTexture: boolean): boolean {
    return this.rests.picture(intoTexture);
  }

  values(name: string): ReturnType<SceneChain['values']> {
    return chainValues(this.plan, name);
  }

  /** A texture of `format` and a framebuffer on it. `display`: after the output pass, whose 'color' is 8-bit. */
  target(mem: GpuMemory, label: string, format: PlannedPass['format'], display: boolean, width: number, height: number): Target {
    const owner = this.owner, gl = owner.gl;
    const [internalFormat, bytesPerTexel] = format === 'r8unorm' ? [gl.R8, 1] : format === 'rgba8unorm' ? [gl.RGBA8, 4]
      : format === 'rgba16float' ? [gl.RGBA16F, 8] : display ? [gl.RGBA8, 4] : this.context.rangeCompressed ? [gl.SRGB8_ALPHA8, 4] : [gl.RGBA16F, 8];
    const texture = createGlTexture(owner, mem, { label, width, height, internalFormat, bytesPerTexel }, 'target');
    const fbo = gl.createFramebuffer()!;
    const object = record(mem, { label, gl, destroy: () => { if (!owner.lost) gl.deleteFramebuffer(fbo); } }, COUNT_NONE, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture.handle, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { texture, fbo, object };
  }

  upload(): number {
    const gl = this.owner.gl;
    let bytes = 0;
    for (let i = 0; i < this.params.length; i++) {
      const values = this.plan.passes[i].values, buffer = this.params[i];
      if (!values.dirty) continue;
      if (buffer !== null) {
        gl.bindBuffer(gl.UNIFORM_BUFFER, buffer.handle);
        gl.bufferSubData(gl.UNIFORM_BUFFER, 0, values.data);
        bytes += values.data.byteLength;
      }
      values.dirty = false;
    }
    return bytes;
  }

  begin(
    targets: Targets, mem: GpuMemory, dest: GlChainDestination | null, intoTexture: boolean, frame: number, camera: object,
    cuts: number, continuous: boolean, renderWidth: number, renderHeight: number, width: number, height: number,
    temporal: GlChainFrame['temporal'],
  ): GlChainRun {
    const at = this.at;
    at.x = dest?.x ?? 0; at.y = dest?.y ?? 0; at.frame = frame; at.camera = camera; at.cuts = cuts;
    at.continuous = continuous; at.fresh = dest?.fresh === true; at.intoTexture = intoTexture;
    at.renderWidth = renderWidth; at.renderHeight = renderHeight; at.width = width; at.height = height;
    at.temporal = temporal;
    if (dest === null) this.canvasTargets = targets;
    let v = this.views.get(targets);
    if (v === undefined) { v = new ViewState(this, mem); this.views.set(targets, v); }
    v.intoTexture = at.intoTexture;
    v.temporal = at.temporal ?? null;
    v.targets = targets;
    let made = false;
    // A view's targets keep their place among the views for as long as the list does, the canvas's for the scene.
    const kept = this.keeps === null ? null : this.keeps.next(frame, at.intoTexture);
    if (v.kept !== kept || v.width !== targets.width || v.height !== targets.height || v.canvasWidth !== at.width || v.canvasHeight !== at.height || v.color !== targets.color) {
      v.kept = kept;
      v.width = targets.width; v.height = targets.height; v.canvasWidth = at.width; v.canvasHeight = at.height; v.color = targets.color;
      v.allocate(targets);
      made = true;
    }
    v.holds = historyHolds(v.key, at.frame, at.camera, at.cuts, at.continuous) && !made && !at.fresh;
    // Kept textures outlive a view's targets, so their turn is the store's; the view's own pairs take turns with it.
    v.parity ^= 1;
    if (kept !== null) kept.parity ^= 1;
    v.renderWidth = at.renderWidth; v.renderHeight = at.renderHeight;
    this.rectangles(v, at);
    v.display = this.rests.late && v.screen !== null ? v.screen.fbo : null;
    return v;
  }

  private rectangles(v: ViewState, at: GlChainFrame): void {
    const passes = this.plan.passes, used = v.used;
    v.before.set(used);
    for (let i = 0; i < passes.length; i++) {
      const p = passes[i];
      if (p.writesColor) continue;
      const full = atOutputSize(p, v.temporal ?? null);
      targetSize(p, full ? at.width : at.renderWidth, full ? at.height : at.renderHeight, used, i * 2);
    }
    for (let i = 0; i < passes.length; i++) {
      const pass = passes[i], data = v.rects[i], full = atOutputSize(pass, v.temporal ?? null);
      data[0] = at.x; data[1] = at.y;
      data[4] = full ? at.width : at.renderWidth; data[5] = full ? at.height : at.renderHeight;
      for (let k = 0; k < pass.sources.length; k++) {
        const s = pass.sources[k], j = (HEAD + k) * 4, late = isLate(s);
        // A kept output has a fixed size and is there whenever it was ever drawn.
        const stays = late && passes[s.pass].keep, size = late && !stays ? v.before : used;
        // The picture before the volumes is at render size, whatever the passes work at.
        const before = s.pass === BEFORE_VOLUMES;
        data[j] = before ? v.renderWidth : size[s.pass * 2]; data[j + 1] = before ? v.renderHeight : size[s.pass * 2 + 1];
        // Nothing of a resting pass is read, nor anything it drew before it last rested.
        const count = this.rests.count[s.pass], drawn = stays ? v.kept!.written[s.pass] === count : v.holds && v.seen[s.pass] === count;
        data[j + 2] = late && drawn && this.rests.off[s.pass] === 0 ? 1 : 0;
      }
    }
    for (let i = 0; i < passes.length; i++) if (this.rests.off[i] === 0) v.seen[i] = this.rests.count[i];
  }
}

/** Links a pass's program with its units and blocks. */
function linkPass(gl: WebGL2RenderingContext, plan: ScreenChainPlan, pass: PlannedPass, context: GlChainContext): PassProgram {
  const program = linkProgram(gl, `screen.pass.${pass.name}`, OUTPUT_VERTEX_GLSL, composeGlScreenPass(plan, pass, context));
  gl.useProgram(program);
  gl.uniform1i(gl.getUniformLocation(program, 'sceneColor'), 0);
  gl.uniform1i(gl.getUniformLocation(program, 'screenDepth'), 1);
  for (let k = 0; k < pass.sources.length; k++) gl.uniform1i(gl.getUniformLocation(program, `screenInput${k}`), 2 + k);
  gl.uniform1i(gl.getUniformLocation(program, 'velocityTex'), 2 + pass.sources.length);
  for (const [k, t] of (pass.def.textures ?? []).entries()) gl.uniform1i(gl.getUniformLocation(program, t.name), 2 + pass.sources.length + k);
  gl.uniformBlockBinding(program, gl.getUniformBlockIndex(program, 'Frame'), DEPTH_PASS_FRAME_BINDING);
  const params = gl.getUniformBlockIndex(program, SCREEN_PARAMS_BLOCK);
  if (params !== gl.INVALID_INDEX) gl.uniformBlockBinding(program, params, SCREEN_PARAMS_BINDING);
  const rects = gl.getUniformLocation(program, 'screenRects');
  gl.useProgram(null);
  return { program, rects };
}

/** What a scene's list of passes is planned against. */
export interface GlChainLimits extends GlChainContext {
  readonly fogSpace: string | null;
  readonly floatTargets: boolean;
  readonly maxSize: number;
  readonly velocity: boolean;
  /** Whether the main pass splits around the opaque picture (ScreenChainContext.splits, with floatTargets). */
  readonly knobs: QualityKnobs;
  /** Where the canvas targets' opaque picture is made (gl/renderer.ts). */
  readonly frameMem: GpuMemory;
}

/**
 * Plans a list of screen passes and links their programs (load time), their hooks registered in `hooks`; null when
 * every pass is left out here.
 */
export async function prepareGlSceneChain(
  owner: GlOwner, passes: readonly ScreenPassDesc[], limits: GlChainLimits, hooks: Map<string, ScreenHookDef>,
): Promise<((mem: GpuMemory) => GlScreenChain) | null> {
  const gl = owner.gl, registered = new Set(hooks.keys());
  try {
    let plan = await planScreenChain(passes, {
      engineNames: GL_SCREEN_ENGINE_NAMES, fogSpace: limits.fogSpace, maxTextures: gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS) as number,
      floatTargets: limits.floatTargets, maxSize: limits.maxSize, velocity: limits.velocity, splits: limits.floatTargets && limits.knobs.opaqueColor === 'exact',
    }, hooks, null);
    for (const p of plan.passes) {
      if (p.def.effect?.forward !== undefined && !p.skippable) fail(`screen pass ${p.name}: screen-space effects inside the main pass are not drawn on WebGL 2 (compat: 'skip' leaves the effect out)`);
    }
    plan = chainOnly(plan);
    if (plan.passes.length === 0) return null;
    const make = prepareGlScreenChain(owner, plan, { rangeCompressed: limits.rangeCompressed, transparent: limits.transparent });
    return !plan.beforeVolumes ? make : (mem: GpuMemory) => {
      const chain = make(mem);
      record(mem, { label: 'screen chain picture', gl, destroy: () => { if (!owner.lost) chain.dropPicture(limits.frameMem); } }, COUNT_NONE, 0);
      return chain;
    };
  } catch (error) {
    // A hook the compiler refuses keeps no name.
    for (const name of [...hooks.keys()]) if (!registered.has(name)) hooks.delete(name);
    throw error;
  }
}

/**
 * Links every pass's program (load time). The returned function makes a scene's chain, everything in `mem`, the
 * programs included.
 */
export function prepareGlScreenChain(
  owner: GlOwner, plan: ScreenChainPlan, context: GlChainContext,
): (mem: GpuMemory) => GlScreenChain {
  const gl = owner.gl, made: PassProgram[] = [];
  const drop = (): void => { if (!owner.lost) for (const p of made) gl.deleteProgram(p.program); };
  try {
    for (const pass of plan.passes) made.push(linkPass(gl, plan, pass, context));
  } catch (error) {
    drop();
    throw error;
  }
  return (mem) => {
    record(mem, { label: 'screen chain programs', gl, destroy: drop }, COUNT_NONE, 0);
    return new Chain(owner, mem, plan, made, context);
  };
}
