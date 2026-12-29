// The part the area, IES and projector lights share: what a scene with one of them needs at load. A light of
// zorzajs/lights is a LightDesc that carries its shape and `lamp: loadLamps`; the renderers call that once per scene
// build, so a game without these lights downloads none of this.
//
// A shaped light is an ordinary spot record in the light list, so clustering, layers, channels, live setters, shadows
// (spot), and every other reader of the list treat it as one. Its shape lives in the same buffer (WebGPU) or table
// (WebGL 2), in records behind the last light slot: no binding, sampler or texture unit is added. The record's info.x
// holds the kind in its low byte and above it where the light's header starts, counted in vec4s:
//   header 0: the feature's three numbers, its type (LAMP_*)
//   header 1: up (xyz), where its data starts
//   header 2: the data's dimensions (xy), and decay - 2 of a lamp of withDecay (z; 0 is the square)
// The forward texts read them with the edits below, applied only to the pipelines of a scene that has such a light.

import { fail } from '../core/assert.ts';
import { LAMP_AREA, LAMP_DECAY, LAMP_IES, LAMP_PROJECTOR } from './lamp-bits.ts';
import { CONDITIONS } from '../render/forward-frame.ts';
import { LIGHT_FLOATS, L_INFO, markLight, writeLight, type LightList } from '../render/lights.ts';
import { Light } from '../scene/light-object.ts';
import type { LightDesc, SceneContent } from '../scene-contract/content-types.ts';

export { LAMP_AREA, LAMP_DECAY, LAMP_IES, LAMP_PROJECTOR };

/** What a feature adds to one backend's forward text. */
export interface LampSource {
  readonly declarations: string;
  /** [written, replacement] pairs applied where a text has `written`, and nowhere else. */
  readonly patches?: readonly (readonly [string, string])[];
  /** The same feature in the volume march and in lit particles (LightList.decay). */
  readonly other?: (textOrName: string) => string;
}

/** A feature's forward text. Its declarations load with the scene that draws it, in that backend's language only. */
export interface LampText {
  /** LAMP_AREA, LAMP_IES, LAMP_PROJECTOR or LAMP_DECAY. */
  readonly bit: number;
  /** The line it adds to a local light's term, the same in WGSL and GLSL. */
  readonly line: string;
  /** Whether the line can replace the light's whole term (before the cone and N·L) or scales its radiance. */
  readonly replaces: boolean;
  wgsl(): Promise<LampSource>;
  glsl(): Promise<LampSource>;
  /** Refuses, at load, a scene the shape cannot be drawn in. */
  check?(options: { readonly hooks?: readonly { readonly name: string; readonly wgsl?: string }[] }, content: Pick<SceneContent, 'materials'>): void;
}

/** What a shaped light adds to its spot record. */
export interface LampShape {
  readonly text: LampText;
  /** The spot cone of its record, which every reader that knows no shapes lights with. */
  /** The kind of a plain lamp of withDecay, which stays the point or spot light it is; it has no cone of its own. */
  readonly kind?: 'point' | 'spot';
  readonly innerAngle?: number;
  readonly outerAngle?: number;
  /** The three numbers of header 0, the up vector, and the two dimensions of header 2. */
  readonly numbers: readonly [number, number, number];
  readonly up: readonly [number, number, number];
  readonly dims: readonly [number, number];
  /** vec4s of data, shared by the lights that name the same array, or its lazy loader. */
  readonly data: Float32Array | (() => Promise<Float32Array>);
  /** What withDecay adds. */
  readonly decay?: { readonly text: LampText; readonly value: number };
}

export interface ShapedLight { readonly shape: LampShape }

/** What the renderers call a loaded scene's lamps: short names, as they are read by start code. */
export interface Lamps {
  /** Light records to allocate: the light slots and the shapes' data behind them. */
  readonly n: number;
  /** The forward bits (LAMP_*) of the shapes the scene has. */
  readonly m: number;
  /** Writes every light and the data into the list (instead of the renderer's writeLight loop). */
  f(list: LightList): void;
}

/** The shapes this page's scenes have loaded, by bit, with the declarations of each backend that asked. */
const texts = new Map<number, { line: string; replaces: boolean; wgsl?: LampSource; glsl?: LampSource }>();
const ALL = LAMP_AREA | LAMP_IES | LAMP_PROJECTOR | LAMP_DECAY;
let commonGlsl: string | undefined;
let commonWgsl: string | undefined;

