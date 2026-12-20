import { fail } from '../core/assert.ts';
import type { Engine2D } from './engine.ts';
import { effectTargets } from './group-layer-hook.ts';
import { filterChanged, type GroupLayer2D } from './group-layer.ts';
import type { DrawScene, Texture2D, TextureRecord } from './scene.ts';
import { QUAD_FLOATS } from './quad-layout.ts';
import type { Layer } from './target-layer.ts';

export type GroupFilter2D =
  | { blur: number }
  | { colorMatrix: readonly number[] }
  | { displacement: Texture2D; scale: readonly [number, number] };

export interface Step {
  kind: 'blur' | 'matrix' | 'offset';
  data: Float32Array<ArrayBuffer>;
  map?: TextureRecord;
  revision?: number;
}

export function steps(filters: readonly GroupFilter2D[], textures: ReadonlyMap<Texture2D, TextureRecord>, target: TextureRecord): Step[] {
  const count = Array.isArray(filters) ? filters.length : 0;
  if (!count) fail('2D filters require a nonempty list');
  const list: Step[] = [];
  const fields: Texture2D[] = [];
  for (let index = 0; index < count; index++) {
    const f = filters[index];
    if (!f || typeof f !== 'object') fail('2D filter requires an object');
    const data = new Float32Array(20);
    if ('blur' in f) {
      const spacing = f.blur;
      if (!Number.isInteger(spacing) || spacing < 1 || spacing > 64) fail('2D blur spacing must be an integer from 1 to 64');
      data[0] = spacing;
      list.push({ kind: 'blur', data });
      const vertical = new Float32Array(20);
      vertical[1] = spacing;
      list.push({ kind: 'blur', data: vertical });
    } else if ('colorMatrix' in f) {
      const m = f.colorMatrix;
      if (!Array.isArray(m) || m.length !== 20) fail('2D color matrix requires four rows of five numbers');
      for (let i = 0; i < 20; i++) {
        const col = i % 5, row = Math.floor(i / 5), value = m[i];
        if (!Number.isFinite(value) || !Number.isFinite(Math.fround(value))) fail('2D color matrix requires finite values');
        data[col === 4 ? 16 + row : 4 * col + row] = value;
      }
      list.push({ kind: 'matrix', data });
    } else {
      fields.push(f.displacement);
      const scale = f.scale, x = scale?.[0], y = scale?.[1];
      if (!Array.isArray(scale) || scale.length !== 2 || !Number.isFinite(x) || !Number.isFinite(y) ||
          !Number.isFinite(Math.fround(x)) || !Number.isFinite(Math.fround(y))) fail('2D displacement requires two finite scales');
      // The layer size stays fixed. Include the texel extent in the same vector
      // as the offset, preserving division order for non-power-of-two images.
      data[0] = x; data[1] = y; data[2] = target.width; data[3] = target.height;
      list.push({ kind: 'offset', data });
    }
  }
  // A later accessor can destroy a previously supplied image. Resolve the
  // handles only after the last user value has been read.
  let index = 0;
  for (const step of list) if (step.kind === 'offset') {
    const map = textures.get(fields[index++]);
    if (!map || map === target || map.renderTarget || map.format !== 'rg8' || map.width !== target.width || map.height !== target.height) {
      fail('2D displacement requires an rg8 image the size of the layer');
    }
    step.map = map;
    step.revision = map.revision;
  }
  return list;
}

export interface FilterPass {
  draw(encoder?: GPUCommandEncoder): void;
  release(): void;
}

const active = new WeakSet<TextureRecord>();

