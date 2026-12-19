import { createEngine2D, type Backend } from '../../../src/2d/index.ts';
import { createGroupLayer } from '../../../src/2d/group-layer.ts';
import { filterGroup, type GroupFilter2D } from '../../../src/2d/group-filters.ts';
import { changedRows, field, height, items, matrix, width, type Mode } from './fixture.ts';

export async function zorza(canvas: HTMLCanvasElement, backend: Backend, errors: string[]) {
  const engine = await createEngine2D(canvas, { backend, transparent: true, onError: message => errors.push(message) });
  if (engine.backend !== backend || engine.stats.fallbackAdapter) throw Error('Wrong Zorza device');
  engine.resize(width, height, 1);
  const scene = engine.createScene({ spriteCapacity: 1, clearColor: [0,0,0,0] });
  const camera = engine.createCamera({ x: width / 2, y: height / 2 });
  const layer = createGroupLayer(engine, { width, height, spriteCapacity: items.length });
  const texture = engine.createTexture({ width: 1, height: 1, data: Uint8Array.of(255,255,255,255) });
  const map = engine.createTexture({ width, height, format: 'rg8', data: field(2) });
  const sprites = items.map(t => layer.group.addSprite({ texture, ...t }));
  scene.addSprite({ texture: layer.texture });
  await Promise.all([scene.ready, layer.ready]);
  let effect: Awaited<ReturnType<typeof filterGroup>> | undefined;
  return {
    async select(mode: Mode) {
      effect?.remove();
      const specs: GroupFilter2D[] = [];
      if (mode === 'blur' || mode === 'sequence') specs.push({ blur: 1 });
      if (mode === 'matrix' || mode === 'sequence') specs.push({ colorMatrix: matrix });
      if (mode === 'offset' || mode === 'sequence') specs.push({ displacement: map, scale: [8, 8] });
      effect = await filterGroup(engine, layer, specs);
    },
    targetBytes() { return engine.stats.targetBytes; },
    redrawMap(changed: boolean) {
      if (layer.update()) throw Error('Expected an unchanged layer');
      if (changed) engine.writeTexture(map, field(2, true));
      else engine.writeTextureRegion(map, { x: 0, y: 0, width, height: changedRows }, field(2).subarray(0, width * changedRows * 2));
      if (!layer.update() || layer.update()) throw Error('Map write must refresh exactly once');
      engine.render(scene, camera);
    },
    draw(phase: number) {
      for (let i = 0; i < sprites.length; i++) sprites[i].x = items[i].x + phase * 3;
      layer.update();
      engine.render(scene, camera);
    },
    close() {
      if (engine.stats.gpuErrors || engine.stats.lateCompiles) errors.push('GPU errors or late compiles');
      effect?.remove();
      engine.destroy();
    },
  };
}

export async function pixi(canvas: HTMLCanvasElement, backend: Backend) {
  const module = './pixi.min.mjs';
  const P = await import(module);
  if (P.VERSION !== '8.23.0') throw Error('PixiJS version mismatch');
  const renderer = backend === 'webgpu' ? new P.WebGPURenderer() : new P.WebGLRenderer();
  const context = backend === 'webgl2' ? canvas.getContext('webgl2', { alpha: true, antialias: false, premultipliedAlpha: true }) : undefined;
  await renderer.init({ canvas, context, width, height, resolution: 1, antialias: false, backgroundAlpha: 0 });
  const root = new P.Container(), group = root.addChild(new P.Container());
  const sprites = items.map(t => group.addChild(new P.Sprite({ texture: P.Texture.WHITE, ...t })));
  const map = new P.Sprite({ texture: new P.Texture({ source: new P.BufferImageSource({
    resource: field(4), width, height, format: 'rgba8unorm', scaleMode: 'nearest',
  }) }) });
  root.addChild(map);
  map.renderable = false;
  const blur = new P.BlurFilter({ strength: 1, quality: 1, kernelSize: 5, resolution: 1 });
  const color = new P.ColorMatrixFilter();
  color.matrix = matrix.slice();
  const offset = new P.DisplacementFilter({ sprite: map, scale: { x: 8, y: 8 } });
  group.filterArea = new P.Rectangle(0, 0, width, height);
  const frame = { container: root, clear: true, clearColor: [0,0,0,0] };
  return {
    async select(mode: Mode) {
      group.filters = mode === 'sequence' ? [blur, color, offset] : [mode === 'blur' ? blur : mode === 'offset' ? offset : color];
    },
    targetBytes() { return null; },
    redrawMap(changed: boolean) {
      map.texture.source.resource.set(field(4, changed));
      map.texture.source.update();
      renderer.render(frame);
    },
    draw(phase: number) {
      for (let i = 0; i < sprites.length; i++) sprites[i].x = items[i].x + phase * 3;
      renderer.render(frame);
    },
    close() {
      root.destroy({ children: true });
      renderer.destroy();
    },
  };
}
