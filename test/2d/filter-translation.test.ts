import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEngine2D, createGroupLayer, filterGroup } from '../../src/2d/index.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from '../render/fakes.ts';

for (const backend of ['webgl2', 'webgpu'] as const) {
  test(backend + ' filter reuse follows the last rasterized image across edits and failures', async () => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu() : null;
    const fake = createFakeGl(), { gl } = fake;
    Object.assign(gl, { getContextAttributes: () => ({ alpha: true, antialias: false, premultipliedAlpha: true }) });
    try {
      const engine = await createEngine2D(gpu?.canvas ?? new FakeCanvas(gl, 32, 32).canvas, { backend, transparent: true });
      try {
        const layer = createGroupLayer(engine, { width: 32, height: 32 });
        const pixels = new Uint8Array(32 * 32 * 2);
        const map = engine.createTexture({ width: 32, height: 32, format: 'rg8', data: pixels });
        const texture = engine.createTexture({ width: 1, height: 1, data: Uint8Array.of(255, 40, 10, 124) });
        const a = layer.group.addSprite({ texture, x: 4, y: 7, width: 8, height: 6 });
        const b = layer.group.addSprite({ texture, x: 8, y: 7, width: 4, height: 8 });
        const external = engine.createScene(), camera = engine.createCamera({ x: 16, y: 16 });
        await Promise.all([layer.ready, external.ready]);
        const device = gpu?.device();
        let passes = 0;
        if (device) {
          const encode = device.createCommandEncoder.bind(device);
          device.createCommandEncoder = d => {
            const encoder = encode(d), begin = encoder.beginRenderPass.bind(encoder);
            encoder.beginRenderPass = d => { passes++; return begin(d); };
            return encoder;
          };
        }
        function update(expected: number) {
          passes = 0;
          fake.calls.length = 0;
          assert.equal(layer.update(), true);
          assert.equal(layer.update(), false);
          assert.equal(device ? passes : fake.named('drawArraysInstanced').length + fake.named('drawArrays').length, expected);
        }
        const filter = await filterGroup(engine, layer, [{ displacement: map, scale: [2, -4] }]);
        update(2);
        a.x += 3; b.x += 3; update(1);
        a.y -= 2; b.y -= 2; update(1);
        a.x++; update(2);
        b.alpha = .25; update(2);
        b.x += .25; a.x += .25; update(2);
        b.x -= .25; a.x -= .25; update(2);
        a.x = 0; update(2);
        a.x = 2; b.x += 2; update(2);
        a.x++; b.x++; update(1);
        engine.writeTexture(texture, Uint8Array.of(50, 90, 130, 200)); update(2);
        engine.writeTextureRegion(map, { x: 4, y: 4, width: 1, height: 2 },
          Uint8Array.of(8, 255, 0, 7, 0, 255), { offset: 1, bytesPerRow: 3 });
        update(1);
        engine.writeTextureRegion(map, { x: 0, y: 0, width: 1, height: 1 }, Uint8Array.of(3, 5)); update(2);
        if (!device) {
          const write = gl.texSubImage2D;
          gl.texSubImage2D = () => { throw Error('failed write'); };
          try { assert.throws(() => engine.writeTexture(map, pixels), /failed write/); }
          finally { gl.texSubImage2D = write; }
        }
        a.x++; b.x++; update(2);
        engine.writeTexture(map, pixels); update(2);
        a.x--; b.x--; update(1);
        layer.invalidate(); update(2);
        engine.render(external, camera, layer.texture); update(2);
        if (device) {
          const queue = device.queue, submit = queue.submit, write = queue.writeBuffer;
          engine.writeTexture(map, pixels.fill(255));
          queue.submit = () => { throw Error('failed submission'); };
          try { assert.throws(() => engine.render(external, camera, layer.texture), /failed submission/); }
          finally { queue.submit = submit; }
          update(2);
          a.x++; b.x++;
          queue.writeBuffer = (buffer, offset, data, start, size) => {
            if (offset === 16 && size === 2) throw Error('failed translation');
            write.call(queue, buffer, offset, data, start, size);
          };
          try { assert.throws(() => layer.update(), /failed translation/); }
          finally { queue.writeBuffer = write; }
          update(2);
          a.y++; b.y++; update(1);
        }
        filter.remove();
        const color = await filterGroup(engine, layer, [{ colorMatrix: [1,0,0,0,.2, 0,1,0,0,0, 0,0,1,0,0, 0,0,0,1,.5] }]);
        update(2);
        a.y++; b.y++; update(1);
        color.remove();
        engine.resizeRenderTarget(layer.texture, 64, 64);
        const scaled = await filterGroup(engine, layer, [{ colorMatrix: new Array(20).fill(.25) }]);
        update(2);
        a.y++; b.y++; update(2);
        scaled.remove();
        layer.remove();
      } finally { engine.destroy(); }
    } finally { gpu?.restore(); }
  });
}
