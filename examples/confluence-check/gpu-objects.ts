// Count explicit GPU object lifetimes in this fixture. WebGPU buffers and textures expose destroy; its other handles
// have no explicit deletion API. WebGL handles are matched to their delete calls, including programs and framebuffers.
const glKinds = ['Buffer', 'Texture', 'Framebuffer', 'Renderbuffer', 'VertexArray', 'Sampler', 'Shader', 'Program',
  'Query', 'TransformFeedback', 'Sync'] as const;

interface Count { created: number; deleted: number; live: number }

export class GpuObjects {
  readonly #counts = new Map<string, Count>();
  readonly #restore: (() => void)[] = [];
  readonly #seenGl = new WeakSet<WebGL2RenderingContext>();

  #wrap(target: object, key: string, wrap: (original: Function) => Function): void {
    const original = Reflect.get(target, key);
    if (typeof original !== 'function') return;
    const own = Object.getOwnPropertyDescriptor(target, key);
    Object.defineProperty(target, key, { configurable: true, writable: true, value: wrap(original) });
    this.#restore.push(() => {
      if (own) Object.defineProperty(target, key, own);
      else Reflect.deleteProperty(target, key);
    });
  }

  watchGl(gl: WebGL2RenderingContext): void {
    if (this.#seenGl.has(gl)) return;
    this.#seenGl.add(gl);
    for (const kind of glKinds) {
      const count = { created: 0, deleted: 0, live: 0 }, live = new WeakSet<object>();
      this.#counts.set(kind, count);
      this.#wrap(gl, kind === 'Sync' ? 'fenceSync' : `create${kind}`, create => function (this: WebGL2RenderingContext, ...args: unknown[]) {
        const object = Reflect.apply(create, this, args);
        if (object) {
          live.add(object);
          count.created++;
          count.live++;
        }
        return object;
      });
      this.#wrap(gl, `delete${kind}`, remove => function (this: WebGL2RenderingContext, object: object | null) {
        Reflect.apply(remove, this, [object]);
        if (object && live.delete(object)) {
          count.deleted++;
          count.live--;
        }
      });
    }
  }

  watchCanvas(canvas: HTMLCanvasElement): void {
    const census = this;
    this.#wrap(canvas, 'getContext', getContext => function (this: HTMLCanvasElement, ...args: unknown[]) {
      const context = Reflect.apply(getContext, this, args);
      if (args[0] === 'webgl2' && context) census.watchGl(context);
      return context;
    });
  }

  watchWebGpu(): void {
    for (const [kind, prototype] of [['Buffer', GPUBuffer.prototype], ['Texture', GPUTexture.prototype]] as const) {
      const count = { created: 0, deleted: 0, live: 0 }, live = new WeakSet<object>();
      this.#counts.set(kind, count);
      this.#wrap(GPUDevice.prototype, `create${kind}`, create => function (this: GPUDevice, descriptor: object) {
        const object = Reflect.apply(create, this, [descriptor]);
        live.add(object);
        count.created++;
        count.live++;
        return object;
      });
      this.#wrap(prototype, 'destroy', destroy => function (this: GPUBuffer | GPUTexture) {
        Reflect.apply(destroy, this, []);
        if (live.delete(this)) {
          count.deleted++;
          count.live--;
        }
      });
    }
  }

  snapshot(): Record<string, Count> {
    return Object.fromEntries([...this.#counts].map(([kind, count]) => [kind, { ...count }]));
  }

  restore(): void {
    while (this.#restore.length) this.#restore.pop()!();
  }
}
