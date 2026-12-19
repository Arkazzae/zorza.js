import { check, checks, fail, finishChecks, harness, readCanvas } from '../../../examples/lifecycle/harness.ts';
import { addCachedGroup, createEngine2D } from '../../../src/2d/index.ts';
import { glCount, gpuCounters, type Counts } from '../pixi-compare/counters.ts';

const width = 256, height = 128;
const red = new Uint8Array([255, 0, 0, 255]), blue = new Uint8Array([0, 0, 255, 255]);
const phases = ['first', 'reuse', 'child', 'texture'];

async function main(): Promise<void> {
  const backend = new URLSearchParams(location.search).get('backend');
  if (backend !== 'webgpu' && backend !== 'webgl2') throw new Error('Expected a backend');
  const module = './pixi.min.mjs';
  const P = await import(module);
  if (P.VERSION !== '8.23.0') throw new Error('Expected PixiJS 8.23.0');
  const sheet = document.querySelector('canvas')!.getContext('2d')!;
  const z = document.createElement('canvas'), p = document.createElement('canvas');
  const errors: string[] = [];
  const engine = await createEngine2D(z, { backend, transparent: true, onError: message => errors.push(message) });
  if (engine.backend !== backend || engine.stats.fallbackAdapter) throw new Error('Unexpected Zorza adapter');
  engine.resize(width, height);
  const scene = engine.createScene({ spriteCapacity: 1, lineCapacity: 0 });
  const camera = engine.createCamera({ x: width / 2, y: height / 2 });
  const texture = engine.createTexture({ width: 1, height: 1, data: red });
  const before = engine.stats.targetBytes;
  const panel = addCachedGroup(scene, { width, height, spriteCapacity: 128, lineCapacity: 0 });
  const layerBytes = engine.stats.targetBytes - before;
  const renderer = backend === 'webgpu' ? new P.WebGPURenderer() : new P.WebGLRenderer();
  await renderer.init({ canvas: p, width, height, resolution: 1, antialias: false, backgroundAlpha: 0 });
  const root = new P.Container(), group = root.addChild(new P.Container());
  const source = new P.BufferImageSource({ resource: red.slice(), width: 1, height: 1, format: 'rgba8unorm', scaleMode: 'nearest' });
  const atlas = new P.Texture({ source });
  const children = Array.from({ length: 128 }, (_, i) => {
    const pose = { x: i % 16 * 16, y: (i >> 4) * 16, width: 8, height: 8 };
    return { a: panel.group.addSprite({ texture, ...pose }), b: group.addChild(new P.Sprite({ texture: atlas, ...pose })) };
  });
  group.cacheAsTexture({ resolution: 1, antialias: false });
  await Promise.all([scene.ready, panel.ready]);
  const count = backend === 'webgpu' ? gpuCounters() : null;
  const work: Counts[] = [];
  Object.assign(harness.stats, { backend, version: P.VERSION, layerBytes, checks, errors, work });
  try {
    for (const [phase, name] of phases.entries()) {
      if (phase === 2) {
        children[17].a.x = children[17].b.x = 20;
        group.updateCacheTexture();
      }
      if (phase === 3) {
        engine.writeTexture(texture, blue);
        source.resource.set(blue);
        source.update();
        group.updateCacheTexture();
      }
      const draw = () => engine.render(scene, camera);
      work.push(count ? count(draw) : glCount(z.getContext('webgl2')!, draw));
      const a = readCanvas(z);
      sheet.drawImage(z, 0, phase * height);
      renderer.render(root);
      const b = readCanvas(p);
      sheet.drawImage(p, width, phase * height);
      let mismatch = 0, wrong = 0;
      for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        const pos = (y * width + x) * 4;
        const offset = phase >= 2 && (y >> 4) === 1 && (x >> 4) === 1 ? 4 : 0;
        const filled = (y & 15) < 8 && (x & 15) >= offset && (x & 15) < offset + 8;
        for (let c = 0; c < 4; c++) {
          if (a[pos + c] !== b[pos + c]) mismatch++;
          if (a[pos + c] !== (filled ? (phase === 3 ? blue : red)[c] : 0)) wrong++;
        }
      }
      check(name, mismatch === 0 && wrong === 0, { mismatch, wrong });
    }
    check('reuse skips offscreen draws', work[1].draws < work[0].draws && work[2].draws === work[0].draws
      && work[3].draws === work[0].draws, { first: work[0].draws, reuse: work[1].draws });
    const peak = engine.stats.targetBytes;
    panel.remove();
    check('layer released', layerBytes === width * height * 8 && peak - engine.stats.targetBytes === layerBytes, { peak, layerBytes });
    check('healthy', !engine.stats.lateCompiles && !engine.stats.gpuErrors && !errors.length, { errors: errors.join(' ') });
  } finally {
    engine.destroy();
    root.destroy({ children: true });
    atlas.destroy(true);
    renderer.destroy();
  }
}

main().then(() => {
  finishChecks();
  function tick(): void { harness.frame++; requestAnimationFrame(tick); }
  requestAnimationFrame(tick);
}).catch(error => fail(String(error?.stack ?? error)));
