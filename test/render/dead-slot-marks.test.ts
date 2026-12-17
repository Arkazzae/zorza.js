// A slot outside the slots in the bulk calls. The bulk-move recipe is `const s = object.slot; scene.transforms[s * 8] = x;
// …; scene.markMoved(s, 1)`. Today object.slot throws for a removed object, but the marks still take any number a game
// computes, and the slot −1 that the old calls gave for a dead handle is the case kept here: the write lands
// nowhere (a typed array ignores index −8), and the mark must too: ARCHITECTURE §1 "the frame loop assumes valid
// data", so a range outside the slots or the joints is clamped at the call and never reaches a frame.
//
// On a real GPU GPUQueue.writeBuffer's offsets are [EnforceRange] unsigned long long, so a negative one throws out of
// engine.frame, and before the clamp every later frame threw the same, the range being reset only after the write. The
// fake WebGPU does not check offsets: the rig wraps writeBuffer with the IDL's range check (TypeError) and its
// content-timeline check (OperationError when dataOffset + size passes the end of the source). On WebGL 2 a negative
// texSubImage2D origin is GL_INVALID_VALUE and uploads nothing.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Engine } from '../../src/engine.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const panel = buildMesh({ name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3], uvs: [0, 1, 1, 1, 1, 0, 0, 0] });
const content = () => ({ meshes: [panel], lights: [{ kind: 'point' as const, position: [0, 2, 0] as [number, number, number], range: 5 }] });

interface Rig { readonly engine: Engine; done(): void; bad(): string[] }

type WriteBuffer = (buffer: GPUBuffer, offset: number, data: ArrayBufferLike | ArrayBufferView, dataOffset?: number, size?: number) => void;

/** A WebGPU engine whose queue.writeBuffer checks its arguments as a browser does. */
async function webgpu(): Promise<Rig> {
  const fake = installFakeWebGpu({});
  const engine = await createEngine(fake.canvas, { backend: 'webgpu', onError: () => {} });
  const q = fake.device()!.queue as unknown as { writeBuffer: WriteBuffer };
  const real = q.writeBuffer.bind(q);
  const bad: string[] = [];
  q.writeBuffer = (buffer, offset, data, dataOffset = 0, size) => {
    const total = data.byteLength;
    // Recorded first, whatever the checks below do: the arguments the engine passed.
    if (offset < 0 || dataOffset < 0 || (size ?? 0) < 0 || (size !== undefined && dataOffset + size > total)) {
      bad.push(`writeBuffer '${buffer.label}' offset=${offset} dataOffset=${dataOffset} size=${size}`);
    }
    for (const v of [offset, dataOffset, size ?? 0]) {
      if (!Number.isInteger(v) || v < 0) throw new TypeError(`Failed to execute 'writeBuffer' on 'GPUQueue': Value is outside the 'unsigned long long' value range (${v})`);
    }
    if (size !== undefined && dataOffset + size > total) throw new DOMException(`writeBuffer: dataOffset + size (${dataOffset + size}) is past the data (${total})`, 'OperationError');
    real(buffer, offset, data, dataOffset, size);
  };
  return { engine, done: () => fake.restore(), bad: () => bad };
}

async function webgl2(): Promise<Rig> {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', onError: () => {} });
  // texSubImage2D(target, level, x, y, width, height, …): a negative origin is GL_INVALID_VALUE and uploads nothing.
  const bad = (): string[] => fake.named('texSubImage2D').filter(c => (c[3] as number) < 0 || (c[4] as number) < 0).map(c => `texSubImage2D x=${String(c[3])} y=${String(c[4])}`);
  return { engine, done: () => {}, bad };
}

