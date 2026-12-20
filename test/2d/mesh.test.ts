import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEngine2D, createMesh, createMeshGrid, createShapes, projectQuad, updatePathMesh, updateRope } from '../../src/2d/index.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from '../render/fakes.ts';

const triangle = () => ({ positions: new Float32Array([0, 0, 40, 0, 0, 40]), indices: new Uint32Array([0, 1, 2]) });

test('a path edit cannot borrow vertices from a previous, larger mesh', () => {
  const mesh = createMesh({
    positions: new Float32Array([0, 0, 40, 0, 40, 40, 0, 40]), indices: new Uint32Array([0, 1, 2, 0, 2, 3]),
  });
  const state = () => [mesh.indexCount, mesh.positions.slice(), mesh.colors.slice(), mesh.indices.slice()];
  const initial = state();
  const data = { ...triangle(), colors: new Float32Array(12) };
  for (const bad of [
    { ...data, indices: new Uint32Array([0, 1, 3]) },
    { ...data, indices: new Uint32Array([0, 1]) },
    { ...data, colors: new Float32Array(8) },
    { ...data, colors: new Float32Array(12).fill(NaN) },
    { ...data, positions: new Float32Array(6).fill(Infinity) },
  ]) {
    assert.throws(() => updatePathMesh(mesh, bad));
    assert.deepEqual(state(), initial);
  }
  updatePathMesh(mesh, data);
  assert.equal(mesh.indexCount, 3);
  assert.deepEqual(mesh.positions.slice(0, 6), data.positions);
});

test('indexed mesh validates streams, bounds and triangle prefixes', () => {
  assert.throws(() => createMesh({ ...triangle(), uvs: new Float32Array(2) }), /pairs/);
  const m = createMesh(triangle());
  assert.throws(() => { m.indexCount = 1; }, /count/);
  m.indices[2] = 3;
  assert.throws(() => m.changed('indices'), /index/);
  m.positions[0] = NaN;
  assert.throws(() => m.changed('positions'), /vertex/);
});

test('mesh validation covers every float including the last pair of an odd vertex count', () => {
  const mesh = createMesh(triangle());
  const max = 3.4028234663852886e38;
  for (const field of ['positions', 'uvs', 'colors'] as const) {
    const data = mesh[field];
    data.fill(max);
    mesh.changed(field);
    for (let i = 0; i < data.length; i++) {
      for (const invalid of [NaN, Infinity, -Infinity]) {
        data[i] = invalid;
        assert.throws(() => mesh.changed(field), /invalid vertex/);
        assert.throws(() => mesh.changed(), /invalid vertex/);
      }
      data[i] = -max;
    }
    mesh.changed();
    data[0] = Infinity;
    data[1] = -Infinity;
    assert.throws(() => mesh.changed(field), /invalid vertex/);
    data.fill(0);
  }
});

for (const backend of ['webgl2', 'webgpu'] as const) {
  test(backend + ' uploads only changed mesh streams, keeps texture ownership and releases resources', async () => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu({ timestamps: false }) : null;
    const gl = gpu ? null : createFakeGl();
    const engine = await createEngine2D(gpu?.canvas ?? new FakeCanvas(gl!.gl, 128, 96).canvas, { backend });
    try {
      engine.resize(128, 96);
      const texture = engine.createTexture({ width: 4, height: 4 });
      const mesh = createMesh({ ...triangle(), texture }), camera = engine.createCamera();
      const shapes = createShapes({ capacity: 1 });
      const scene = engine.createScene({ shapes: [shapes, mesh] });
      await scene.ready;
      assert.throws(() => engine.destroyTexture(texture), /referenced/);
      assert.throws(() => engine.createScene({ shapes: [mesh] }), /distinct/);
      const frame = (bytes: number) => {
        engine.render(scene, camera);
        assert.equal(engine.stats.instanceUploadBytes, bytes);
      };
      frame(108);
      frame(0);
      mesh.positions[0] = 1;
      mesh.changed('positions');
      frame(24);
      mesh.uvs[1] = 0.5;
      mesh.changed('uvs');
      mesh.changed('uvs');
      frame(24);
      assert.equal(mesh.uploadWrites, 6);
      assert.equal(mesh.uploadBytes, 156);
      mesh.clear();
      frame(0);
      assert.equal(engine.stats.drawCalls, 0);
      mesh.indexCount = 3;
      frame(0);
      assert.equal(engine.stats.drawCalls, 1);
      scene.destroy();
      assert.throws(() => mesh.changed(), /destroyed/);
      engine.destroyTexture(texture);
      assert.throws(() => engine.createScene({ shapes: [createMesh({ ...triangle(), texture })] }), /texture/);
    } finally {
      engine.destroy();
      gpu?.restore();
    }
    assert.equal((gpu ?? gl!).live.size, 0);
  });
}

