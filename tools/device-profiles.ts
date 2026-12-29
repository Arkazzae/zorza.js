// Weak devices on this computer (tools/shot.ts and tools/gpu-pass.ts --device-profile NAME).
//
// A profile narrows what a page can see and never adds an ability. The script (installDeviceProfile, run before any page
// script) does it in two ways. An extension or a WebGPU feature the profile lacks is never handed out, so the browser
// itself refuses its formats and calls, as on the real device. A limit is answered by the queries and checked at the
// call or at the program link, with the GL error or the failed link a driver would give.
//
// Sources of the numbers:
//   [es3]     OpenGL ES 3.0.6, tables 6.28 to 6.35, the minimum values; WebGL 2 takes them over.
//   [survey]  web3dsurvey.com, the WebGL 2 parameter and extension pages, read 2026-12-29. Percentages are of the
//             reports for that system. The site has no table for one GPU family, so a phone profile takes a common low
//             value of its system and says which.
//   [webgpu]  https://gpuweb.github.io/gpuweb/#limits, the default limits.
// No profile is a measurement of one device. What none of them can show: a driver's own bugs, tile memory, precision,
// speed and the real memory limit.

/** Limits of a WebGL 2 profile, by the name of the WebGL constant. */
export interface GlLimits {
  MAX_TEXTURE_SIZE: number;
  MAX_CUBE_MAP_TEXTURE_SIZE: number;
  MAX_3D_TEXTURE_SIZE: number;
  MAX_ARRAY_TEXTURE_LAYERS: number;
  MAX_RENDERBUFFER_SIZE: number;
  MAX_SAMPLES: number;
  MAX_DRAW_BUFFERS: number;
  MAX_COLOR_ATTACHMENTS: number;
  MAX_TEXTURE_IMAGE_UNITS: number;
  MAX_VERTEX_TEXTURE_IMAGE_UNITS: number;
  MAX_COMBINED_TEXTURE_IMAGE_UNITS: number;
  MAX_VERTEX_UNIFORM_VECTORS: number;
  MAX_FRAGMENT_UNIFORM_VECTORS: number;
  MAX_VARYING_VECTORS: number;
  MAX_VERTEX_OUTPUT_COMPONENTS: number;
  MAX_FRAGMENT_INPUT_COMPONENTS: number;
  MAX_VERTEX_ATTRIBS: number;
  MAX_UNIFORM_BLOCK_SIZE: number;
  MAX_VERTEX_UNIFORM_BLOCKS: number;
  MAX_FRAGMENT_UNIFORM_BLOCKS: number;
  MAX_COMBINED_UNIFORM_BLOCKS: number;
  MAX_UNIFORM_BUFFER_BINDINGS: number;
}

export interface DeviceProfile {
  name: string;
  about: string;
  /** Narrows WebGL 2 and takes WebGPU away, as on a browser without it. */
  webgl2?: { limits: GlLimits; extensions: readonly string[] };
  /** Narrows WebGPU to the default limits and these features. */
  webgpu?: { features: readonly string[]; limits: Readonly<Record<string, number>> };
}

/** [es3] */
const FLOOR: GlLimits = {
  MAX_TEXTURE_SIZE: 2048, MAX_CUBE_MAP_TEXTURE_SIZE: 2048, MAX_3D_TEXTURE_SIZE: 256, MAX_ARRAY_TEXTURE_LAYERS: 256,
  MAX_RENDERBUFFER_SIZE: 2048, MAX_SAMPLES: 4, MAX_DRAW_BUFFERS: 4, MAX_COLOR_ATTACHMENTS: 4,
  MAX_TEXTURE_IMAGE_UNITS: 16, MAX_VERTEX_TEXTURE_IMAGE_UNITS: 16, MAX_COMBINED_TEXTURE_IMAGE_UNITS: 32,
  MAX_VERTEX_UNIFORM_VECTORS: 256, MAX_FRAGMENT_UNIFORM_VECTORS: 224, MAX_VARYING_VECTORS: 15,
  MAX_VERTEX_OUTPUT_COMPONENTS: 64, MAX_FRAGMENT_INPUT_COMPONENTS: 60, MAX_VERTEX_ATTRIBS: 16,
  MAX_UNIFORM_BLOCK_SIZE: 16384, MAX_VERTEX_UNIFORM_BLOCKS: 12, MAX_FRAGMENT_UNIFORM_BLOCKS: 12,
  MAX_COMBINED_UNIFORM_BLOCKS: 24, MAX_UNIFORM_BUFFER_BINDINGS: 24,
};

