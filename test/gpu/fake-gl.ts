// A fake WebGL 2 context and canvas for node --test. Nothing is drawn: every call is recorded in `calls`, every
// object made by a create* call stays in `live` until its delete*, and binding or deleting an object that was
// already deleted is misuse (listed, and thrown). Constants are stable numbers given out by name, so tests compare
// against fake.gl.NAME; NO_ERROR is 0 as in the specification.

export type Call = [name: string, ...args: unknown[]];

export interface FakeObject { readonly kind: string; readonly id: number; deleted: boolean }

export interface FakeGl {
  readonly gl: WebGL2RenderingContext;
  readonly calls: Call[];
  readonly live: Set<FakeObject>;
  readonly created: Record<string, number>;
  readonly misuse: string[];
  /** What isContextLost answers; set by WEBGL_lose_context and by tests. */
  lost: boolean;
  /** Calls named `name` since the last clear. */
  named(name: string): Call[];
}

export interface FakeGlOptions {
  renderer?: string;
  extensions?: readonly string[];
  maxTextureSize?: number;
  /** Shader compile fails with this log. */
  compileError?: string;
}

export function createFakeGl(options: FakeGlOptions = {}): FakeGl {
  const calls: Call[] = [];
  const live = new Set<FakeObject>();
  const created: Record<string, number> = {};
  const misuse: string[] = [];
  const constants = new Map<string, number>([['NO_ERROR', 0]]);
  const names = new Map<number, string>([[0, 'NO_ERROR']]);
  const constant = (name: string): number => {
    let value = constants.get(name);
    if (value === undefined) {
      value = 0x1000 + constants.size;
      constants.set(name, value);
      names.set(value, name);
    }
    return value;
  };
  let nextId = 0;
  const make = (kind: string) => (): FakeObject => {
    const object: FakeObject = { kind, id: ++nextId, deleted: false };
    live.add(object);
    created[kind] = (created[kind] ?? 0) + 1;
    calls.push([`create${kind}`, object]);
    return object;
  };
  const misused = (what: string): never => {
    misuse.push(what);
    throw new Error(`fake WebGL: ${what}`);
  };
  const remove = (kind: string) => (object: FakeObject | null): void => {
    calls.push([`delete${kind}`, object]);
    if (object === null) return;
    if (object.deleted) misused(`delete${kind} on a deleted ${object.kind}`);
    object.deleted = true;
    live.delete(object);
  };
  const use = (name: string, index: number) => (...args: unknown[]): void => {
    calls.push([name, ...args]);
    const object = args[index] as FakeObject | null;
    if (object && object.deleted) misused(`${name} with a deleted ${object.kind}`);
  };
  const debug = { UNMASKED_VENDOR_WEBGL: 0x9245, UNMASKED_RENDERER_WEBGL: 0x9246 };
  const fake: FakeGl = {
    gl: null!, calls, live, created, misuse, lost: false,
    named: (name: string) => calls.filter(c => c[0] === name),
  };
  const base: Record<string, unknown> = {
    createBuffer: make('Buffer'), createTexture: make('Texture'), createFramebuffer: make('Framebuffer'),
    createVertexArray: make('VertexArray'), createSampler: make('Sampler'), createShader: make('Shader'), createProgram: make('Program'),
    createRenderbuffer: make('Renderbuffer'),
    fenceSync: make('Sync'), deleteSync: remove('Sync'),
    clientWaitSync: (sync: FakeObject, flags: number, timeout: number) => {
      use('clientWaitSync', 0)(sync, flags, timeout);
      return constant('CONDITION_SATISFIED');
    },
    deleteBuffer: remove('Buffer'), deleteTexture: remove('Texture'), deleteFramebuffer: remove('Framebuffer'),
    deleteVertexArray: remove('VertexArray'), deleteSampler: remove('Sampler'), deleteShader: remove('Shader'), deleteProgram: remove('Program'),
    deleteRenderbuffer: remove('Renderbuffer'),
    bindBuffer: use('bindBuffer', 1), bindTexture: use('bindTexture', 1), bindFramebuffer: use('bindFramebuffer', 1),
    bindVertexArray: use('bindVertexArray', 0), bindSampler: use('bindSampler', 1), useProgram: use('useProgram', 0),
    bindRenderbuffer: use('bindRenderbuffer', 1), bindBufferBase: use('bindBufferBase', 2),
    framebufferTexture2D: use('framebufferTexture2D', 3), framebufferRenderbuffer: use('framebufferRenderbuffer', 3),
    // Every format renders with up to 4 samples; uniform blocks are found at index 0.
    getInternalformatParameter: () => new Int32Array([4, 2]),
    getUniformBlockIndex: () => 0,
    getParameter: (pname: number): unknown => {
      if (pname === debug.UNMASKED_RENDERER_WEBGL) return options.renderer ?? 'Fake GPU';
      if (pname === debug.UNMASKED_VENDOR_WEBGL) return 'Fake vendor';
      switch (names.get(pname)) {
        case 'MAX_TEXTURE_SIZE': return options.maxTextureSize ?? 4096;
        case 'MAX_RENDERBUFFER_SIZE': return 4096;
        case 'MAX_VIEWPORT_DIMS': return new Int32Array([4096, 4096]);
        case 'MAX_SAMPLES': return 4;
        // The specification's minimums.
        case 'MAX_TEXTURE_IMAGE_UNITS': return 16;
        case 'MAX_VERTEX_TEXTURE_IMAGE_UNITS': return 16;
        case 'MAX_COMBINED_TEXTURE_IMAGE_UNITS': return 32;
        case 'MAX_UNIFORM_BLOCK_SIZE': return 16384;
        case 'MAX_ARRAY_TEXTURE_LAYERS': return 256;
        case 'MAX_3D_TEXTURE_SIZE': return 256;
        case 'VENDOR': return 'WebKit';
        case 'RENDERER': return 'WebKit WebGL';
        default: return 0;
      }
    },
    getSupportedExtensions: () => [...(options.extensions ?? []), 'WEBGL_debug_renderer_info', 'WEBGL_lose_context'],
    getExtension: (name: string): unknown => {
      calls.push(['getExtension', name]);
      if (name === 'WEBGL_debug_renderer_info') return debug;
      if (name === 'WEBGL_lose_context') return { loseContext: () => { fake.lost = true; } };
      // An offered extension answers its constants (COMPRESSED_RGBA_BPTC_UNORM_EXT and the like) by name, as the context does.
      return (options.extensions ?? []).includes(name)
        ? new Proxy({}, { get: (_target, property) => (typeof property === 'string' && /^[A-Z][A-Za-z0-9_]*$/.test(property) ? constant(property) : undefined) })
        : null;
    },
    getShaderParameter: () => options.compileError === undefined,
    getShaderInfoLog: () => options.compileError ?? '',
    getProgramParameter: () => true,
    getProgramInfoLog: () => '',
    getUniformLocation: (_program: unknown, name: string) => ({ uniform: name }),
    checkFramebufferStatus: () => constant('FRAMEBUFFER_COMPLETE'),
    getError: () => 0,
    isContextLost: () => fake.lost,
  };
  // The drawing buffer follows the canvas that FakeCanvas attaches.
  let attached: { width: number; height: number } | null = null;
  base.__attach = (canvas: { width: number; height: number }): void => { attached = canvas; };
  Object.defineProperty(base, 'drawingBufferWidth', { get: () => attached?.width ?? 0 });
  Object.defineProperty(base, 'drawingBufferHeight', { get: () => attached?.height ?? 0 });
  const gl = new Proxy(base, {
    get(target, property) {
      if (typeof property !== 'string') return undefined;
      if (property in target) return target[property];
      if (/^[A-Z][A-Z0-9_]*$/.test(property)) return target[property] = constant(property);
      const record = (...args: unknown[]): void => { calls.push([property, ...args]); };
      target[property] = record;
      return record;
    },
  });
  (fake as { gl: WebGL2RenderingContext }).gl = gl as unknown as WebGL2RenderingContext;
  return fake;
}