const DECLARE = '\nfn shadeSurface(';
const DECLARE_GL = '\nvec3 shadeSurface(Surface s) {';
// The local light's lines the shape lines sit beside: the first is where a whole term can still be replaced (after the
// range and channel tests), the second where the radiance can be scaled. Light hooks rewrite neither.
const TERM = '    let invDist = inverseSqrt(d2);\n';
const RADIANCE = '    var radiance = light.color.rgb * (window * window * spot * layerIntensity(light.info.y) / d2);\n';
const TERM_GL = '    float invDist = inversesqrt(d2);\n';
const RADIANCE_GL = '    vec3 radiance = light.color.rgb * (window * window * spot * layerIntensity(light.info.y) / d2);\n';

async function load(text: LampText, gl: boolean): Promise<void> {
  if (gl) commonGlsl ??= (await import('../../shaders/gl/lamp-common.glsl.ts')).LAMP_COMMON_GLSL;
  else if (commonWgsl === undefined) {
    const { LAMP_COMMON_WGSL } = await import('../../shaders/lamp-common.wgsl.ts');
    if (commonWgsl === undefined) {
      commonWgsl = LAMP_COMMON_WGSL;
      CONDITIONS.push([ALL, DECLARE, `${commonWgsl}${DECLARE}`, 1, 1]);
    }
  }
  const declarations = await (gl ? text.glsl() : text.wgsl());
  let known = texts.get(text.bit);
  if (known === undefined) texts.set(text.bit, known = { line: text.line, replaces: text.replaces });
  if (gl) { known.glsl = declarations; return; }
  if (known.wgsl !== undefined) return;
  known.wgsl = declarations;
  const { bit, line } = text;
  CONDITIONS.push([bit, DECLARE, `${declarations.declarations}${DECLARE}`, 1, 1]);
  for (const [written, replacement] of declarations.patches ?? []) CONDITIONS.push([bit, written, replacement, 0, 2]);
  CONDITIONS.push(text.replaces ? [bit, TERM, `${line}${TERM}`, 2, 2] : [bit, RADIANCE, `${RADIANCE}${line}`, 2, 2]);
}

/** A WebGL 2 forward fragment text with the shapes of `features2` (gl/programs.ts). */
function lampGlsl(fragment: string, features2: number): string {
  const mode = features2 & ALL;
  // The unlit text has no light loop.
  if (mode === 0 || !fragment.includes(RADIANCE_GL)) return fragment;
  let declarations = commonGlsl!, out = fragment;
  for (const [bit, text] of texts) {
    if ((mode & bit) === 0) continue;
    declarations += text.glsl!.declarations;
    for (const [written, replacement] of text.glsl!.patches ?? []) out = out.replaceAll(written, replacement);
    out = text.replaces
      ? out.replace(TERM_GL, `${text.line}${TERM_GL}`)
      : out.replace(RADIANCE_GL, `${RADIANCE_GL}${text.line}`);
  }
  return out.replace(DECLARE_GL, `${declarations}${DECLARE_GL}`);
}

let guarded = false;

/**
 * A shaped light's kind and cone are part of its shape: from the first scene with one, `set` and the cone's setters of
 * such a light refuse to change them. Done from here, so that a game without these lights carries no check.
 */
function guardShapes(): void {
  if (guarded) return;
  guarded = true;
  const proto = Light.prototype;
  // A plain lamp with another decay has a header too, and stays free to change.
  const shaped = (light: Light): boolean => {
    const at = light.alive ? light._list.u32[light.index * LIGHT_FLOATS + L_INFO] >>> 8 : 0;
    return at !== 0 && light._list.f32[at * 4 + 3] !== LAMP_DECAY;
  };
  const name = (light: Light): string => light.name !== null ? `light '${light.name}'` : `light ${light.index}`;
  const refuse = (light: Light, what: string): never => fail(`${name(light)}: its ${what} is part of its shape (zorzajs/lights) and cannot change; remove it, or make the scene with another light`);
  const set = proto.set;
  proto.set = function (this: Light, fields) {
    if (fields !== null && typeof fields === 'object' && 'decay' in fields) fail(`${name(this)}: its decay is fixed when the scene is made (withDecay); remove it, or make the scene with another light`);
    if (shaped(this) && fields !== null && typeof fields === 'object') {
      if (fields.kind !== undefined && fields.kind !== 'spot') refuse(this, 'kind');
      for (const cone of CONE) if (fields[cone] !== undefined && Math.fround(fields[cone]) !== this[cone]) refuse(this, cone);
    }
    return set.call(this, fields) as typeof this;
  };
  for (const cone of CONE) {
    const property = Object.getOwnPropertyDescriptor(proto, cone)!;
    Object.defineProperty(proto, cone, {
      ...property,
      set(this: Light, value: number) {
        if (shaped(this) && Math.fround(value) !== this[cone]) refuse(this, cone);
        property.set!.call(this, value);
      },
    });
  }
}
const CONE = ['innerAngle', 'outerAngle'] as const;