// Test hooks that are no ability of a device: the engine's probe and the context-loss pages need the first.
const ALWAYS = ['WEBGL_lose_context'];

// [survey] Android: ASTC 99.5 %, anisotropy 94 %, parallel compile 0.4 %, timer queries 0.7 %, S3TC 31 %, BPTC 24 %.
const ANDROID_EXTENSIONS = ['WEBGL_compressed_texture_astc', 'WEBGL_compressed_texture_etc', 'WEBGL_compressed_texture_etc1',
  'EXT_texture_filter_anisotropic', 'EXT_color_buffer_half_float', 'WEBGL_debug_renderer_info', ...ALWAYS];

// [survey] Android unless said. Texture units 16 (95 %, 23 % have 24 or more); combined 48 (100 %); texture size 8192
// (77 %, all have 4096); 3D 2048 (100 %); layers 2048 (95 %); samples 4 (98 % have no more); uniform block 16384 is the
// floor (98 % have 32768); uniform vectors 256, the floor every report reaches.
const MALI: GlLimits = {
  ...FLOOR, MAX_TEXTURE_SIZE: 8192, MAX_CUBE_MAP_TEXTURE_SIZE: 8192, MAX_RENDERBUFFER_SIZE: 8192,
  MAX_3D_TEXTURE_SIZE: 2048, MAX_ARRAY_TEXTURE_LAYERS: 2048, MAX_COMBINED_TEXTURE_IMAGE_UNITS: 48,
  MAX_FRAGMENT_UNIFORM_VECTORS: 256,
};
// [survey] Android: 86 % report 31 or more varying vectors, so an Adreno takes 31 and Mali the 15 that all have.
const ADRENO: GlLimits = {
  ...MALI, MAX_VARYING_VECTORS: 31, MAX_VERTEX_OUTPUT_COMPONENTS: 128, MAX_FRAGMENT_INPUT_COMPONENTS: 124,
  MAX_UNIFORM_BLOCK_SIZE: 32768,
};

// [webgpu]
const WEBGPU_DEFAULTS: Readonly<Record<string, number>> = {
  maxTextureDimension1D: 8192, maxTextureDimension2D: 8192, maxTextureDimension3D: 2048, maxTextureArrayLayers: 256,
  maxBindGroups: 4, maxBindGroupsPlusVertexBuffers: 24, maxBindingsPerBindGroup: 1000,
  maxDynamicUniformBuffersPerPipelineLayout: 8, maxDynamicStorageBuffersPerPipelineLayout: 4,
  maxSampledTexturesPerShaderStage: 16, maxSamplersPerShaderStage: 16, maxStorageBuffersPerShaderStage: 8,
  maxStorageTexturesPerShaderStage: 4, maxUniformBuffersPerShaderStage: 12, maxUniformBufferBindingSize: 65536,
  maxStorageBufferBindingSize: 134217728, minUniformBufferOffsetAlignment: 256, minStorageBufferOffsetAlignment: 256,
  maxVertexBuffers: 8, maxBufferSize: 268435456, maxVertexAttributes: 16, maxVertexBufferArrayStride: 2048,
  maxInterStageShaderVariables: 16, maxColorAttachments: 8, maxColorAttachmentBytesPerSample: 32,
  maxComputeWorkgroupStorageSize: 16384, maxComputeInvocationsPerWorkgroup: 256, maxComputeWorkgroupSizeX: 256,
  maxComputeWorkgroupSizeY: 256, maxComputeWorkgroupSizeZ: 64, maxComputeWorkgroupsPerDimension: 65535,
  maxStorageBuffersInVertexStage: 8, maxStorageBuffersInFragmentStage: 8, maxStorageTexturesInVertexStage: 4,
  maxStorageTexturesInFragmentStage: 4,
};