test('grid, rope and perspective edits preserve independent UVs and triangle topology', () => {
  const mesh = createMeshGrid({ width: 10, height: 20 }, 3, 2);
  assert.deepEqual([...mesh.indices], [0, 1, 3, 1, 4, 3, 1, 2, 4, 2, 5, 4]);
  mesh.uvs[0] = 0.25;
  updateRope(mesh, [{ x: 0, y: 1 }, { x: 1, y: 1 }, { x: 2, y: 1 }], 2);
  assert.deepEqual([...mesh.positions], [0, 0, 1, 0, 2, 0, 0, 2, 1, 2, 2, 2]);
  projectQuad(mesh, 3, [1, 0, 3, 0, 4, 2, 0, 2]);
  assert.deepEqual([...mesh.positions], [1, 0, 2, 0, 3, 0, 0, 2, 2, 2, 4, 2]);
  assert.equal(mesh.uvs[0], 0.25);
  assert.throws(() => projectQuad(mesh, 3, [0, 0, 0, 0, 0, 0, 0, 0]), /convex/);
});

for (const backend of ['webgl2', 'webgpu'] as const) {
  test(backend + ' mesh-only scene reuses buffers and drops them before engine teardown', async () => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu({ timestamps: false }) : null;
    const gl = gpu ? null : createFakeGl();
    const engine = await createEngine2D(gpu?.canvas ?? new FakeCanvas(gl!.gl, 128, 96).canvas, { backend });
    try {
      engine.resize(128, 96);
      const baseline = engine.stats.bufferBytes;
      for (let i = 0; i < 2; i++) {
        const mesh = createMesh(triangle());
        const scene = engine.createScene({ spriteCapacity: 0, lineCapacity: 0, shapes: [mesh] });
        await scene.ready;
        const camera = engine.createCamera();
        engine.render(scene, camera);
        assert.equal(engine.stats.drawCalls, 1);
        mesh.colors[0] = 0.5;
        mesh.changed('colors');
        mesh.indices.reverse();
        mesh.changed('indices');
        engine.render(scene, camera);
        assert.equal(engine.stats.instanceUploadBytes, 60);
        scene.destroy();
        assert.equal(engine.stats.bufferBytes, baseline);
      }
    } finally {
      engine.destroy();
      gpu?.restore();
    }
    assert.equal((gpu ?? gl!).live.size, 0);
  });
}

for (const direct of [true, false]) {
  test('WebGL indexed meshes with ' + (direct ? 'direct sRGB' : 'fallback presentation'), async () => {
    const fake = createFakeGl(), { gl } = fake;
    const canvas = new FakeCanvas(gl, 128, 96).canvas;
    const ext = Object.assign(gl, {
      drawingBufferFormat: gl.RGBA8 as GLenum,
      getContextAttributes: () => ({ alpha: direct, antialias: false, premultipliedAlpha: true }),
      drawingBufferStorage(format: GLenum) { ext.drawingBufferFormat = format; },
    });
    const engine = await createEngine2D(canvas, { backend: 'webgl2', renderTargets: true });
    try {
      const target = engine.createRenderTarget(16, 16);
      const mesh = createMesh({ ...triangle(), texture: target });
      const scene = engine.createScene({ shapes: [mesh] });
      const camera = engine.createCamera();
      await scene.ready;
      assert.throws(() => engine.render(scene, camera, target), /destination/);
      for (const [width, height] of [[128, 96], [240, 160]]) {
        engine.resize(width, height, 1);
        engine.render(scene, camera);
        assert.equal(ext.drawingBufferFormat, direct ? gl.SRGB8_ALPHA8 : gl.RGBA8);
        assert.equal(engine.stats.passCount, direct ? 1 : 2);
        assert.equal(engine.stats.targetBytes, 16 * 16 * 4 + (direct ? 0 : width * height * 4));
      }
      assert.equal(fake.named('drawElements').length, 2);
      assert.equal(fake.named('drawArrays').length, direct ? 0 : 2);
      assert.equal(mesh.uploadWrites, 4);
    } finally { engine.destroy(); }
    assert.equal(fake.live.size, 0);
    assert.deepEqual(fake.misuse, []);
  });
}

