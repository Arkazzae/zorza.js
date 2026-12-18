import { createColorMap, createEngine2D, type BackendPreference, type ColorMapOptions2D, type Pixels2D, type TextureFormat2D } from '../../src/2d/index.ts';
import { timeData } from './timing.ts';
import { check, finishChecks, harness } from '../lifecycle/harness.ts';

const canvas = document.querySelector('canvas')!;
const params = new URLSearchParams(location.search);
const backend = (params.get('backend') ?? 'webgpu') as BackendPreference;
const width = 8, height = 2;
const paletteWords = new Uint8Array([
  255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 225, 225, 225, 255,
  255, 255, 0, 255, 255, 0, 255, 255, 0, 80, 110, 255, 0, 0, 0, 255,
]);

async function main(): Promise<void> {
  const timing = params.get('timings');
  if (timing) {
    harness.stats.dataTiming = await timeData(canvas, backend, timing, Number(params.get('width') ?? 448), params.get('gpu') === '1');
    finishChecks();
    requestAnimationFrame(tick);
    return;
  }
  const engine = await createEngine2D(canvas, { backend, renderTargets: true, onError: message => { throw new Error(message); } });
  engine.resize(width, height);
  check('requested backend and all format capabilities', engine.backend === backend && Object.values(engine.textureFormats).every(Boolean), { backend });
  const colorMaps: TextureFormat2D[] = ['r8', 'rg8', 'r16uint', 'r32float'];
  const scene = engine.createScene({ lineCapacity: 0, spriteCapacity: 1, colorMaps });
  const camera = engine.createCamera({ x: width / 2, y: height / 2 });
  const palette = engine.createTexture({ width: 4, height: 2, data: paletteWords });
  const emissionPalette = engine.createTexture({ width: 4, height: 2, format: 'r8', data: new Uint8Array([0, 0, 0, 0, 0, 0, 128, 0]) });
  const brighter = engine.createScene({ lineCapacity: 0, spriteCapacity: 1, emission: true, colorMaps: ['rg8'] });
  await Promise.all([scene.ready, brighter.ready]);
  const sameSize = { width, height };
  const maxDiffs: Record<string, number> = {};
  async function fixture(
    format: TextureFormat2D, input: Pixels2D, patch: readonly number[], elements: number,
    options: ColorMapOptions2D, reference: (n: number, m: number) => number,
  ) {
    const start = engine.stats.textureBytes;
    const texture = engine.createTexture({ width, height, format, data: input });
    check(`${format}: format is recorded and bytes match`, texture.format === format &&
      engine.stats.textureBytes - start === input.length * input.BYTES_PER_ELEMENT, { bytes: engine.stats.textureBytes - start });
    let rejected = false;
    try { scene.addSprite({ texture }); } catch { rejected = true; }
    check(`${format}: data texture needs a colour map`, rejected, {});
    const map = createColorMap(options);
    const marker = scene.addSprite({ texture, colorMap: map });
    const checkPixels = async (label: string, expected: Pixels2D): Promise<Uint8Array> => {
      const got = await engine.capture(scene, camera, sameSize);
      let max = 0;
      for (let i = 0; i < width * height; i++) {
        const entry = reference(expected[i * elements], expected[i * elements + 1]);
        for (let c = 0; c < 4; c++) max = Math.max(max, Math.abs(got[i * 4 + c] - paletteWords[4 * entry + c]));
      }
      maxDiffs[format] = Math.max(maxDiffs[format] ?? 0, max);
      check(`${format}: ${label}`, max === 0, { max });
      return got;
    };
    await checkPixels('initial upload maps every texel', input);
    // Distinct bytes ensure that a no-op write cannot pass using the creation upload.
    const expected = input.slice().reverse();
    engine.writeTexture(texture, expected);
    await checkPixels('whole rewrite maps every texel', expected);
    const offset = 2, stride = 2 * elements + 1;
    const typed = input.constructor as new (n: number) => Pixels2D;
    const padded = new typed(1 + offset + stride * 2).subarray(1);
    padded.set(patch.slice(0, elements), offset);
    padded.set(patch.slice(elements), offset + stride);
    const bpe = padded.BYTES_PER_ELEMENT;
    const region = { x: width - 1, y: 0, width: 1, height: 2 };
    const layout = { offset: offset * bpe, bytesPerRow: stride * bpe };
    if (bpe > 1) {
      let rejects = 0;
      for (const invalid of [{ ...layout, offset: layout.offset + 1 }, { ...layout, bytesPerRow: layout.bytesPerRow + 1 }]) {
        try { engine.writeTextureRegion(texture, region, padded, invalid); } catch { rejects++; }
      }
      check(`${format}: rejects misaligned byte offset and row stride`, rejects === 2, { rejects });
    }
    engine.writeTextureRegion(texture, region, padded, layout);
    expected.set(patch.slice(0, elements), (width - 1) * elements);
    expected.set(patch.slice(elements), (width * height - 1) * elements);
    const got = await checkPixels('strided bottom-right upload maps every texel', expected);
    if (format === 'rg8') {
      const swapped = engine.createTexture({ width: 4, height: 2, data: new Uint8Array(32).fill(255) });
      marker.colorMap = createColorMap({ mode: 'index', palette: swapped });
      const alternate = await engine.capture(scene, camera, sameSize);
      check('palette swap changes the existing sprite without rewriting its source', alternate.every(v => v === 255), {});
      let referenced = false;
      try { engine.destroyTexture(swapped); } catch { referenced = true; }
      check('a referenced palette cannot be destroyed', referenced, {});
      marker.colorMap = map;
      engine.destroyTexture(swapped);
      brighter.addSprite({ texture, colorMap: createColorMap({ ...options, emissionPalette }), emission: 1 });
      const values = await engine.capture(brighter, camera, sameSize);
      const at = (width - 1) * 4;
      const brighten = (code: number) => Math.round((((code / 255 + 0.055) / 1.055) ** 2.4 * (1 + 128 / 255)) ** (1 / 2.4) * 1.055 * 255 - 0.055 * 255);
      check('emission palette is sampled from the same entry', Math.abs(values[at + 1] - brighten(80)) <= 1 &&
        Math.abs(values[at + 2] - brighten(110)) <= 1 && values[0] === got[0], { green: values[at + 1], blue: values[at + 2] });
      brighter.destroy();
    }
    marker.remove();
    engine.destroyTexture(texture);
  }
  const bytes = [0, 1, 2, 3, 5, 255, 1, 8, 3, 1, 2, 3, 0, 1, 2, 8];
  await fixture('r8', new Uint8Array(bytes), [2, 0], 1, { mode: 'index', palette }, n => Math.min(n, 3));
  const pairs = bytes.flatMap((n, i) => [n, i % 2]);
  await fixture('rg8', new Uint8Array(pairs), [2, 1, 3, 0], 2, { mode: 'index', palette },
    (n, m) => Math.min(n, 3) + Math.min(m, 1) * 4);
  await fixture('r16uint', new Uint16Array(bytes.map(n => n === 255 ? 65535 : n)), [4, 7], 1, { mode: 'index', palette }, n => Math.min(n, 7));
  const floats = [-Infinity, NaN, -0.5, 0, 1 / 3, 0.5, 2 / 3, 1, 1.5, Infinity, 0, 1, 1 / 3, 2 / 3, 0.89, 0.92];
  await fixture('r32float', new Float32Array(floats), [0, 1 / 3], 1, { mode: 'range', palette, min: 0, max: 1, row: 1 },
    n => 4 + (!(n > 0) ? 0 : Math.round(Math.min(n, 1) * 3)));
  const scalar = engine.createTexture({ width: 1, height: 1, format: 'r32float', data: new Float32Array([0.5]) });
  const heat = createColorMap({ mode: 'range', palette, min: 0, max: 1, filter: 'linear' });
  scene.addSprite({ texture: scalar, width, height, colorMap: heat });
  const linear = await engine.capture(scene, camera, sameSize);
  check('linear only blends the two adjacent palette texels in linear light',
    linear[0] === 0 && Math.abs(linear[1] - 188) <= 1 && Math.abs(linear[2] - 188) <= 1,
    { r: linear[0], g: linear[1], b: linear[2] });
  // The same texel at the bottom of a new range reads the first palette entry, written in place.
  heat.setRange(0.5, 1.5);
  const shifted = await engine.capture(scene, camera, sameSize);
  check('a range change reaches the existing sprite', shifted[0] === 255 && shifted[1] === 0 && shifted[2] === 0,
    { r: shifted[0], g: shifted[1], b: shifted[2] });
  check('no GPU errors or late compiles', engine.stats.gpuErrors === 0 && engine.stats.lateCompiles === 0, { errors: engine.stats.gpuErrors });
  harness.stats.backend = engine.backend;
  harness.stats.maxDiffs = JSON.stringify(maxDiffs);
  const gl = backend === 'webgl2' ? canvas.getContext('webgl2') : null;
  const rendererInfo = gl?.getExtension('WEBGL_debug_renderer_info');
  if (gl && rendererInfo) harness.stats.glRenderer = String(gl.getParameter(rendererInfo.UNMASKED_RENDERER_WEBGL));
  engine.destroy();
  finishChecks();
  requestAnimationFrame(tick);
}
function tick(): void {
  harness.frame++;
  requestAnimationFrame(tick);
}
main().catch(error => { harness.error = String(error); });
