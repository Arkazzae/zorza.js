// Recording on WebGL 2. The context's own methods are replaced on the one object for the recorded frame, so calls are
// seen in the order the renderer makes them. A pass is what is drawn between two framebuffer changes; names come from
// the resource ledger, programs from the scene's variants, and what a draw reads from the context's binding state (the
// OpenGL ES 3.0 state queries, https://registry.khronos.org/webgl/specs/latest/2.0/), queried once as recording
// starts and followed from there.
import { fail } from '../core/assert.ts';
import type { Gl } from '../gpu/gl.ts';
import type { GlBuffer, GpuMemory } from '../gpu/resources.ts';
import { createGlBuffer } from '../gpu/resources-gl.ts';
import type { CaptureMemory } from './capture-memory.ts';
import { BASE_VARIANTS } from '../render/forward-variants.ts';
import type { GlRenderScene } from '../render/gl/scene.ts';
import { LineSetStruct } from '../render/bindings.ts';
import { ParticleKindStruct } from '../render/particle-layout.ts';
import { featureNames, type FrameAttachment, type FrameBinding, type FrameDraw, type FrameObject, type FrameResource, type RawPass } from './frame-record.ts';
import { dynamicEntry, dynamicEntryState, geometryAt, instancesAt, meshOf, wordsOf } from './frame-scene.ts';
import { openPass, override, selects, type Session } from './frame-session.ts';
import { tapContextUploads } from './upload-bytes.ts';
import type { CappedCapture, CapturedAttachment } from './frame-debugger.ts';

/** Texture units followed. */
const UNITS = 32;

type Call = (...args: unknown[]) => unknown;

/** The WebGL 2 recorder of one context. */
export interface WebGlWatch {
  record(session: Session, capture: CappedCapture | undefined): () => Promise<CapturedAttachment[]>;
  detach(): void;
}

/** Notes the formats of the textures and renderbuffers made from here on: WebGL cannot be asked for them. */
export function watchWebGl(record: Gl, memory: CaptureMemory): WebGlWatch {
  const gl = record.gl, formats = new WeakMap<object, string>();
  let recording = false, attached = true;
  const names = new Map<number, string>();
  const enumName = (value: number): string => {
    let name = names.get(value);
    if (name === undefined) {
      const constants = gl as unknown as Record<string, unknown>;
      for (const key in constants) if (constants[key] === value && /^[A-Z0-9_]+$/.test(key)) { name = key; break; }
      names.set(value, name ??= `0x${value.toString(16)}`);
    }
    return name;
  };
  const noteStorage = (target: number, format: number): void => {
    const binding = target === gl.RENDERBUFFER ? gl.RENDERBUFFER_BINDING
      : target === gl.TEXTURE_2D_ARRAY ? gl.TEXTURE_BINDING_2D_ARRAY : target === gl.TEXTURE_3D ? gl.TEXTURE_BINDING_3D
        : target === gl.TEXTURE_CUBE_MAP ? gl.TEXTURE_BINDING_CUBE_MAP : gl.TEXTURE_BINDING_2D;
    const object = gl.getParameter(binding) as unknown;
    if (typeof object === 'object' && object !== null) formats.set(object, enumName(format));
  };
  const undo = ([['texStorage2D', 2], ['texStorage3D', 2], ['renderbufferStorage', 1], ['renderbufferStorageMultisample', 2]] as const)
    .filter(([name]) => typeof gl[name] === 'function')
    .map(([name, at]) => override(gl as unknown as Record<string, Call>, name, original => (...args) => {
      original(...args);
      noteStorage(args[0] as number, args[at] as number);
    }));

  return {
    record(session, capture) {
      if (recording) fail('capture: a frame is being recorded');
      recording = true;
      return recordFrame(record, formats, session, capture, memory, () => { recording = false; });
    },
    detach() {
      if (!attached) return;
      attached = false;
      for (const off of undo) off();
    },
  };
}

/** The ledger's description of an object, by its WebGL handle. */
interface Ledger {
  readonly label: string;
  readonly width?: number;
  readonly height?: number;
  readonly samples?: number;
  readonly layers?: number;
  readonly size?: number;
}

