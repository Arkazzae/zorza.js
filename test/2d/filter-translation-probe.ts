// Bundle this entry as filter-translation-probe.js next to filter-translation.html.
// Run tools/shot.ts in plain mode with --url-params backend=webgl2 or backend=webgpu.
import { check, checks, fail, finishChecks, harness, readCanvas } from '../../examples/lifecycle/harness.ts';
import { glCount, gpuCounters } from '../../bench/render2d/pixi-compare/counters.ts';
import { createEngine2D, createGroupLayer, filterGroup, type GroupFilter2D } from '../../src/2d/index.ts';
import { effectTargets } from '../../src/2d/group-layer-hook.ts';
import type { GlTextureRecord } from '../../src/2d/webgl2.ts';
import type { GpuTextureRecord } from '../../src/2d/webgpu.ts';

const width = 256, height = 128;
// The first two sprites reach the one-pixel margin on opposite edges. The others overlap.
const moves = [[4,2], [0,0], [1,1], [9,4], [12,8], [0,0], [4,2], [8,0], [0,6], [1,1], [4,2], [11,7], [0,1], [4,0], [1,1], [9,0]];

async function main() {
  const backend = new URLSearchParams(location.search).get('backend');
  if (backend !== 'webgl2' && backend !== 'webgpu') throw Error('Select a backend');
  const canvas = document.querySelector('canvas')!;
  const engine = await createEngine2D(canvas, { backend, transparent: true });
  const { base, textures } = effectTargets.get(engine)!;
  const gl = 'record' in base ? base.record.gl : undefined;
  const device = 'gpu' in base ? base.gpu.device : undefined;
  const copy = device?.createBuffer({ size: width * height * 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  const count = gl ? (draw: () => void) => glCount(gl, draw) : gpuCounters();
  try {
    engine.resize(width, height);
    const camera = engine.createCamera({ x: width / 2, y: height / 2 });
    const scene = engine.createScene({ clearColor: [0,0,0,0] });
    const texture = engine.createTexture({ width: 1, height: 1, data: Uint8Array.of(177,235,191,229) });
    const data = Uint8Array.from({ length: width * height * 2 }, (_, i) => ((i >> (i % 2 ? 10 : 4)) & 1) * 255);
    const map = engine.createTexture({ format: 'rg8', width, height, data });
    const layers = [0, 1].map(() => createGroupLayer(engine, { width, height }));
    const groups = layers.map(layer => Array.from({ length: 34 }, (_, i) => layer.group.addSprite({
      texture, width: i < 2 ? 3 : 37, height: i < 2 ? 3 : 24, alpha: (i + 1) / 35, tint: (i * 8675309 + 50123) % 16777216,
    })));
    const display = scene.addSprite({ texture: layers[0].texture });
    await Promise.all([scene.ready, ...layers.map(layer => layer.ready)]);

    async function read(index: number) {
      const layer = layers[index];
      if (index) layer.invalidate();
      const { draws } = count(() => { if (!layer.update()) throw Error('Stale layer'); });
      if (layer.update()) throw Error('Unchanged layer redrew');
      const target = textures.get(layer.texture)!;
      const straight = new Uint8Array(width * height * 4);
      if (gl) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, (target as GlTextureRecord).framebuffer);
        gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, straight);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      } else {
        const encoder = device!.createCommandEncoder();
        encoder.copyTextureToBuffer({ texture: (target as GpuTextureRecord).texture },
          { buffer: copy!, bytesPerRow: width * 4 }, [width, height]);
        device!.queue.submit([encoder.finish()]);
        await copy!.mapAsync(GPUMapMode.READ);
        straight.set(new Uint8Array(copy!.getMappedRange()));
        copy!.unmap();
      }
      display.texture = layer.texture;
      engine.render(scene, camera);
      return { draws, straight, presented: readCanvas(canvas) };
    }

    const filters: Record<string, GroupFilter2D> = {
      offset: { displacement: map, scale: [8, -8] },
      // Positive alpha bias gives the transparent border a visible output.
      matrix: { colorMatrix: [.7,.1,.25,.3,.05, .4,.7,-.05,-.2,.15, 0,.4,.5,.5,0, .05,.05,-.05,.8,.05] },
    };
    for (const [mode, spec] of Object.entries(filters)) {
      const effects = await Promise.all(layers.map(l => filterGroup(engine, l, [spec])));
      for (const [k, [dx, dy]] of moves.entries()) {
        for (const group of groups) for (const [i, sprite] of group.entries()) {
          sprite.x = (i === 0 ? 1 : i === 1 ? 240 : 3 + (i - 2) % 8 * 28) + dx;
          sprite.y = (i === 0 ? 1 : i === 1 ? 116 : 5 + Math.floor((i - 2) / 8) * 24) + dy;
          if (k === 6 && i === 5) sprite.alpha = mode === 'matrix' ? .781 : .321;
          if (k === 8 && i === 4) sprite.tint = mode === 'matrix' ? 0x711258 : 0xff91b7;
          if (k === 11 && !i) sprite.x = 0;
        }
        if (k === 5 || k === 13) engine.writeTextureRegion(map, { x: 10, y: 12, width: 12, height: 14 },
          new Uint8Array(12 * 14 * 2).fill(k === 5 ? 0 : 127));
        if (k === 9) engine.writeTexture(texture, Uint8Array.of(211,153,227, mode === 'matrix' ? 123 : 181));
        if (k === 14) engine.writeTexture(map, data);
        const actual = await read(0), fresh = await read(1);
        const straight = actual.straight.findIndex((v, i) => v !== fresh.straight[i]);
        const presented = actual.presented.findIndex((v, i) => v !== fresh.presented[i]);
        const partial = actual.straight.some((v, i) => i % 4 === 3 && v > 0 && v < 255);
        const border = mode !== 'matrix' || actual.straight.every((v, i) => {
          if (i % 4 !== 3) return true;
          const x = (i >> 2) % width, y = Math.floor((i >> 2) / width);
          return (x > 0 && x < width - 1 && y > 0 && y < height - 1) || v > 0;
        });
        const expected = [0,6,8,9,11,12].includes(k) || (mode === 'offset' && [13,14].includes(k)) ? 2 : 1;
        check(mode + ' phase ' + k, partial && border && straight < 0 && presented < 0 && actual.draws === expected && fresh.draws === 2,
          { straight, presented, partial, border, expected, actual: actual.draws, fresh: fresh.draws });
      }
      for (const effect of effects) effect.remove();
    }
    await device?.queue.onSubmittedWorkDone();
    const clean = !gl || gl.getError() === gl.NO_ERROR;
    check('device', engine.backend === backend && clean && !engine.stats.gpuErrors && !engine.stats.lateCompiles, { backend, clean });
  } finally { copy?.destroy(); engine.destroy(); }
}

main().then(() => {
  harness.stats.checks = checks;
  finishChecks();
  function tick() { harness.frame++; requestAnimationFrame(tick); }
  tick();
}).catch(error => fail(String(error?.stack ?? error)));