for (const [backend, make] of [['webgpu', webgpu], ['webgl2', webgl2]] as const) {
  test(`${backend}: markMoved with slot −1 after a removal is a no-op; the frame and the frames after draw`, async () => {
    const { engine, done, bad } = await make();
    const scene = await engine.createScene(content());
    const camera = engine.createCamera();
    const keep = scene.add(0), gone = scene.add(0);
    engine.frame(scene, camera, 0);
    gone.remove();
    engine.frame(scene, camera, 16);
    // The bulk recipe after the object was removed: its slot refuses, and the −1 a dead handle once gave is a no-op.
    assert.throws(() => gone.slot, /removed/);
    const s = -1;
    scene.transforms[s * 8] = 5;
    scene.markMoved(s, 1);
    const errors: string[] = [];
    const frame = (t: number): void => { try { engine.frame(scene, camera, t); } catch (e) { errors.push(`frame ${t}: ${(e as Error).message}`); } };
    try {
      frame(32); frame(48);
      // What the engine handed the API (a negative offset or origin), then: frames do not throw.
      assert.deepEqual(bad(), []);
      assert.deepEqual(errors, []);
      assert.ok(keep.alive);
    } finally {
      engine.destroy(); done();
    }
  });

  test(`${backend}: markMoved over the slots' ends marks only the slots there are`, async () => {
    const { engine, done, bad } = await make();
    const scene = await engine.createScene(content());
    const camera = engine.createCamera();
    for (let i = 0; i < 3; i++) scene.add(0);
    engine.frame(scene, camera, 0);
    const errors: string[] = [];
    const frame = (t: number): void => { try { engine.frame(scene, camera, t); } catch (e) { errors.push(`frame ${t}: ${(e as Error).message}`); } };
    try {
      scene.markMoved(-2, 4);
      frame(16);
      scene.markMoved(1, 1_000_000);
      frame(32);
      scene.markMoved(Number.NaN, 1);
      frame(48);
      assert.deepEqual(bad(), []);
      assert.deepEqual(errors, []);
    } finally {
      engine.destroy(); done();
    }
  });

  for (const region of ['stretch', 'instance fields'] as const) {
    test(`${backend}: markStretched and markFields with slot −1 after a removal in a scene with ${region}`, async () => {
      const { engine, done, bad } = await make();
      const scene = region === 'stretch'
        ? await engine.createScene({ ...content(), meshes: [{ ...panel, stretch: true }] })
        : await engine.createScene(content(), { instanceFields: { amount: 'f32' } });
      const camera = engine.createCamera();
      const gone = scene.add(0);
      scene.add(0);
      engine.frame(scene, camera, 0);
      gone.remove();
      engine.frame(scene, camera, 16);
      assert.throws(() => gone.slot, /removed/);
      const s = -1;
      scene.markStretched(s, 1);
      scene.markFields(s, 1);
      scene.markStretched(-3, 4);
      scene.markFields(-3, 4);
      // A range below slot 0 would write the end of the slots' transforms from the region's bytes.
      const dyn = scene.internal.dynamic, dirty = dyn.st ?? dyn.fields!;
      const errors: string[] = [];
      const frame = (t: number): void => { try { engine.frame(scene, camera, t); } catch (e) { errors.push(`frame ${t}: ${(e as Error).message}`); } };
      try {
        assert.deepEqual([dirty.rangeFirst, dirty.rangeEnd], [0, 1]);
        frame(32); frame(48);
        assert.deepEqual(bad(), []);
        assert.deepEqual(errors, []);
      } finally {
        engine.destroy(); done();
      }
    });
  }

  test(`${backend}: markJoints outside the joints (first −1, or a count past the end) does not reach the frame`, async () => {
    const { engine, done, bad } = await make();
    const scene = await engine.createScene(content(), { jointCapacity: 4 });
    const camera = engine.createCamera();
    engine.frame(scene, camera, 0);
    scene.markJoints(-1, 2);
    const errors: string[] = [];
    const frame = (t: number): void => { try { engine.frame(scene, camera, t); } catch (e) { errors.push(`frame ${t}: ${(e as Error).message}`); } };
    try {
      frame(16);
      scene.markJoints(0, 1_000_000);
      frame(32); frame(48);
      assert.deepEqual(bad(), []);
      assert.deepEqual(errors, []);
    } finally {
      engine.destroy(); done();
    }
  });
}