test('WebGL meshes share a color-only program and bind textures only for painted UVs', async () => {
  const fake = createFakeGl();
  const engine = await createEngine2D(new FakeCanvas(fake.gl, 128, 96).canvas, { backend: 'webgl2' });
  try {
    const texture = engine.createTexture({ width: 2, height: 2 });
    const scene = engine.createScene({ shapes: [
      createMesh(triangle()), createMesh({ ...triangle(), texture }), createMesh(triangle()),
    ] });
    await scene.ready;
    const camera = engine.createCamera();
    for (let i = 0; i < 2; i++) {
      fake.calls.length = 0;
      engine.render(scene, camera);
      const bindings: number[] = [], programs: unknown[] = [];
      let bound = 0, program: unknown;
      for (const [name, value] of fake.calls) {
        if (name === 'useProgram') program = value;
        if (name === 'bindTexture') bound++;
        if (name === 'drawElements') {
          bindings.push(bound);
          programs.push(program);
          bound = 0;
        }
      }
      assert.deepEqual(bindings, [0, 1, 0]);
      assert.ok(programs[0] && programs[1]);
      assert.equal(programs[0], programs[2]);
      assert.notEqual(programs[0], programs[1]);
      assert.equal(fake.named('linkProgram').length, 0);
    }
  } finally { engine.destroy(); }
  assert.equal(fake.live.size, 0);
});

for (const mode of ['forced SDR', 'fallback SDR', 'HDR'] as const) for (const textured of [true, false]) {
  test('WebGL indexed meshes preserve bloom coverage on canvas and target with ' + mode + ', texture=' + textured, async () => {
    const fake = createFakeGl({ extensions: mode === 'fallback SDR' ? [] : ['EXT_color_buffer_float'] });
    const engine = await createEngine2D(new FakeCanvas(fake.gl, 128, 96).canvas, {
      backend: 'webgl2', renderTargets: true, bloom: { strength: 0, forceSdr: mode === 'forced SDR' },
    });
    try {
      assert.equal(engine.bloomMode, mode === 'HDR' ? 'hdr' : 'sdr');
      const target = engine.createRenderTarget(128, 96), camera = engine.createCamera();
      const texture = textured ? engine.createTexture({ width: 2, height: 2 }) : undefined;
      const mesh = createMesh({ ...triangle(), layer: 1, texture });
      const scene = engine.createScene({ shapes: [mesh], emission: true });
      scene.addSprite({ texture: engine.createTexture({ width: 4, height: 4 }), emission: 1 });
      await scene.ready;
      const source = fake.named('shaderSource').map(call => String(call[2])).find(s =>
        s.includes(textured ? 'textureLod(source,uv,0.)*tint' : 'vec4 c=tint;'));
      assert.ok(source);
      if (!textured) assert.doesNotMatch(source, /sampler2D/);
      if (mode === 'HDR') assert.doesNotMatch(source, /bloomEmission/);
      else {
        assert.match(source, /layout\(location=0\) out vec4 fragColor;/);
        assert.match(source, /layout\(location=1\) out vec4 bloomEmission;/);
        assert.match(source, /bloomEmission=vec4\(0\.,0\.,0\.,c\.a\);/);
      }
      const linked = fake.named('linkProgram').length;
      for (const strength of [0.5, 0, 0.5]) {
        engine.setBloom(strength);
        engine.render(scene, camera);
        engine.render(scene, camera, target);
        assert.equal(engine.stats.drawCalls, 2);
        assert.equal(engine.stats.passCount > 1, strength > 0);
      }
      assert.equal(fake.named('drawElements').length, 6);
      assert.equal(fake.named('linkProgram').length, linked);
      assert.equal(mesh.uploadWrites, 4);
    } finally { engine.destroy(); }
    assert.equal(fake.live.size, 0);
    assert.deepEqual(fake.misuse, []);
  });
}