/**
 * The lamps of a scene's content lights. `programs` is the WebGL 2 renderer's program store, whose forward texts it
 * edits.
 */
export async function loadLamps(
  content: { readonly lights?: readonly LightDesc[] }, options: { readonly maxLights?: number }, programs?: object,
): Promise<Lamps> {
  const hooks = options as Parameters<NonNullable<LampText['check']>>[0];
  guardShapes();
  if (programs !== undefined) (programs as { lamp?: typeof lampGlsl }).lamp = lampGlsl;
  const lights = content.lights!;
  // The renderers' light capacity.
  const capacity = Math.max(options.maxLights ?? 64, lights.length);
  const needed = new Set<LampText>();
  const offsets = new Map<LampShape['data'], number>();
  const loaded = new Map<LampShape['data'], Float32Array>();
  for (const light of lights) {
    const data = (light as Partial<ShapedLight>).shape?.data;
    if (data !== undefined && !loaded.has(data)) loaded.set(data, typeof data === 'function' ? await data() : data);
  }
  const headers: number[] = [];
  let mode = 0;
  // vec4s used behind the light slots.
  let used = 0;
  const spots = lights.map((light, i) => {
    const shape = (light as Partial<ShapedLight>).shape;
    if (shape === undefined) return light;
    const { text, data, innerAngle, outerAngle } = shape;
    for (const one of [text, shape.decay?.text]) {
      if (one === undefined) continue;
      needed.add(one);
      mode |= one.bit;
    }
    headers[i] = used;
    used += 3;
    if (!offsets.has(data)) {
      offsets.set(data, used);
      used += loaded.get(data)!.length / 4;
    }
    const { shape: _shape, lamp: _lamp, ...rest } = light as LightDesc & ShapedLight & { lamp: unknown };
    void _shape; void _lamp;
    if (text.bit === LAMP_AREA && rest.castShadows === true) fail(`light ${i}: an area light casts no shadows; leave castShadows off`);
    return (shape.kind !== undefined ? { ...rest, kind: shape.kind } : { ...rest, kind: 'spot', innerAngle, outerAngle }) as LightDesc;
  });
  for (const text of needed) {
    text.check?.(hooks, content as Pick<SceneContent, 'materials'>);
    await load(text, programs !== undefined);
  }
  const perRecord = LIGHT_FLOATS / 4;
  const records = Math.ceil(used / perRecord);
  return {
    n: capacity + records,
    m: mode,
    f(list) {
      spots.forEach((l, i) => writeLight(list, i, l));
      if (mode & LAMP_DECAY) list.decay = texts.get(LAMP_DECAY)![programs === undefined ? 'wgsl' : 'glsl']!.other;
      const base = capacity * perRecord;
      for (const [data, at] of offsets) list.f32.set(loaded.get(data)!, (base + at) * 4);
      lights.forEach((light, i) => {
        const shape = (light as Partial<ShapedLight>).shape;
        if (shape === undefined) return;
        const at = base + headers[i];
        const decay = shape.decay === undefined ? 0 : shape.decay.value - 2;
        const h = [...shape.numbers, shape.text.bit, ...shape.up, base + offsets.get(shape.data)!, ...shape.dims, decay, 0];
        list.f32.set(h, at * 4);
        list.u32[i * LIGHT_FLOATS + L_INFO] |= at << 8;
      });
      // The data's records are no light slots: taken by a shadow view number, addLight skips them.
      list.shadowView.fill(0, capacity);
      if (records > 0) { markLight(list, capacity); markLight(list, capacity + records - 1); }
    },
  };
}