const profiles: readonly DeviceProfile[] = [
  {
    name: 'webgl2-floor',
    about: 'the minimum values of the WebGL 2 specification and no optional extension',
    webgl2: { limits: FLOOR, extensions: ALWAYS },
  },
  {
    // Stricter than most: [survey] has EXT_color_buffer_float on 99.9 % of Android, float blending on 99.8 % and
    // linear filtering of floats on 77 %. This profile has none of the three: it runs the half-float path, which the
    // floor cannot, because the floor has no float target at all.
    name: 'mali',
    about: 'a Mali phone in Chrome at its weakest: half-float targets only, no float blending or filtering, ASTC and ETC, no BC',
    webgl2: { limits: MALI, extensions: ANDROID_EXTENSIONS },
  },
  {
    name: 'adreno',
    about: 'a common Adreno phone in Chrome: float targets, ASTC and ETC, no BC, no timer queries, no parallel compile',
    webgl2: { limits: ADRENO, extensions: [...ANDROID_EXTENSIONS, 'EXT_color_buffer_float', 'EXT_float_blend', 'OES_texture_float_linear'] },
  },
  {
    // 13 is what the phone of the first report answered; [survey] "at least 13" is 100 %, "at least 16" 95 % on Android.
    name: 'brave',
    about: 'adreno with 13 texture units a stage, as Brave on Android reported',
    webgl2: {
      limits: { ...ADRENO, MAX_TEXTURE_IMAGE_UNITS: 13, MAX_VERTEX_TEXTURE_IMAGE_UNITS: 13 },
      extensions: [...ANDROID_EXTENSIONS, 'EXT_color_buffer_float', 'EXT_float_blend', 'OES_texture_float_linear'],
    },
  },
  {
    // [survey] iOS: texture size 16384 (98 %), 3D 2048, layers 2048, units 16, combined 32, varyings 30, uniform
    // vectors 1024, uniform block 16384. Float targets 100 %, float linear and float blending 58 % (so: without),
    // S3TC and BPTC 57 % (so: without), ASTC 99.8 %, parallel compile 98 %, timer queries 0.5 %.
    name: 'ios-webgl2',
    about: 'Safari on an older iPhone, from published numbers only: no float blending or filtering, no BC',
    webgl2: {
      limits: {
        ...ADRENO, MAX_TEXTURE_SIZE: 16384, MAX_CUBE_MAP_TEXTURE_SIZE: 16384, MAX_RENDERBUFFER_SIZE: 16384,
        MAX_COMBINED_TEXTURE_IMAGE_UNITS: 32, MAX_VARYING_VECTORS: 30, MAX_VERTEX_OUTPUT_COMPONENTS: 124,
        MAX_FRAGMENT_INPUT_COMPONENTS: 120, MAX_VERTEX_UNIFORM_VECTORS: 1024, MAX_FRAGMENT_UNIFORM_VECTORS: 1024,
        MAX_UNIFORM_BLOCK_SIZE: 16384,
      },
      extensions: ['EXT_color_buffer_float', 'EXT_color_buffer_half_float', 'EXT_texture_filter_anisotropic',
        'KHR_parallel_shader_compile', 'WEBGL_compressed_texture_astc', 'WEBGL_compressed_texture_etc',
        'WEBGL_compressed_texture_etc1', 'WEBGL_debug_renderer_info', ...ALWAYS],
    },
  },
  {
    name: 'webgpu-core',
    about: 'WebGPU with the default limits and no optional feature',
    webgpu: { features: [], limits: WEBGPU_DEFAULTS },
  },
];

export const DEVICE_PROFILES: ReadonlyMap<string, DeviceProfile> = new Map(profiles.map(p => [p.name, p]));

export function deviceProfile(name: string): DeviceProfile {
  const profile = DEVICE_PROFILES.get(name);
  if (!profile) throw new Error(`--device-profile must be one of ${[...DEVICE_PROFILES.keys()].join(', ')}, got ${name}`);
  return profile;
}

/** The source that narrows a page or a worker; it has to run before the first script of either. */
export function deviceProfileScript(profile: DeviceProfile): string {
  return `(${installDeviceProfile.toString()})(${JSON.stringify(profile)})`;
}

/** What the script leaves in `globalThis.__zorzaProfile`. */
export interface ProfileRecord {
  name: string;
  /** Calls a real device would have answered with an error: each one fails a run. */
  errors: string[];
  /** Programs the profile refused to link. The engine sees a failed link and may answer it; a note, not a failure. */
  refusedLinks: string[];
  /**
   * Samplers declared without `highp`, which a phone reads at low precision and a desktop does not show. A note: an
   * 8 bit colour texture is read well enough that way, a depth, float or integer one is not.
   */
  lowPrecision: string[];
}