interface ProgramInfo {
  label: string;
  /** Forward variant number, or -1. */
  variant: number;
  depth: boolean;
  /** A forward, particle or line program: `stats.drawCalls` counts its draws. */
  counted: boolean;
  samplers: readonly (readonly [name: string, unit: number])[];
  blocks: readonly (readonly [name: string, point: number])[];
}

interface Copy {
  readonly image: Omit<CapturedAttachment, 'data'>;
  readonly buffer: GlBuffer;
  readonly float: boolean;
}

const object = <T>(value: unknown): T | null => (typeof value === 'object' && value !== null ? value as T : null);

function recordFrame(
  record: Gl, formats: WeakMap<object, string>, session: Session, capture: CappedCapture | undefined, memory: CaptureMemory,
  done: () => void,
): () => Promise<CapturedAttachment[]> {
  const gl = record.gl, context = gl as unknown as Record<string, Call>;
  const raw = (name: string): Call => (context[name] as Call).bind(gl);
  const readPixels = raw('readPixels'), bindBuffer = raw('bindBuffer'), bindFramebuffer = raw('bindFramebuffer'),
    readBuffer = raw('readBuffer');
  const known = new Map<object, Ledger>();
  const programs = new Map<WebGLProgram, ProgramInfo>();
  const locations = new Map<WebGLUniformLocation, number>();
  const units = new Map<number, Map<number, WebGLTexture>>();
  const uniformBuffers = new Map<number, WebGLBuffer>();
  const copies: Copy[] = [];
  let wanted = 0;
  let mem: GpuMemory | null = null;
  const scene = (): GlRenderScene | null => session.scene as GlRenderScene | null;

  let program = object<WebGLProgram>(gl.getParameter(gl.CURRENT_PROGRAM));
  let drawFbo = object<WebGLFramebuffer>(gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING));
  let readFbo = object<WebGLFramebuffer>(gl.getParameter(gl.READ_FRAMEBUFFER_BINDING));
  let vao = object<WebGLVertexArrayObject>(gl.getParameter(gl.VERTEX_ARRAY_BINDING));
  const active = gl.getParameter(gl.ACTIVE_TEXTURE) as number;
  let unit = typeof active === 'number' ? active - gl.TEXTURE0 : 0;
  const targets = [
    [gl.TEXTURE_2D, gl.TEXTURE_BINDING_2D], [gl.TEXTURE_2D_ARRAY, gl.TEXTURE_BINDING_2D_ARRAY],
    [gl.TEXTURE_3D, gl.TEXTURE_BINDING_3D], [gl.TEXTURE_CUBE_MAP, gl.TEXTURE_BINDING_CUBE_MAP],
  ] as const;
  const setTexture = (target: number, texture: WebGLTexture | null): void => {
    let at = units.get(unit);
    if (texture === null) { at?.delete(target); return; }
    if (at === undefined) units.set(unit, at = new Map());
    at.set(target, texture);
  };
  for (let u = 0; u < UNITS; u++) {
    gl.activeTexture(gl.TEXTURE0 + u);
    unit = u;
    for (const [target, binding] of targets) setTexture(target, object<WebGLTexture>(gl.getParameter(binding)));
  }
  unit = typeof active === 'number' ? active - gl.TEXTURE0 : 0;
  gl.activeTexture(gl.TEXTURE0 + unit);

  /** The ledger's record of a handle: the engine's scope, the scene's and each view list's. */
  const ledger = (handle: object): Ledger | null => {
    let entry = known.get(handle);
    if (entry === undefined) {
      const mem = scene()?.mem;
      const scopes: (GpuMemory | null | undefined)[] = [mem, mem?.parent, ...session.scopes];
      for (const scope of scopes) {
        if (scope) for (const o of scope.owned.keys()) {
          const h = (o as { handle?: object }).handle;
          if (h !== undefined) known.set(h, o as unknown as Ledger);
        }
      }
      entry = known.get(handle);
    }
    return entry ?? null;
  };
  const describe = (handle: object, kind: FrameResource['kind']): FrameResource => {
    session.used.add(ledger(handle) ?? handle);
    const l = ledger(handle);
    if (l === null) return { kind, label: '', unavailable: 'not in the resource ledger of the engine or the scene' };
    const out: FrameResource = { kind, label: l.label };
    if (kind === 'buffer') out.bytes = l.size;
    else {
      out.format = formats.get(handle) ?? null;
      out.width = l.width;
      out.height = l.height;
      out.samples = l.samples ?? 1;
      if (out.format === null) out.unavailable = 'the format of a texture made before the debugger';
    }
    return out;
  };

  const info = (p: WebGLProgram): ProgramInfo => {
    let out = programs.get(p);
    if (out !== undefined) return out;
    const samplers: [string, number][] = [], blocks: [string, number][] = [];
    const uniforms = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS) as unknown;
    for (let i = 0; typeof uniforms === 'number' && i < uniforms; i++) {
      const u = gl.getActiveUniform(p, i);
      if (u === null || !samplerType(gl, u.type)) continue;
      const at = gl.getUniformLocation(p, u.name);
      const value = at === null ? null : gl.getUniform(p, at) as unknown;
      if (typeof value === 'number') samplers.push([u.name, value]);
    }
    const count = gl.getProgramParameter(p, gl.ACTIVE_UNIFORM_BLOCKS) as unknown;
    for (let i = 0; typeof count === 'number' && i < count; i++) {
      blocks.push([gl.getActiveUniformBlockName(p, i) ?? `block ${i}`, gl.getActiveUniformBlockParameter(p, i, gl.UNIFORM_BLOCK_BINDING) as number]);
    }
    const has = (block: string): boolean => blocks.some(([name]) => name === block);
    out = { label: '', variant: -1, depth: false, counted: has(ParticleKindStruct.name) || has(LineSetStruct.name), samplers, blocks };
    const variants = scene()?.variants;
    if (variants) {
      for (const key in variants) {
        const v = variants[key];
        if (v.program.program === p) {
          const n = Number(key), base = n % BASE_VARIANTS;
          out.variant = n;
          out.counted = true;
          out.label = `forward.${base >= 6 ? 'skinned' : 'static'}.${['opaque', 'mask', 'blend'][(base % 6) >> 1]}.${base % 2 ? 'double' : 'back'}${v.hook ? `.hook-${v.hook.name}` : ''}`;
          break;
        }
        if (v.depth?.program === p) { out.depth = true; out.label = 'shadow depth'; break; }
      }
    }
    out.label ||= samplers.length ? `engine program (${samplers.map(s => s[0]).join(', ')})` : 'engine program';
    programs.set(p, out);
    return out;
  };

  const bindings = (p: ProgramInfo): FrameBinding[] => {
    const entries: FrameResource[] = [];
    for (const [name, u] of p.samplers) {
      const at = units.get(u);
      if (at === undefined || at.size === 0) entries.push({ kind: 'unknown', label: '', binding: name, unavailable: `nothing seen at unit ${u}` });
      // A sampler reads one target; a unit holding several names each.
      else for (const texture of at.values()) entries.push({ ...describe(texture, 'texture'), binding: name });
    }
    for (const [name, point] of p.blocks) {
      const buffer = uniformBuffers.get(point) ?? object<WebGLBuffer>(gl.getIndexedParameter(gl.UNIFORM_BUFFER_BINDING, point));
      if (buffer !== null) entries.push({ ...describe(buffer, 'buffer'), binding: name });
    }
    return [{ group: 0, label: p.label, entries }];
  };

  const attachmentsOf = (fbo: WebGLFramebuffer | null): { color: FrameAttachment[]; depth: FrameAttachment | null; label: string } => {
    if (fbo === null) {
      return {
        color: [{ slot: 'color0', kind: 'renderbuffer', label: 'canvas', width: gl.drawingBufferWidth, height: gl.drawingBufferHeight, samples: 1 }],
        depth: null, label: 'canvas',
      };
    }
    const at = (point: number, slot: string): FrameAttachment | null => {
      const type = gl.getFramebufferAttachmentParameter(gl.DRAW_FRAMEBUFFER, point, gl.FRAMEBUFFER_ATTACHMENT_OBJECT_TYPE) as unknown;
      if (typeof type !== 'number' || type === gl.NONE) return null;
      const handle = object<object>(gl.getFramebufferAttachmentParameter(gl.DRAW_FRAMEBUFFER, point, gl.FRAMEBUFFER_ATTACHMENT_OBJECT_NAME));
      return handle === null ? null : { slot, ...describe(handle, type === gl.RENDERBUFFER ? 'renderbuffer' : 'texture') };
    };
    const color: FrameAttachment[] = [];
    for (let i = 0; i < 4; i++) {
      const a = at(gl.COLOR_ATTACHMENT0 + i, `color${i}`);
      if (a !== null) color.push(a);
    }
    const depth = at(gl.DEPTH_ATTACHMENT, 'depth');
    const labels = [...color, ...(depth ? [depth] : [])].map(a => a.label || 'unnamed');
    return { color, depth, label: labels.join(' + ') || 'framebuffer' };
  };

  let pass: RawPass | null = null;
  const open = (type: RawPass['type']): RawPass => {
    if (pass !== null && (pass.type === type)) return pass;
    close();
    const a = attachmentsOf(drawFbo);
    pass = openPass(session, a.label, type);
    pass.color = a.color;
    pass.depth = a.depth;
    return pass;
  };

  /** Reads the attachments of the pass that ends, while its framebuffer still holds them. */
  const close = (): void => {
    const ended = pass;
    pass = null;
    if (ended === null || !selects(capture, ended)) return;
    if (ended.depth !== null) ended.unavailable.push('capture of depth: WebGL 2 cannot read a depth attachment');
    const first = ended.color[0];
    if (first === undefined) return;
    const previousRead = readFbo, packed = object<WebGLBuffer>(gl.getParameter(gl.PIXEL_PACK_BUFFER_BINDING));
    bindFramebuffer(gl.READ_FRAMEBUFFER, drawFbo);
    for (const a of ended.color) {
      const where = `capture of ${a.slot}`;
      if ((a.samples ?? 1) > 1) { ended.unavailable.push(`${where}: a multisampled renderbuffer cannot be read; see the blit that resolves it`); continue; }
      const type = drawFbo === null ? gl.UNSIGNED_NORMALIZED
        : gl.getFramebufferAttachmentParameter(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + Number(a.slot.slice(5)), gl.FRAMEBUFFER_ATTACHMENT_COMPONENT_TYPE) as number;
      const float = type === gl.FLOAT;
      if (!float && type !== gl.UNSIGNED_NORMALIZED) { ended.unavailable.push(`${where}: an integer texture`); continue; }
      const width = a.width!, height = a.height!, bpp = float ? 16 : 4, size = width * height * bpp;
      wanted += size;
      if (wanted > capture!.maxBytes) continue;
      // Created bound to PIXEL_PACK_BUFFER, where readPixels writes.
      const buffer = createGlBuffer(record, mem ??= memory.open(session.scene?.mem.parent ?? null), 'frame capture', size, gl.PIXEL_PACK_BUFFER, gl.STREAM_READ);
      readBuffer(drawFbo === null ? gl.BACK : gl.COLOR_ATTACHMENT0 + Number(a.slot.slice(5)));
      readPixels(0, 0, width, height, gl.RGBA, float ? gl.FLOAT : gl.UNSIGNED_BYTE, 0);
      copies.push({ image: { pass: ended.index, slot: a.slot, label: a.label, format: float ? 'rgba32float' : 'rgba8unorm', width, height, bytesPerPixel: bpp }, buffer, float });
    }
    if (drawFbo !== null) readBuffer(gl.COLOR_ATTACHMENT0);
    bindBuffer(gl.PIXEL_PACK_BUFFER, packed);
    bindFramebuffer(gl.READ_FRAMEBUFFER, previousRead);
  };

  const draw = (call: FrameDraw['call'], count: number, instanceCount: number, type: number | null, offset: number): void => {
    const p = program === null ? null : info(program);
    const indexed = call === 'drawIndexed';
    const s = scene(), target = open('render');
    // The engine's fullscreen passes are plain triangles of no mesh. A soft particle draws after a blit of the scene
    // target, so its pass holds no surface draw and is a scene pass all the same.
    if (p !== null && p.counted) target.main = true;
    const k = s === null || vao === null ? -1 : s.vaos.indexOf(vao);
    let drawn: FrameObject | null = null, features: string[] | null = null, material: unknown = null, textures: string | null = null;
    let firstInstance: number | null = null;
    const unavailable: string[] = [];
    let page = `${k}`, range = `${call}:${offset}:${count}`;
    if (indexed && s !== null && k >= 0) {
      const format = type === gl.UNSIGNED_INT ? 1 : 0, layout = (k >> 1) & 1;
      const baseVertex = s.vaoBase[k], geo = geometryAt(s, layout, format, offset / (format ? 4 : 2), baseVertex);
      page = `${layout}/${format}`;
      range = `${call}:${offset}:${count}:${baseVertex}`;
      const location = program === null ? undefined : firstInstanceOf(s, program);
      firstInstance = location === undefined ? null : locations.get(location) ?? null;
      const mesh = geo < 0 ? { mesh: null, submesh: null } : meshOf(s, geo);
      drawn = { ...mesh, materials: [], static: null, chunk: null, slots: null };
      const entry = p !== null && p.variant >= 0 && firstInstance !== null ? dynamicEntry(s, firstInstance, instanceCount) : -1;
      if (entry >= 0 && dynamicEntryState(s, entry).geometry === geo) {
        const { group } = dynamicEntryState(s, entry);
        Object.assign(drawn, instancesAt(s, firstInstance!, instanceCount));
        material = group;
        const g = s.materials.bindGroups[group];
        textures = [g.base, g.normal, g.orm, g.emissive, g.specular, g.specularColor, g.transmission, g.thickness, ...(g.coat ?? []), ...g.hookTextures]
          .map(t => (t === null ? '' : t.label)).join();
        const m = s.materials.bindGroupOf.indexOf(group);
        if (m >= 0) features = featureNames(...wordsOf(s, m, geo));
      }
      if (geo < 0) unavailable.push('no mesh of the scene has these arguments');
    }
    target.draws.push({
      index: 0, call, indexCount: indexed ? count : null, vertexCount: indexed ? null : count, instanceCount,
      firstInstance, source: 'pass', bundle: null, object: drawn, pipeline: { label: p?.label ?? null, features },
      vertexBuffers: indexed && s !== null && k >= 0 ? [s.arena.vertexBuffers[(k >> 1) & 1]!.label] : [],
      indexBuffer: indexed && s !== null && k >= 0 ? s.arena.indexBuffers[k & 1]!.label : null,
      bindings: p === null ? [] : bindings(p), batchBreak: null, unavailable,
    });
    if (indexed && s !== null && k >= 0) {
      session.used.add(s.arena.vertexBuffers[(k >> 1) & 1]!);
      session.used.add(s.arena.indexBuffers[k & 1]!);
    }
    target.keys.push({
      view: target.view, pass: 0, pipeline: program, material, textures, page, range,
      blended: p !== null && p.variant >= 0 && ((p.variant % BASE_VARIANTS) % 6) >> 1 === 2, firstInstance, instanceCount,
    });
  };

  const tap = <A extends unknown[]>(name: string, before: (...args: A) => void): (() => void) | null =>
    typeof context[name] === 'function' ? override(context, name, original => (...args) => {
      before(...args as A);
      return original(...args);
    }) : null;

  const restore = [
    ...tapContextUploads(gl, bytes => { session.uploaded += bytes; }),
    tap('useProgram', (p: WebGLProgram | null) => { program = p; }),
    tap('bindFramebuffer', (target: number, fbo: WebGLFramebuffer | null) => {
      const draws = target !== gl.READ_FRAMEBUFFER, reads = target !== gl.DRAW_FRAMEBUFFER;
      if (draws && fbo !== drawFbo) { close(); drawFbo = fbo; }
      if (reads) readFbo = fbo;
    }),
    tap('bindVertexArray', (v: WebGLVertexArrayObject | null) => { vao = v; }),
    tap('activeTexture', (value: number) => { unit = value - gl.TEXTURE0; }),
    tap('bindTexture', (target: number, texture: WebGLTexture | null) => setTexture(target, texture)),
    ...(['bindBufferBase', 'bindBufferRange'] as const).map(name => tap(name, (target: number, point: number, buffer: WebGLBuffer | null) => {
      if (target !== gl.UNIFORM_BUFFER) return;
      if (buffer === null) uniformBuffers.delete(point);
      else uniformBuffers.set(point, buffer);
    })),
    tap('uniform1ui', (location: WebGLUniformLocation, value: number) => { locations.set(location, value); }),
    tap('drawArrays', (_mode: number, _first: number, count: number) => draw('draw', count, 1, null, 0)),
    tap('drawArraysInstanced', (_mode: number, _first: number, count: number, n: number) => draw('draw', count, n, null, 0)),
    tap('drawElements', (_mode: number, count: number, type: number, offset: number) => draw('drawIndexed', count, 1, type, offset)),
    tap('drawElementsInstanced', (_mode: number, count: number, type: number, offset: number, n: number) => draw('drawIndexed', count, n, type, offset)),
    // A screen pass copies the scene colour and draws into the framebuffer it copied from, which stays bound without MSAA.
    tap('copyTexSubImage2D', () => { close(); open('blit').operations.push('copy of the framebuffer into a texture'); }),
    tap('blitFramebuffer', () => {
      const source = attachmentsOf(readFbo === drawFbo ? drawFbo : null).label;
      close();
      const target = open('blit');
      target.operations.push(readFbo === null ? 'blit from the canvas' : `blit from ${readFbo === drawFbo ? source : 'another framebuffer'}`);
    }),
  ];

  return async () => {
    close();
    for (const off of restore) off?.();
    done();
    const scope = mem, drop = (): void => { if (scope !== null) memory.close(scope); };
    if (capture !== undefined && wanted > capture.maxBytes) {
      drop();
      fail(`capture: the attachments asked for need ${wanted} bytes of staging memory, over the cap of ${capture.maxBytes}; raise maxBytes or ask for fewer passes`);
    }
    if (copies.length === 0) return [];
    try {
      // The fence signals only between tasks: poll it, never wait in the call.
      const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0) ?? fail('capture: WebGL made no fence (context lost?)');
      gl.flush();
      for (;;) {
        await new Promise(resolve => setTimeout(resolve, 1));
        if (record.lost) fail('capture: the context was lost');
        if (scope!.released) fail('capture: the engine was destroyed before the pixels were read');
        const state = gl.clientWaitSync(sync, 0, 0);
        if (state === gl.WAIT_FAILED) fail('capture: waiting for the GPU failed');
        if (state !== gl.TIMEOUT_EXPIRED) break;
      }
      gl.deleteSync(sync);
      return copies.map(({ image, buffer, float }) => {
        const pixels = float ? new Float32Array(image.width * image.height * 4) : new Uint8Array(image.width * image.height * 4);
        const previous = object<WebGLBuffer>(gl.getParameter(gl.PIXEL_PACK_BUFFER_BINDING));
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer.handle as WebGLBuffer);
        gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, pixels);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, previous);
        // Rows run bottom up in GL; top down here, as WebGPU gives them.
        const data = new Uint8Array(pixels.byteLength), bytes = new Uint8Array(pixels.buffer), row = image.width * image.bytesPerPixel;
        for (let y = 0; y < image.height; y++) data.set(bytes.subarray((image.height - 1 - y) * row, (image.height - y) * row), y * row);
        return { ...image, data };
      });
    } finally {
      drop();
    }
  };
}

function samplerType(gl: WebGL2RenderingContext, type: number): boolean {
  return [
    gl.SAMPLER_2D, gl.SAMPLER_3D, gl.SAMPLER_CUBE, gl.SAMPLER_2D_SHADOW, gl.SAMPLER_2D_ARRAY, gl.SAMPLER_2D_ARRAY_SHADOW,
    gl.INT_SAMPLER_2D, gl.UNSIGNED_INT_SAMPLER_2D, gl.UNSIGNED_INT_SAMPLER_2D_ARRAY,
  ].includes(type as never);
}

/** The forward or depth program's `firstInstance` location. */
function firstInstanceOf(scene: GlRenderScene, program: WebGLProgram): WebGLUniformLocation | undefined {
  for (const key in scene.variants) {
    const v = scene.variants[key];
    if (v.program.program === program) return v.program.firstInstance;
    if (v.depth?.program === program) return v.depth.firstInstance;
  }
  return undefined;
}