/** Attach before the first group update. Keep the target size fixed and remove filters before removing the layer. */
export async function filterGroup(engine: Engine2D, group: GroupLayer2D, filters: readonly GroupFilter2D[]) {
  const host = effectTargets.get(engine) ?? fail('2D filters require transparent: true');
  host.checkOpen();
  const { textures } = host, texture = group.texture;
  const target = textures.get(texture);
  if (!target?.layer || active.has(target)) fail('2D filters need a free transparent layer');
  const original = target.layer, list = steps(filters, textures, target);
  // User accessors may change the array or start another preparation.
  checkLayer();
  if (active.has(target)) fail('2D filters need a free transparent layer');
  const singleFilter = list.length === 1 || (list.length === 2 && list[0].kind === 'blur');
  // WebGPU submits the source and all filter passes together. A failed
  // recording leaves the previous target intact. GL writes immediately, so
  // keep its published image separate until the last pass.
  const atomic = 'gpu' in host.base;
  const buffer = !atomic && list.length > 1 ? host.create(target.width, target.height) : null;
  const a = buffer ? textures.get(buffer)! : target, b = original.scratch;
  const source = atomic && list.length % 2 === 0 ? target : b;
  const passes: FilterPass[] = [];
  const offsets = list.filter(step => step.map);
  function changed() {
    for (let i = 0; i < offsets.length; i++) {
      const step = offsets[i];
      if (step.revision !== step.map!.revision) return true;
    }
    return false;
  }
  let released = false;
  active.add(target);
  for (const step of offsets) step.map!.users++;
  function release() {
    if (released) return;
    released = true;
    active.delete(target!);
    if (group.group[filterChanged] === changed) group.group[filterChanged] = undefined;
    for (const step of offsets) step.map!.users--;
    if (!host.base.mem.released) {
      for (const pass of passes) pass.release();
      if (buffer) engine.destroyTexture(buffer);
    }
  }
  function checkLayer() {
    host.checkOpen();
    if (textures.get(texture) !== target || target!.layer !== original) fail('2D filter layer changed during preparation');
  }
  try {
    const base = host.base;
    // The engine or its layer can disappear while loading the module or compiling a pass.
    const gpu = 'gpu' in base ? await import('./group-filters-webgpu.ts') : undefined;
    const gl = gpu ? undefined : await import('./group-filters-gl.ts');
    checkLayer();
    let input = source;
    for (const step of list) {
      // The final vector carries the source translation. Displacement already
      // has spare vectors, a colour matrix uses all five for coefficients.
      if (step.kind === 'matrix') {
        const data = new Float32Array(24);
        data.set(step.data);
        step.data = data;
      }
      const last = passes.length === list.length - 1;
      const output = last ? target : input === a ? b : a;
      const pass = 'gpu' in base
        ? await gpu!.prepare(base, step, input, output, last)
        : await gl!.prepare(base, step, input, output, last);
      passes.push(pass);
      checkLayer();
      input = output;
    }
    const layer: Layer = {
      motion: list.length === 1 ? translation(list[0], source) : undefined,
      scratch: source, useScratch: original.useScratch,
      extraPasses: passes.length - 1, singleFilter,
      resolve(_, _destination, encoder) {
        for (let i = 0; i < passes.length; i++) passes[i].draw(encoder);
      },
      committed() {
        for (let i = 0; i < offsets.length; i++) offsets[i].revision = offsets[i].map!.revision;
      },
      release() { release(); original.release(); },
    };
    // Drop cached slot bits before installing the new reader. After removal
    // the original layer can opt back in on its next successful resolve.
    original.useScratch(target, false);
    if (offsets.length) group.group[filterChanged] = changed;
    target.layer = layer; group.invalidate();
    return {
      passes: passes.length,
      remove() {
        if (released) return;
        if (target.layer !== layer) fail('Remove the outer layer effect first');
        target.layer = original; group.invalidate();
        release();
      },
    };
  } catch (error) {
    release();
    throw error;
  }
}

/** A single filter leaves its input intact. A clear border before and after the
 * move keeps clamp-to-edge identical. Power-of-two dimensions, binary RG8
 * and even scales keep displaced samples exactly on texel centres. */
function translation(step: Step, { width, height }: TextureRecord): Layer['motion'] {
  const values = step.data;
  if ((width & (width - 1)) || (height & (height - 1)) || step.kind === 'blur') return;
  if (step.map && (values[0] % 2 || values[1] % 2 || Math.abs(values[0]) > 65536 || Math.abs(values[1]) > 65536)) return;
  const shift = step.kind === 'matrix' ? 20 : 4;
  let previous: Float32Array | undefined, image: TextureRecord | undefined, version: number | undefined, count = 0;
  let pending = false;
  return {
    valid: false,
    prepare<R extends TextureRecord, B>(scene: DrawScene<R, B>) {
      const t = scene.batchTexture[0];
      if (scene.view[2] !== width || scene.view[3] !== height || (step.map && !step.map.binary) ||
          !scene.visible || scene.batchCount !== 1 || !t || t.width !== 1 || t.height !== 1 ||
          t.renderTarget || scene.features || scene.shapeStream || scene.emissionBuffer || scene.batchEffect?.[0] || scene.batchBlend?.[0]) return false;
      const q = scene.upload, end = scene.visible * QUAD_FLOATS;
      for (let i = 0; i < end; i += QUAD_FLOATS) {
        const x = q[i], y = q[i + 1], w = q[i + 2], h = q[i + 5];
        if (!Number.isInteger(x) || !Number.isInteger(y) || !Number.isInteger(w) || !Number.isInteger(h) ||
            q[i + 3] !== 0 || q[i + 4] !== 0 || x < 1 || y < 1 || w < 1 || h < 1 || x + w >= width || y + h >= height) return false;
      }
      if (this.valid && previous && t === image && t.revision === version && end === count) {
        const dx = q[0] - previous[0], dy = q[1] - previous[1];
        let i = 0;
        for (; i < end; i += QUAD_FLOATS) {
          if (q[i] - previous[i] !== dx || q[i + 1] - previous[i + 1] !== dy) break;
          let j = 2;
          while (j < QUAD_FLOATS && previous[i + j] === q[i + j]) j++;
          if (j < QUAD_FLOATS) break;
        }
        if (i === end) {
          values[shift] = dx; values[shift + 1] = dy;
          pending = true;
          return true;
        }
      }
      // A partial upload updates the live vertex buffer even when no quad
      // pass is needed. Compare against the last rasterized image instead.
      if (!previous || previous.length < end) previous = new Float32Array(end);
      for (let i = 0; i < end; i++) previous[i] = q[i];
      count = end;
      image = t;
      version = t.revision;
      return true;
    },
    // A render from outside group.update also writes the scratch image.
    take() {
      this.valid = false;
      if (pending) {
        pending = false;
        return true;
      }
      values[shift] = values[shift + 1] = 0;
      return false;
    },
  };
}