/**
 * Runs in the page. It must use nothing from this module: only its argument and the globals of the page, because its own
 * source text is what the browser gets.
 */
export function installDeviceProfile(profile: DeviceProfile): void {
  const scope = globalThis as any;
  if (scope.__zorzaProfile) return;
  const record: ProfileRecord = { name: profile.name, errors: [], refusedLinks: [], lowPrecision: [] };
  scope.__zorzaProfile = record;
  const note = (list: string[], text: string): void => { if (list.length < 50 && !list.includes(text)) list.push(text); };
  const wrap = (proto: any, name: string, make: (real: any) => any): void => {
    const real = proto[name];
    if (typeof real === 'function') proto[name] = make(real);
  };

  if (profile.webgpu) {
    const { features, limits } = profile.webgpu;
    const adapterProto = scope.GPUAdapter?.prototype;
    if (scope.GPU && adapterProto) {
      wrap(scope.GPU.prototype, 'requestAdapter', real => async function (this: unknown, options?: unknown) {
        const adapter = await real.call(this, options);
        if (!adapter) return adapter;
        const narrowed: Record<string, number> = {};
        for (const key in adapter.limits) narrowed[key] = limits[key] ?? adapter.limits[key];
        const offered = new Set(features.filter(f => adapter.features.has(f)));
        Object.defineProperty(adapter, 'features', { value: offered, configurable: true });
        Object.defineProperty(adapter, 'limits', { value: narrowed, configurable: true });
        return adapter;
      });
      // Features and limits a device does not ask for are not on it, so the real browser enforces the rest.
      wrap(adapterProto, 'requestDevice', real => function (this: any, descriptor: any = {}) {
        for (const feature of descriptor.requiredFeatures ?? []) {
          if (!this.features.has(feature)) {
            return Promise.reject(new TypeError(`device profile ${record.name}: no feature ${feature}`));
          }
        }
        for (const [key, value] of Object.entries(descriptor.requiredLimits ?? {})) {
          const most = limits[key];
          if (most === undefined || value === undefined) continue;
          if (key.startsWith('min') ? (value as number) < most : (value as number) > most) {
            return Promise.reject(new DOMException(`device profile ${record.name}: ${key} ${value} is beyond ${most}`, 'OperationError'));
          }
        }
        return real.call(this, descriptor);
      });
    }
  }

  if (!profile.webgl2) return;
  // A browser without WebGPU: a page that chooses its own backend lands on WebGL 2.
  if (scope.GPU) wrap(scope.GPU.prototype, 'requestAdapter', () => async () => null);
  const proto = scope.WebGL2RenderingContext?.prototype;
  if (!proto) return;
  const limits = profile.webgl2.limits, allowed = new Set(profile.webgl2.extensions);
  const INVALID_ENUM = 0x500, INVALID_VALUE = 0x501, INVALID_OPERATION = 0x502;
  const byEnum = new Map<number, number>();
  for (const [name, value] of Object.entries(limits)) if (typeof proto[name] === 'number') byEnum.set(proto[name], value);
  const pending = new WeakMap<object, number>();
  const refuse = (gl: object, code: number, text: string): void => {
    if (!pending.has(gl)) pending.set(gl, code);
    note(record.errors, text);
  };

  wrap(proto, 'getParameter', real => function (this: any, name: number) {
    const value = real.call(this, name);
    const most = byEnum.get(name);
    return most === undefined || typeof value !== 'number' ? value : Math.min(value, most);
  });
  wrap(proto, 'getError', real => function (this: any) {
    const own = pending.get(this);
    if (own === undefined) return real.call(this);
    pending.delete(this);
    return own;
  });
  wrap(proto, 'getSupportedExtensions', real => function (this: any) {
    return (real.call(this) as string[] | null)?.filter(name => allowed.has(name)) ?? null;
  });
  // An extension that is never asked for stays off, so the browser itself refuses its formats and calls.
  wrap(proto, 'getExtension', real => function (this: any, name: string) {
    return allowed.has(name) ? real.call(this, name) : null;
  });

  // Sizes. A call over a limit does not reach the driver, as a real one would allocate nothing.
  const sized = (name: string, size: (args: any[]) => [width: number, height: number, depth: number, target: number]): void => {
    wrap(proto, name, real => function (this: any, ...args: any[]) {
      const [width, height, depth, target] = size(args);
      const three = target === this.TEXTURE_3D, cube = target >= 0x8515 && target <= 0x851a || target === this.TEXTURE_CUBE_MAP;
      const side = three ? limits.MAX_3D_TEXTURE_SIZE : cube ? limits.MAX_CUBE_MAP_TEXTURE_SIZE
        : target === this.RENDERBUFFER ? limits.MAX_RENDERBUFFER_SIZE : limits.MAX_TEXTURE_SIZE;
      const deep = three ? limits.MAX_3D_TEXTURE_SIZE : limits.MAX_ARRAY_TEXTURE_LAYERS;
      if (width > side || height > side || depth > deep) {
        return refuse(this, INVALID_VALUE, `${name} ${width}x${height}x${depth}: the device takes ${side} a side and ${deep} deep`);
      }
      return real.apply(this, args);
    });
  };
  sized('texStorage2D', a => [a[3], a[4], 1, a[0]]);
  sized('texStorage3D', a => [a[3], a[4], a[5], a[0]]);
  sized('texImage2D', a => a.length >= 8 ? [a[3], a[4], 1, a[0]]
    : [a[5]?.videoWidth ?? a[5]?.naturalWidth ?? a[5]?.width ?? 0, a[5]?.videoHeight ?? a[5]?.naturalHeight ?? a[5]?.height ?? 0, 1, a[0]]);
  sized('texImage3D', a => [a[3], a[4], a[5], a[0]]);
  sized('compressedTexImage2D', a => [a[3], a[4], 1, a[0]]);
  sized('compressedTexImage3D', a => [a[3], a[4], a[5], a[0]]);
  sized('renderbufferStorage', a => [a[2], a[3], 1, a[0]]);
  sized('renderbufferStorageMultisample', a => [a[3], a[4], 1, a[0]]);
  wrap(proto, 'renderbufferStorageMultisample', real => function (this: any, ...args: any[]) {
    if (args[1] > limits.MAX_SAMPLES) return refuse(this, INVALID_OPERATION, `${args[1]} samples: the device takes ${limits.MAX_SAMPLES}`);
    return real.apply(this, args);
  });
  wrap(proto, 'drawBuffers', real => function (this: any, buffers: number[]) {
    if (buffers.length > limits.MAX_DRAW_BUFFERS) {
      return refuse(this, INVALID_VALUE, `drawBuffers of ${buffers.length}: the device takes ${limits.MAX_DRAW_BUFFERS}`);
    }
    return real.call(this, buffers);
  });
  wrap(proto, 'activeTexture', real => function (this: any, unit: number) {
    if (unit - 0x84c0 >= limits.MAX_COMBINED_TEXTURE_IMAGE_UNITS) {
      return refuse(this, INVALID_ENUM, `texture unit ${unit - 0x84c0}: the device has ${limits.MAX_COMBINED_TEXTURE_IMAGE_UNITS}`);
    }
    return real.call(this, unit);
  });
  for (const name of ['bindBufferBase', 'bindBufferRange']) {
    wrap(proto, name, real => function (this: any, ...args: any[]) {
      if (args[0] === this.UNIFORM_BUFFER && args[1] >= limits.MAX_UNIFORM_BUFFER_BINDINGS) {
        return refuse(this, INVALID_VALUE, `uniform buffer binding ${args[1]}: the device has ${limits.MAX_UNIFORM_BUFFER_BINDINGS}`);
      }
      return real.apply(this, args);
    });
  }

  // Blending into a 32 bit float target needs EXT_float_blend; the browser enables it on its own with float targets.
  if (allowed.has('EXT_color_buffer_float') && !allowed.has('EXT_float_blend')) {
    const blending = new WeakSet<object>();
    wrap(proto, 'enable', real => function (this: any, cap: number) {
      if (cap === this.BLEND) blending.add(this);
      return real.call(this, cap);
    });
    wrap(proto, 'disable', real => function (this: any, cap: number) {
      if (cap === this.BLEND) blending.delete(this);
      return real.call(this, cap);
    });
    for (const name of ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced', 'drawRangeElements']) {
      wrap(proto, name, real => function (this: any, ...args: any[]) {
        if (blending.has(this) && this.getParameter(this.DRAW_FRAMEBUFFER_BINDING) !== null
          && this.getFramebufferAttachmentParameter(this.DRAW_FRAMEBUFFER, this.COLOR_ATTACHMENT0, this.FRAMEBUFFER_ATTACHMENT_OBJECT_TYPE) !== this.NONE
          && this.getFramebufferAttachmentParameter(this.DRAW_FRAMEBUFFER, this.COLOR_ATTACHMENT0, this.FRAMEBUFFER_ATTACHMENT_COMPONENT_TYPE) === this.FLOAT
          && this.getFramebufferAttachmentParameter(this.DRAW_FRAMEBUFFER, this.COLOR_ATTACHMENT0, this.FRAMEBUFFER_ATTACHMENT_RED_SIZE) === 32) {
          return refuse(this, INVALID_OPERATION, `${name}: blending into a 32 bit float target needs EXT_float_blend`);
        }
        return real.apply(this, args);
      });
    }
  }

  // ---- programs ----
  /** The lines of a shader the compiler keeps, with comments removed. */
  const preprocess = (source: string): string => {
    const defines = new Map<string, string>([['GL_ES', '1'], ['__VERSION__', '300']]);
    const evaluate = (text: string): number => {
      const tokens = text.replace(/defined\s*\(?\s*(\w+)\s*\)?/g, (_, n) => defines.has(n) ? '1' : '0')
        .match(/\d+|\w+|\|\||&&|==|!=|<=|>=|[()!<>+\-]/g) ?? [];
      let at = 0;
      const primary = (): number => {
        const token = tokens[at++];
        if (token === '!') return primary() ? 0 : 1;
        if (token === '-') return -primary();
        if (token === '(') { const value = level(0); at++; return value; }
        if (token === undefined) return 0;
        return /^\d/.test(token) ? parseInt(token, 10) : Number(defines.get(token) ?? 0) || 0;
      };
      const order = [['||'], ['&&'], ['==', '!='], ['<', '>', '<=', '>='], ['+', '-']];
      const level = (rank: number): number => {
        if (rank === order.length) return primary();
        let value = level(rank + 1);
        while (order[rank].includes(tokens[at])) {
          const op = tokens[at++], other = level(rank + 1);
          value = Number(op === '||' ? value || other : op === '&&' ? value && other : op === '==' ? value === other
            : op === '!=' ? value !== other : op === '<' ? value < other : op === '>' ? value > other
              : op === '<=' ? value <= other : op === '>=' ? value >= other : op === '+' ? value + other : value - other);
        }
        return value;
      };
      return level(0);
    };
    const kept: string[] = [];
    // One entry for each open #if: whether its lines count, and whether a branch of it has been taken.
    const open: { on: boolean; taken: boolean; outer: boolean }[] = [];
    const on = (): boolean => open.length === 0 || open[open.length - 1].on;
    for (const line of source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/.*$/gm, '').split('\n')) {
      const directive = /^\s*#\s*(\w+)\s*(.*)$/.exec(line);
      if (!directive) { if (on()) kept.push(line); continue; }
      const [, word, rest] = directive;
      if (word === 'if' || word === 'ifdef' || word === 'ifndef') {
        const outer = on();
        const value = word === 'if' ? evaluate(rest) !== 0 : defines.has(rest.trim()) === (word === 'ifdef');
        open.push({ on: outer && value, taken: value, outer });
      } else if (word === 'elif' || word === 'else') {
        const top = open[open.length - 1];
        if (!top) continue;
        const value = !top.taken && (word === 'else' || evaluate(rest) !== 0);
        top.on = top.outer && value;
        top.taken ||= value;
      } else if (word === 'endif') open.pop();
      else if (on() && word === 'define') {
        const [, name, value] = /^(\w+)\s*(.*)$/.exec(rest) ?? [];
        if (name) defines.set(name, value.trim() || '1');
      } else if (on() && word === 'undef') defines.delete(rest.trim());
    }
    let text = kept.join('\n');
    // Array lengths are often named: `out vec4 shadow[CASCADES];`.
    for (const [name, value] of defines) if (/^\d+$/.test(value)) text = text.replace(new RegExp(`\\[\\s*${name}\\s*\\]`, 'g'), `[${value}]`);
    return text;
  };
  /** A declared name that the text also uses somewhere else: what a driver counts for the stage. */
  const used = (text: string, name: string): boolean => (text.match(new RegExp(`\\b${name}\\b`, 'g'))?.length ?? 0) > 1;
  /** Vectors of four after packing (GLSL ES 3.0, section 11); `shapes` are [components of a row, rows]. */
  const packed = (shapes: [number, number][]): number => {
    const count = [0, 0, 0, 0, 0];
    for (const [components, rows] of shapes) count[components] += rows;
    const [, ones, twos, threes, fours] = count;
    const beside = threes + (twos % 2) * 2;
    return fours + threes + Math.ceil(twos / 2) + Math.ceil(Math.max(0, ones - beside) / 4);
  };
  const shapeOfType = (type: string, size: number): [number, number] => {
    const matrix = /^mat(\d)(?:x(\d))?$/.exec(type);
    if (matrix) return [Number(matrix[2] ?? matrix[1]), Number(matrix[1]) * size];
    return [Number(/vec(\d)$/.exec(type)?.[1] ?? 1), size];
  };
  const TYPES: Record<number, string> = {
    0x8b50: 'vec2', 0x8b51: 'vec3', 0x8b52: 'vec4', 0x8b53: 'vec2', 0x8b54: 'vec3', 0x8b55: 'vec4', 0x8b57: 'vec2',
    0x8b58: 'vec3', 0x8b59: 'vec4', 0x8b5a: 'mat2', 0x8b5b: 'mat3', 0x8b5c: 'mat4', 0x8dc6: 'vec2', 0x8dc7: 'vec3',
    0x8dc8: 'vec4', 0x8b65: 'mat2x3', 0x8b66: 'mat2x4', 0x8b67: 'mat3x2', 0x8b68: 'mat3x4', 0x8b69: 'mat4x2', 0x8b6a: 'mat4x3',
  };
  const isSampler = (type: number): boolean => type >= 0x8b5d && type <= 0x8b64 || type >= 0x8dc1 && type <= 0x8dc5
    || type >= 0x8dca && type <= 0x8dd8;

  const sources = new WeakMap<object, string>();
  const attached = new WeakMap<object, any[]>();
  const verdicts = new WeakMap<object, string>();
  wrap(proto, 'shaderSource', real => function (this: any, shader: object, source: string) {
    sources.set(shader, source);
    return real.call(this, shader, source);
  });
  wrap(proto, 'attachShader', real => function (this: any, program: object, shader: object) {
    attached.set(program, [...attached.get(program) ?? [], shader]);
    return real.call(this, program, shader);
  });
  wrap(proto, 'linkProgram', real => function (this: any, program: object) {
    verdicts.delete(program);
    return real.call(this, program);
  });

  const realProgramParameter = proto.getProgramParameter;
  /** Why the device would not link this program, or ''. Asks the driver, so it waits for the link. */
  const overLimit = (gl: any, program: object): string => {
    const known = verdicts.get(program);
    if (known !== undefined) return known;
    if (!realProgramParameter.call(gl, program, gl.LINK_STATUS)) return '';
    const stage = (kind: number): string => {
      const shader = (attached.get(program) ?? []).find(s => gl.getShaderParameter(s, gl.SHADER_TYPE) === kind);
      return shader ? preprocess(sources.get(shader) ?? '') : '';
    };
    const vertex = stage(gl.VERTEX_SHADER), fragment = stage(gl.FRAGMENT_SHADER);
    const over: string[] = [];
    const check = (value: number, name: keyof GlLimits, what: string): void => {
      if (value > limits[name]) over.push(`${value} ${what} of ${limits[name]} (${name})`);
    };
    const count: number = realProgramParameter.call(gl, program, gl.ACTIVE_UNIFORMS);
    const indices = Array.from({ length: count }, (_, i) => i);
    const blocks: number[] = count ? gl.getActiveUniforms(program, indices, gl.UNIFORM_BLOCK_INDEX) : [];
    const units = { vertex: 0, fragment: 0 };
    const vectors = { vertex: [] as [number, number][], fragment: [] as [number, number][] };
    for (const i of indices) {
      const info = gl.getActiveUniform(program, i);
      if (!info || blocks[i] !== -1) continue;
      // A member of a struct is `name.member`: the stage declares and uses `name`.
      const name = info.name.split(/[.[]/)[0];
      for (const [key, text] of [['vertex', vertex], ['fragment', fragment]] as const) {
        if (!used(text, name)) continue;
        if (isSampler(info.type)) {
          units[key] += info.size;
          if (!new RegExp(`precision\\s+highp\\s+[iu]?sampler\\w*|highp\\s+[iu]?sampler\\w*\\s+${name}\\b`).test(text)) {
            note(record.lowPrecision, name);
          }
        }
        else vectors[key].push(shapeOfType(TYPES[info.type] ?? 'float', info.size));
      }
    }
    check(units.vertex, 'MAX_VERTEX_TEXTURE_IMAGE_UNITS', 'vertex samplers');
    check(units.fragment, 'MAX_TEXTURE_IMAGE_UNITS', 'fragment samplers');
    check(units.vertex + units.fragment, 'MAX_COMBINED_TEXTURE_IMAGE_UNITS', 'samplers in all');
    check(packed(vectors.vertex), 'MAX_VERTEX_UNIFORM_VECTORS', 'vertex uniform vectors');
    check(packed(vectors.fragment), 'MAX_FRAGMENT_UNIFORM_VECTORS', 'fragment uniform vectors');

    const inputs = fragment.replace(/\bin\b/g, ' in ');
    const varyings: [number, number][] = [];
    for (const m of vertex.matchAll(/^[ \t]*(?:(?:flat|smooth|centroid|invariant)\s+)*out\s+(?:(?:highp|mediump|lowp)\s+)?(\w+)\s+(\w+)\s*(?:\[\s*(\d+)\s*\])?\s*;/gm)) {
      const [, type, name, length] = m;
      if (used(inputs, name)) varyings.push(shapeOfType(type, Number(length ?? 1)));
    }
    check(packed(varyings), 'MAX_VARYING_VECTORS', 'varying vectors');
    const components = varyings.reduce((sum, [c, rows]) => sum + c * rows, 0);
    check(components, 'MAX_VERTEX_OUTPUT_COMPONENTS', 'vertex output components');
    check(components, 'MAX_FRAGMENT_INPUT_COMPONENTS', 'fragment input components');

    const blockCount: number = realProgramParameter.call(gl, program, gl.ACTIVE_UNIFORM_BLOCKS);
    let inVertex = 0, inFragment = 0;
    for (let i = 0; i < blockCount; i++) {
      check(gl.getActiveUniformBlockParameter(program, i, gl.UNIFORM_BLOCK_DATA_SIZE), 'MAX_UNIFORM_BLOCK_SIZE',
        `bytes in the uniform block ${gl.getActiveUniformBlockName(program, i)}`);
      if (gl.getActiveUniformBlockParameter(program, i, gl.UNIFORM_BLOCK_REFERENCED_BY_VERTEX_SHADER)) inVertex++;
      if (gl.getActiveUniformBlockParameter(program, i, gl.UNIFORM_BLOCK_REFERENCED_BY_FRAGMENT_SHADER)) inFragment++;
    }
    check(inVertex, 'MAX_VERTEX_UNIFORM_BLOCKS', 'vertex uniform blocks');
    check(inFragment, 'MAX_FRAGMENT_UNIFORM_BLOCKS', 'fragment uniform blocks');
    check(inVertex + inFragment, 'MAX_COMBINED_UNIFORM_BLOCKS', 'uniform blocks in all');
    check(realProgramParameter.call(gl, program, gl.ACTIVE_ATTRIBUTES), 'MAX_VERTEX_ATTRIBS', 'vertex attributes');

    const verdict = over.length ? `device profile ${record.name}: ${over.join('; ')}` : '';
    verdicts.set(program, verdict);
    if (verdict) note(record.refusedLinks, verdict);
    return verdict;
  };
  wrap(proto, 'getProgramParameter', () => function (this: any, program: object, name: number) {
    if (name === this.LINK_STATUS && overLimit(this, program)) return false;
    return realProgramParameter.call(this, program, name);
  });
  wrap(proto, 'getProgramInfoLog', real => function (this: any, program: object) {
    return verdicts.get(program) || real.call(this, program);
  });
  wrap(proto, 'useProgram', real => function (this: any, program: object | null) {
    const verdict = program ? overLimit(this, program) : '';
    if (verdict) return refuse(this, INVALID_OPERATION, `useProgram of a program that does not link: ${verdict}`);
    return real.call(this, program);
  });
}
