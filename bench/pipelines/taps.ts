// Counters the audit installs on the browser's own prototypes, before the engine exists: bytes handed to the GPU
// (no engine counter or devtools tool reports them) and which WebGPU pipelines a draw was really issued with, through
// render bundles too (the shader inspector's `firstUse` is set when a bundle is recorded, not when it is drawn).

type Method = (this: any, ...args: any[]) => any;

function wrap(owner: any, name: string, make: (original: Method) => Method): void {
  const original = owner?.[name] as Method | undefined;
  if (typeof original === 'function') owner[name] = make(original);
}

export interface Uploads { bytes: number; calls: number }

export function installTaps() {
  const uploads: Uploads = { bytes: 0, calls: 0 };
  /** Labels of the pipelines a draw call used, in frames and not in loads. */
  const drawn = new Set<string>();
  /** WebGPU compute pipelines asked for (the shader inspector does not see them). */
  const compute: string[] = [];
  const add = (bytes: number): void => { uploads.bytes += bytes; uploads.calls++; };
  const sizeOf = (data: any, offset: number | undefined, size: number | undefined): number => {
    const element = data?.BYTES_PER_ELEMENT ?? 1;
    return size !== undefined ? size * element : data.byteLength - (offset ?? 0) * element;
  };
  const g = globalThis as any;

  const queue = g.GPUQueue?.prototype;
  wrap(queue, 'writeBuffer', original => function (...a) { add(sizeOf(a[2], a[3], a[4])); return original.apply(this, a); });
  wrap(queue, 'writeTexture', original => function (...a) {
    const [, data, layout, size] = a;
    const rows = layout.rowsPerImage ?? size.height ?? size[1] ?? 1;
    add(Math.min(data.byteLength - (layout.offset ?? 0), (layout.bytesPerRow ?? data.byteLength) * rows * (size.depthOrArrayLayers ?? size[2] ?? 1)));
    return original.apply(this, a);
  });
  wrap(queue, 'copyExternalImageToTexture', original => function (...a) {
    const size = a[2];
    add((size.width ?? size[0]) * (size.height ?? size[1] ?? 1) * 4);
    return original.apply(this, a);
  });
  wrap(g.GPUDevice?.prototype, 'createBuffer', original => function (...a) {
    if (a[0].mappedAtCreation) add(a[0].size);
    return original.apply(this, a);
  });
  wrap(g.GPUDevice?.prototype, 'createComputePipelineAsync', original => function (...a) {
    compute.push(a[0].label ?? '');
    return original.apply(this, a);
  });

  const current = new WeakMap<object, string>(), recorded = new WeakMap<object, Set<string>>(), bundles = new WeakMap<object, Set<string>>();
  for (const type of ['GPURenderPassEncoder', 'GPURenderBundleEncoder']) {
    const proto = g[type]?.prototype, bundle = type === 'GPURenderBundleEncoder';
    wrap(proto, 'setPipeline', original => function (...a) { current.set(this, a[0].label); return original.apply(this, a); });
    for (const name of ['draw', 'drawIndexed', 'drawIndirect', 'drawIndexedIndirect']) {
      wrap(proto, name, original => function (...a) {
        const label = current.get(this);
        if (label !== undefined) {
          if (!bundle) drawn.add(label);
          else {
            let set = recorded.get(this);
            if (set === undefined) recorded.set(this, set = new Set());
            set.add(label);
          }
        }
        return original.apply(this, a);
      });
    }
  }
  wrap(g.GPURenderBundleEncoder?.prototype, 'finish', original => function (...a) {
    const out = original.apply(this, a);
    bundles.set(out, recorded.get(this) ?? new Set());
    return out;
  });
  wrap(g.GPURenderPassEncoder?.prototype, 'executeBundles', original => function (...a) {
    const list = [...a[0]];
    for (const b of list) for (const label of bundles.get(b) ?? []) drawn.add(label);
    return original.call(this, list);
  });

  const gl = g.WebGL2RenderingContext?.prototype, c = g.WebGL2RenderingContext;
  // Bytes a texel of a client format and type (OpenGL ES 3.0 tables 3.2 and 3.3): packed types hold a whole texel.
  const texel = (format: number, type: number): number => {
    if (type === c.UNSIGNED_INT_2_10_10_10_REV || type === c.UNSIGNED_INT_10F_11F_11F_REV || type === c.UNSIGNED_INT_24_8) return 4;
    const parts = format === c.RGBA || format === c.RGBA_INTEGER ? 4 : format === c.RGB || format === c.RGB_INTEGER ? 3
      : format === c.RG || format === c.RG_INTEGER ? 2 : 1;
    const bytes = type === c.FLOAT || type === c.UNSIGNED_INT || type === c.INT ? 4
      : type === c.HALF_FLOAT || type === c.UNSIGNED_SHORT || type === c.SHORT ? 2 : 1;
    return parts * bytes;
  };
  wrap(gl, 'bufferData', original => function (...a) {
    if (typeof a[1] !== 'number') add(a[4] !== undefined && a[4] > 0 ? a[4] * a[1].BYTES_PER_ELEMENT : a[1].byteLength);
    return original.apply(this, a);
  });
  wrap(gl, 'bufferSubData', original => function (...a) { add(sizeOf(a[2], a[3], a[4])); return original.apply(this, a); });
  // The region written, not the view it comes from: uploads pass a whole table and a source offset.
  const region = (name: string, make: (a: any[]) => number): void => wrap(gl, name, original => function (...a) {
    add(make(a));
    return original.apply(this, a);
  });
  const image = (source: any): number => (source?.width ?? 0) * (source?.height ?? 0) * 4;
  region('texSubImage2D', a => (a.length >= 9 ? a[4] * a[5] * texel(a[6], a[7]) : image(a[6])));
  region('texSubImage3D', a => (a.length >= 11 ? a[5] * a[6] * a[7] * texel(a[8], a[9]) : image(a.at(-1))));
  region('texImage2D', a => (a.length >= 9 ? (a[8] === null ? 0 : a[3] * a[4] * texel(a[6], a[7])) : image(a[5])));
  region('texImage3D', a => (a[9] === null || a[9] === undefined ? 0 : a[3] * a[4] * a[5] * texel(a[7], a[8])));
  region('compressedTexSubImage2D', a => (ArrayBuffer.isView(a[7]) ? a[9] ?? a[7].byteLength : a[7]));
  region('compressedTexSubImage3D', a => (ArrayBuffer.isView(a[9]) ? a[11] ?? a[9].byteLength : a[9]));
  const take = (): Uploads => {
    const out = { ...uploads };
    uploads.bytes = 0; uploads.calls = 0;
    return out;
  };
  return { take, drawn, compute };
}