/** A canvas that answers getContext('webgl2') with `gl` (or null) and nothing else, and counts its listeners. */
export class FakeCanvas extends EventTarget {
  width: number;
  height: number;
  readonly asked: string[] = [];
  /** The context attributes of each getContext call, in order. */
  readonly attributes: (object | undefined)[] = [];
  listeners = 0;
  #gl: WebGL2RenderingContext | null;
  #webgpu: unknown;

  constructor(gl: WebGL2RenderingContext | null, width = 64, height = 48, webgpu: unknown = null) {
    super();
    this.#gl = gl;
    this.#webgpu = webgpu;
    (gl as unknown as { __attach?(canvas: FakeCanvas): void } | null)?.__attach?.(this);
    this.width = width;
    this.height = height;
  }

  getContext(type: string, attributes?: object): unknown {
    this.asked.push(type);
    this.attributes.push(attributes);
    if (type === 'webgl2') return this.#gl;
    if (type === 'webgpu') return this.#webgpu;
    return null;
  }

  override addEventListener(...args: Parameters<EventTarget['addEventListener']>): void {
    this.listeners++;
    super.addEventListener(...args);
  }

  override removeEventListener(...args: Parameters<EventTarget['removeEventListener']>): void {
    this.listeners--;
    super.removeEventListener(...args);
  }

  /** As HTMLCanvasElement, for the factories. */
  get canvas(): HTMLCanvasElement { return this as unknown as HTMLCanvasElement; }
}
