// Temporal antialiasing in the WebGPU renderer (src/render/taa-frame.ts through renderer.ts and post-chain.ts) on the
// fake device: nothing of it at a stock start; a scene created with it on loads its passes as load work; each frame
// jitters what the shaders read while the Camera stays as it is, counts its history and starts afresh on a cut, a
// render-rectangle change and a return after it was off, which also frees its targets; the direct way is left for the
// HDR one, and turned off its targets go on either way; at the low tier the targets are made again with a readable
// depth; moving instances draw their own velocity, from last frame's transforms copied before the frame's upload.
// examples/taa-* (the fixture pages) hold the images on a GPU.

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import { createEngine, type SceneContent } from '../../src/engine.ts';
import type { MeshDesc } from '../../src/scene-contract/content-types.ts';
import { buildPack } from '../../src/pack/build.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { GltfBuilder } from '../pack/fixtures.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { installFakeWebGpu } from './fakes.ts';
import taaVelocityWgsl from '../../shaders/taa-velocity.wgsl.ts';

const panel = buildMesh({ name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3] });
const content = (): SceneContent => ({ meshes: [panel], materials: [{ name: 'grey' }], statics: [{ mesh: 0, position: [0, 0, 0] }] });

async function start(): Promise<{ engine: Awaited<ReturnType<typeof createEngine>>; labels: string[]; restore: () => void; fake: ReturnType<typeof installFakeWebGpu> }> {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { tier: 'high', fixedDt: 1 / 60 });
  const dev = fake.device() as unknown as Record<string, (d: { label?: string }) => unknown>;
  const labels: string[] = [];
  for (const k of ['createRenderPipeline', 'createRenderPipelineAsync', 'createTexture']) {
    const f = dev[k]?.bind(dev);
    if (f !== undefined) dev[k] = (d) => { labels.push(String(d.label)); return f(d); };
  }
  return { engine, labels, fake, restore: () => { engine.destroy(); fake.restore(); } };
}

test('taa: nothing at a stock start; a scene created with it on loads its passes as load work', async () => {
  const { engine, labels, restore } = await start();
  try {
    assert.equal(engine.caps.taa, true);
    const camera = engine.createCamera();
    lookAt(camera, 0, 0, 5, 0, 0, 0);
    const plain = await engine.createScene(content());
    engine.frame(plain, camera, 0);
    assert.ok(!labels.some((l) => l.startsWith('post.taa') || l.startsWith('taa')), labels.join());
    assert.equal(engine.stats.taa.historyFrames, 0);
    plain.destroy();
    engine.post.taa = true;
    const scene = await engine.createScene(content());
    // The resolve made for the scene colour format alone: rg11b10ufloat here, which the fake device renders.
    for (const name of ['post.taa.rg11b10ufloat', 'post.taa.velocity']) assert.ok(labels.includes(name), `${name}: ${labels.join()}`);
    assert.ok(!labels.includes('post.taa'), labels.join());
    assert.ok(labels.some((l) => l.startsWith('post.taa.copy.')), 'the copy into the scene colour format');
    engine.frame(scene, camera, 16);
    assert.equal(engine.stats.lateCompiles, 0);
    assert.equal(engine.stats.direct, false, 'the HDR way');
    assert.ok(labels.includes('taa history 0') && labels.includes('taa velocity'));
    scene.destroy();
  } finally {
    restore();
  }
});

test('taa: the jitter reaches the shaders only; history counts, and starts afresh on a cut, a render-scale change and after a pause', async () => {
  const { engine, restore } = await start();
  try {
    // A vignette keeps every frame on the HDR way, so the target bytes below compare like with like.
    engine.post.vignette = 0.2;
    engine.post.taa = true;
    const scene = await engine.createScene(content());
    const camera = engine.createCamera();
    lookAt(camera, 0, 0, 5, 0, 0, 0);
    engine.frame(scene, camera, 0);
    const proj = Float32Array.from(camera.proj);
    const jitters: [number, number][] = [];
    const counts: number[] = [];
    let now = 0;
    const frame = (): void => {
      engine.frame(scene, camera, (now += 16));
      counts.push(engine.stats.taa.historyFrames);
      jitters.push([engine.stats.taa.jitterX, engine.stats.taa.jitterY]);
    };
    for (let i = 0; i < 4; i++) frame();
    assert.deepEqual(counts, [1, 2, 3, 4]);
    // Halton (2, 3) within half a pixel, a new offset each frame; the Camera keeps its projection.
    for (const [x, y] of jitters) assert.ok(Math.abs(x) < 0.5 && Math.abs(y) < 0.5 && (x !== 0 || y !== 0));
    assert.notDeepEqual(jitters[0], jitters[1]);
    assert.deepEqual([...camera.proj], [...proj]);
    const bytes = engine.stats.targetBytes;
    engine.cut();
    frame();
    assert.equal(counts.at(-1), 0, 'a cut starts afresh');
    frame();
    assert.equal(counts.at(-1), 1);
    engine.post.renderScale = 0.75;
    frame();
    assert.equal(counts.at(-1), 0, 'a render-rectangle change starts afresh');
    engine.post.renderScale = 1;
    frame();
    // Off: its targets freed and nothing counted; back on: afresh.
    engine.post.taa = false;
    frame();
    assert.equal(counts.at(-1), 0);
    assert.ok(engine.stats.targetBytes < bytes, `${engine.stats.targetBytes} < ${bytes}`);
    engine.post.taa = true;
    frame();
    assert.equal(counts.at(-1), 0);
    frame();
    assert.equal(counts.at(-1), 1);
    assert.equal(engine.stats.lateCompiles, 0, 'turned on again: nothing compiled inside a frame');
    scene.destroy();
  } finally {
    restore();
  }
});

test('taa turned on after the scene loaded: the frame that asks draws without it, the frames after draw it', async () => {
  const { engine, restore } = await start();
  try {
    const scene = await engine.createScene(content());
    const camera = engine.createCamera();
    lookAt(camera, 0, 0, 5, 0, 0, 0);
    engine.frame(scene, camera, 0);
    engine.post.taa = true;
    engine.frame(scene, camera, 16);
    assert.equal(engine.stats.taa.historyFrames, 0);
    assert.deepEqual([engine.stats.taa.jitterX, engine.stats.taa.jitterY], [0, 0], 'not loaded yet: no jitter');
    for (let i = 0; i < 50 && engine.stats.taa.jitterX === 0; i++) {
      await new Promise((r) => setTimeout(r, 1));
      engine.frame(scene, camera, 32 + i * 16);
    }
    assert.notEqual(engine.stats.taa.jitterX, 0, 'loaded: the frames jitter');
    scene.destroy();
  } finally {
    restore();
  }
});

test('taa at the low tier: targets made without a readable depth are made again with it, and the frame after resolves', async () => {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { tier: 'low', fixedDt: 1 / 60 });
  try {
    engine.post.taa = true;
    const scene = await engine.createScene(content());
    const camera = engine.createCamera();
    lookAt(camera, 0, 0, 5, 0, 0, 0);
    const counts: number[] = [];
    for (let i = 0; i < 4; i++) {
      engine.frame(scene, camera, i * 16);
      counts.push(engine.stats.taa.historyFrames);
      // A game draws one frame a task; the targets are made again once the frame that asked for it is over.
      await null;
    }
    assert.equal(engine.stats.direct, false);
    assert.ok(counts.at(-1)! >= 2, `the resolve runs once the depth is readable: ${counts.join()}`);
    assert.notEqual(engine.stats.taa.jitterX, 0);
    assert.equal(engine.stats.lateCompiles, 0);
    assert.deepEqual(fake.misuse, []);
    scene.destroy();
  } finally {
    engine.destroy();
    fake.restore();
  }
});

test('taa turned off: its targets go also when the frames after draw straight into the canvas', async () => {
  const { engine, fake, restore } = await start();
  engine.post.directOutput = true; // opt-in since 0.6.0
  try {
    const scene = await engine.createScene(content());
    const camera = engine.createCamera();
    lookAt(camera, 0, 0, 5, 0, 0, 0);
    let now = 0;
    engine.frame(scene, camera, now);
    assert.equal(engine.stats.direct, true);
    const taaTextures = (): string[] => [...fake.live].filter((x) => x.kind === 'texture' && /^taa (history|velocity)/.test(x.label)).map((x) => x.label);
    engine.post.taa = true;
    for (let i = 0; i < 50 && engine.stats.taa.historyFrames < 2; i++) {
      await new Promise((r) => setTimeout(r, 1));
      engine.frame(scene, camera, (now += 16));
    }
    assert.ok(engine.stats.taa.historyFrames >= 2);
    assert.equal(taaTextures().length, 3, taaTextures().join());
    engine.post.taa = false;
    engine.frame(scene, camera, (now += 16));
    assert.equal(engine.stats.direct, true, 'off: straight into the canvas again');
    assert.deepEqual(taaTextures(), []);
    assert.deepEqual(engine.stats.taa, { historyFrames: 0, jitterX: 0, jitterY: 0 });
    scene.destroy();
  } finally {
    restore();
  }
});

type Refs = { kind?: string; label?: string; refs?: Refs[] };
type Pass = { drawIndexed(...a: unknown[]): void };

test('taa: an instance in a new or reused slot has its place in last frame\'s transforms zeroed, and no other', async () => {
  const { engine, fake, restore } = await start();
  try {
    engine.post.taa = true;
    const scene = await engine.createScene({ ...content(), meshes: [panel, panel] });
    const a = scene.add(1), b = scene.add(1);
    const camera = engine.createCamera();
    lookAt(camera, 0, 0, 5, 0, 0, 0);
    const dev = fake.device() as unknown as {
      queue: { writeBuffer(b: { label?: string }, offset: number, data: ArrayBufferView, from?: number, size?: number): void };
    };
    // [first byte, bytes] of every write into the copy, each all zeros.
    const zeroed: [number, number][] = [];
    const write = dev.queue.writeBuffer.bind(dev.queue);
    dev.queue.writeBuffer = (buffer, offset, data, from, size) => {
      if (buffer.label === 'taa previous') {
        assert.ok((data as Float32Array).subarray(from, from! + size!).every((v) => v === 0));
        zeroed.push([offset, size! * 4]);
      }
      write(buffer, offset, data, from, size);
    };
    let now = 0;
    const frame = (): [number, number][] => {
      zeroed.length = 0;
      if (a.alive) a.position.x += 0.1;
      b.position.x -= 0.1;
      engine.frame(scene, camera, (now += 16));
      return [...zeroed];
    };
    frame();
    assert.deepEqual(frame(), [], 'moving instances keep their previous transform');
    // Two new slots side by side: one write of two slots, 32 bytes each, in the first one's frame only.
    scene.add(1); scene.add(1);
    const born = frame();
    assert.equal(born.length, 1);
    assert.equal(born[0][1], 64);
    assert.equal(born[0][0] % 32, 0);
    assert.deepEqual(frame(), []);
    // A reused slot holds the old instance's transform: zeroed again.
    a.remove();
    frame();
    const c = scene.add(1);
    c.position.x = 2;
    zeroed.length = 0;
    engine.frame(scene, camera, (now += 16));
    assert.equal(zeroed.length, 1, 'the reused slot');
    assert.equal(zeroed[0][1], 32);
    assert.deepEqual(fake.misuse, []);
    scene.destroy();
  } finally {
    restore();
  }
});

test('taa: on the frame the set grows, every slot written since the last upload has no previous transform', async () => {
  const { engine, fake, restore } = await start();
  try {
    engine.post.taa = true;
    const scene = await engine.createScene({ ...content(), meshes: [panel, panel] }, { dynamicCapacity: 4 });
    // Slot 1 moves, slot 2 stands still.
    const a = scene.add(1);
    scene.add(1);
    const camera = engine.createCamera();
    lookAt(camera, 0, 0, 5, 0, 0, 0);
    const dev = fake.device() as unknown as {
      queue: { writeBuffer(b: { label?: string }, offset: number, data: ArrayBufferView, from?: number, size?: number): void };
    };
    const zeroed: number[] = [];
    const write = dev.queue.writeBuffer.bind(dev.queue);
    dev.queue.writeBuffer = (buffer, offset, data, from, size) => {
      // 8 floats a slot, 32 bytes.
      if (buffer.label === 'taa previous') for (let k = 0; k < size! / 8; k++) zeroed.push(offset / 32 + k);
      write(buffer, offset, data, from, size);
    };
    let now = 0;
    const frame = (): number[] => {
      zeroed.length = 0;
      engine.frame(scene, camera, (now += 16));
      return [...zeroed].sort((x, y) => x - y);
    };
    frame(); frame();
    a.position.x = 1;
    assert.deepEqual(frame(), [], 'no growth: the moved instance keeps its previous transform');
    a.position.x = 2;
    for (let i = 0; i < 4; i++) scene.add(1);
    // The growth uploads slot 1's new pose over its old one, so it is new too; slot 2 was not written.
    assert.deepEqual(frame(), [1, 3, 4, 5, 6]);
    assert.deepEqual(frame(), []);
    assert.deepEqual(fake.misuse, []);
    scene.destroy();
  } finally {
    restore();
  }
});

test('taa: an instance spawned while it was off is not new at its first move once it is on again', async () => {
  const { engine, fake, restore } = await start();
  try {
    engine.post.taa = true;
    const scene = await engine.createScene({ ...content(), meshes: [panel, panel] });
    scene.add(1);
    const camera = engine.createCamera();
    lookAt(camera, 0, 0, 5, 0, 0, 0);
    const dev = fake.device() as unknown as { queue: { writeBuffer(b: { label?: string }, ...a: unknown[]): void } };
    let zeroed = 0;
    const write = dev.queue.writeBuffer.bind(dev.queue);
    dev.queue.writeBuffer = (buffer, ...a) => { if (buffer.label === 'taa previous') zeroed++; write(buffer, ...a); };
    let now = 0;
    const frame = (): number => { zeroed = 0; engine.frame(scene, camera, (now += 16)); return zeroed; };
    frame(); frame();
    engine.post.taa = false;
    const late = scene.add(1);
    frame(); frame();
    engine.post.taa = true;
    frame(); frame();
    late.position.x = 1;
    assert.equal(frame(), 0, 'its previous transform is the one it was drawn with');
    scene.destroy();
  } finally {
    restore();
  }
});

test('taa: moving instances draw their velocity, from last frame\'s transforms copied in a submit before the frame\'s upload', async () => {
  const { engine, labels, fake, restore } = await start();
  try {
    engine.post.taa = true;
    const scene = await engine.createScene({ ...content(), meshes: [panel, panel] });
    for (const name of ['post.taa.movers.static', 'post.taa.movers.skinned']) assert.ok(labels.includes(name), `${name}: load work`);
    const h = scene.add(1);
    const camera = engine.createCamera();
    lookAt(camera, 0, 0, 5, 0, 0, 0);
    // What the queue is asked, in order: a submit that copies into last frame's copies is the snapshot.
    const dev = fake.device() as unknown as {
      queue: { writeBuffer(b: Refs, ...a: unknown[]): void; submit(list: Refs[]): void };
      createCommandEncoder(...a: unknown[]): { beginRenderPass(p: { label?: string }): Pass };
    };
    const events: string[] = [];
    let moverDraws = 0;
    const write = dev.queue.writeBuffer.bind(dev.queue), submit = dev.queue.submit.bind(dev.queue);
    dev.queue.writeBuffer = (b, ...a) => { events.push(`write ${b.label}`); write(b, ...a); };
    dev.queue.submit = (list) => {
      const snap = list.some((cb) => cb.refs?.some((r) => r.kind === 'buffer' && r.label === 'taa previous'));
      events.push(snap ? 'snapshot' : 'submit');
      submit(list);
    };
    const encoder = dev.createCommandEncoder.bind(dev);
    dev.createCommandEncoder = (...a) => {
      const e = encoder(...a), begin = e.beginRenderPass.bind(e);
      e.beginRenderPass = (p) => {
        const pass = begin(p);
        if (p.label === 'taa movers') { const draw = pass.drawIndexed.bind(pass); pass.drawIndexed = (...x) => { moverDraws++; draw(...x); }; }
        return pass;
      };
      return e;
    };
    for (let f = 0; f < 3; f++) {
      events.length = 0;
      moverDraws = 0;
      h.position.set(0.1 * f, 0, 0);
      engine.frame(scene, camera, f * 16);
      const snap = events.indexOf('snapshot'), upload = events.indexOf('write dynamic transforms');
      assert.ok(snap >= 0 && upload >= 0 && snap < upload, `frame ${f}: ${events.join()}`);
      assert.equal(events.lastIndexOf('snapshot'), snap, 'one snapshot a frame');
      assert.equal(moverDraws, 1, `frame ${f}: the moving panel drawn into the velocity`);
    }
    // A scene with stretched instances makes their movers' pipelines as it loads: both panels draw from its first frame.
    const stretched = await engine.createScene({ ...content(), meshes: [panel, panel, { ...panel, stretch: true }] });
    for (const name of ['post.taa.movers.static.stretch', 'post.taa.movers.skinned.stretch']) assert.ok(labels.includes(name), name);
    assert.ok(!labels.some((l) => l.includes('movers') && l.includes('morph')), 'no morph targets: no morph movers');
    const a = stretched.add(1), b = stretched.add(2);
    for (let f = 0; f < 2; f++) {
      moverDraws = 0;
      a.position.set(0.1 * f, 0, 0);
      b.position.x = -0.1 * f; b.scale.set(2, 1, 1);
      engine.frame(stretched, camera, 48 + f * 16);
      assert.equal(moverDraws, 2, `frame ${f}: both panels`);
    }
    assert.equal(engine.stats.lateCompiles, 0);
    stretched.destroy();
    // Off: no snapshot and no movers' pass.
    engine.post.taa = false;
    events.length = 0;
    moverDraws = 0;
    h.position.set(1, 0, 0);
    engine.frame(scene, camera, 64);
    assert.ok(!events.includes('snapshot') && moverDraws === 0, events.join());
    assert.equal(engine.stats.lateCompiles, 0);
    assert.deepEqual(fake.misuse, []);
    scene.destroy();
  } finally {
    restore();
  }
});

async function morphedQuad(): Promise<MeshDesc> {
  const g = new GltfBuilder();
  const prim = {
    attributes: {
      POSITION: g.accessor([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0], 'VEC3', { minMax: true }), NORMAL: g.accessor([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], 'VEC3'),
    },
    indices: g.accessor([0, 1, 2, 0, 2, 3], 'SCALAR', { componentType: 5123 }),
    targets: [{ POSITION: g.accessor([0, 0, 0.2, 0, 0, 0.4, 0, 0, 0.1, 0, 0, 0.3], 'VEC3') }],
  };
  g.scene([g.node({ mesh: g.mesh({ name: 'morphed', primitives: [prim], weights: [0] }) })]);
  return (await (await openPack(buildPack([{ file: 'morphed.glb', bytes: g.glb() }], { codecs: nodeCodecs }).bytes)).content()).meshes[0];
}

test('taa: morph instances draw their velocity under the morph draw group, from last frame\'s blocks copied with the transforms', async () => {
  const { engine, labels, fake, restore } = await start();
  try {
    engine.post.taa = true;
    const scene = await engine.createScene({ ...content(), meshes: [panel, await morphedQuad()] });
    const h = scene.add(1);
    const camera = engine.createCamera();
    lookAt(camera, 0, 0, 5, 0, 0, 0);
    const dev = fake.device() as unknown as {
      queue: { submit(list: Refs[]): void };
      createCommandEncoder(...a: unknown[]): { beginRenderPass(p: { label?: string }): Pass & { setBindGroup(i: number, g: Refs): void } };
    };
    let draws = 0, morphCopies = 0;
    const group2: string[] = [];
    const submit = dev.queue.submit.bind(dev.queue);
    dev.queue.submit = (list) => {
      if (list.some((cb) => cb.refs?.some((r) => r.kind === 'buffer' && r.label === 'dynamic morph blocks'))) morphCopies++;
      submit(list);
    };
    const encoder = dev.createCommandEncoder.bind(dev);
    dev.createCommandEncoder = (...a) => {
      const e = encoder(...a), begin = e.beginRenderPass.bind(e);
      e.beginRenderPass = (p) => {
        const pass = begin(p);
        if (p.label === 'taa movers') {
          const draw = pass.drawIndexed.bind(pass), bind = pass.setBindGroup.bind(pass);
          pass.drawIndexed = (...x) => { draws++; draw(...x); };
          pass.setBindGroup = (i, g) => { if (i === 2) group2.push(String(g.label)); bind(i, g); };
        }
        return pass;
      };
      return e;
    };
    assert.ok(labels.includes('post.taa.movers.static.morph'), 'made as the scene loads');
    for (let f = 0; f < 4; f++) {
      h.setMorphWeights([0.25 * f]);
      engine.frame(scene, camera, f * 16);
    }
    assert.equal(draws, 4, 'from the first frame');
    assert.ok(morphCopies >= 4, 'last frame\'s blocks copied each frame');
    assert.ok(group2.length >= 2 && group2.at(-1) !== group2[0], `group 2 switched to the morph draw group: ${group2.join()}`);
    assert.equal(engine.stats.lateCompiles, 0);
    assert.deepEqual(fake.misuse, []);
    scene.destroy();
  } finally {
    restore();
  }
});

test('taa: a view list drawn between two frames of a camera takes the camera\'s copy of the poses before its own upload', async () => {
  const { engine, fake, restore } = await start();
  try {
    engine.post.taa = true;
    const scene = await engine.createScene({ ...content(), meshes: [panel, panel] });
    const h = scene.add(1);
    const camera = engine.createCamera();
    lookAt(camera, 0, 0, 5, 0, 0, 0);
    const views = await engine.prepareViews(scene, [{ camera }]);
    const dev = fake.device() as unknown as { queue: { writeBuffer(b: Refs, ...a: unknown[]): void; submit(list: Refs[]): void } };
    const events: string[] = [];
    const write = dev.queue.writeBuffer.bind(dev.queue), submit = dev.queue.submit.bind(dev.queue);
    dev.queue.writeBuffer = (b, ...a) => { if (b.label === 'dynamic transforms') events.push('upload'); write(b, ...a); };
    dev.queue.submit = (list) => {
      if (list.some((cb) => cb.refs?.some((r) => r.kind === 'buffer' && r.label === 'taa previous'))) events.push('copy');
      submit(list);
    };
    let now = 0;
    const frame = (x: number, draw: () => void): string => {
      events.length = 0;
      h.position.x = x;
      draw();
      return events.join();
    };
    const own = (x: number): string => frame(x, () => engine.frame(scene, camera, (now += 16)));
    const list = (x: number): string => frame(x, () => engine.frameViews(scene, views, (now += 16)));
    own(0);
    assert.equal(own(1), 'copy,upload');
    assert.equal(list(2), 'copy,upload', 'the poses the camera last drew');
    assert.equal(list(3), 'upload', 'kept across a second list frame');
    assert.equal(own(4), 'upload', 'the camera\'s own frame reads them');
    assert.equal(own(5), 'copy,upload');
    assert.deepEqual(fake.misuse, []);
    views.release();
    scene.destroy();
  } finally {
    restore();
  }
});

test('taa with camera views: their frames neither load nor draw it; the canvas frame does', async () => {
  const { engine, labels, restore } = await start();
  try {
    const scene = await engine.createScene(content());
    const camera = engine.createCamera();
    lookAt(camera, 0, 0, 5, 0, 0, 0);
    engine.frame(scene, camera, 0);
    const views = await engine.prepareViews(scene, [
      { camera, rect: { x: 0, y: 0, width: 32, height: 48 } }, { camera, rect: { x: 32, y: 0, width: 32, height: 48 } },
    ]);
    engine.post.taa = true;
    for (let i = 1; i < 6; i++) {
      engine.frameViews(scene, views, i * 16);
      await new Promise((r) => setTimeout(r, 1));
    }
    assert.ok(!labels.some((l) => l.startsWith('taa ') || l.startsWith('post.taa')), labels.filter((l) => l.includes('taa')).join());
    assert.deepEqual(engine.stats.taa, { historyFrames: 0, jitterX: 0, jitterY: 0 });
    for (let i = 6; i < 60 && engine.stats.taa.historyFrames < 2; i++) {
      engine.frame(scene, camera, i * 16);
      await new Promise((r) => setTimeout(r, 1));
    }
    assert.ok(engine.stats.taa.historyFrames >= 2, 'the canvas frame loads and draws it');
    assert.equal(labels.filter((l) => l === 'taa history 0').length, 1, 'one history, the canvas frame\'s');
    scene.destroy();
  } finally {
    restore();
  }
});

test('taa: the copy into rg11b10ufloat rounds to the nearest value the format holds; into rgba16float it copies', async () => {
  for (const transparent of [false, true]) {
    const fake = installFakeWebGpu();
    const engine = await createEngine(fake.canvas, { tier: 'high', fixedDt: 1 / 60, transparent });
    const dev = fake.device() as unknown as Record<string, (d: { label?: string; fragment?: { entryPoint: string } }) => unknown>;
    const copies: string[] = [];
    const f = dev.createRenderPipelineAsync.bind(dev);
    dev.createRenderPipelineAsync = (d) => { if (String(d.label).startsWith('post.taa.copy.')) copies.push(`${d.label}:${d.fragment?.entryPoint}`); return f(d); };
    try {
      engine.post.taa = true;
      const scene = await engine.createScene(content());
      // A transparent canvas keeps its coverage in rgba16float (renderer.ts colorFormat).
      assert.deepEqual(copies, [transparent ? 'post.taa.copy.rgba16float:fs_copy' : 'post.taa.copy.rg11b10ufloat:fs_copy_rg11b10']);
      scene.destroy();
    } finally {
      engine.destroy();
      fake.restore();
    }
  }
  // The WGSL's bits: red and green keep 6 mantissa bits (17 of the f32's dropped), blue 5 (18). The same bit operation
  // here gives the nearest value of an unsigned float with that mantissa, as Math computes it, ties away from zero.
  const drops = [...taaVelocityWgsl.matchAll(/roundMantissa\(c\.([rgb]), (\d+)u\)/g)].map((m) => [m[1], Number(m[2])]);
  assert.deepEqual(drops, [['r', 17], ['g', 17], ['b', 18]]);
  const f32 = new Float32Array(1), u32 = new Uint32Array(f32.buffer);
  const bits = (x: number, drop: number): number => {
    f32[0] = Math.max(x, 0);
    u32[0] = ((u32[0] + (1 << (drop - 1))) & ~((1 << drop) - 1)) >>> 0;
    return f32[0];
  };
  const nearest = (x: number, mantissa: number): number => {
    const e = Math.floor(Math.log2(x)), step = 2 ** (e - mantissa);
    const lo = Math.floor(x / step) * step;
    return x - lo >= step / 2 ? lo + step : lo;
  };
  let seed = 11;
  const rnd = (): number => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  for (let i = 0; i < 2000; i++) {
    const x = Math.fround(2 ** (rnd() * 20 - 12) * (1 + rnd()));
    for (const [drop, mantissa] of [[17, 6], [18, 5]]) {
      assert.equal(bits(x, drop), Math.fround(nearest(x, mantissa)), `${x} with ${mantissa} mantissa bits`);
    }
  }
});

for (const fixed of [false, true]) test('taa: invalid velocity uses the loaded pipeline and material of a ' +
  (fixed ? 'static zero-displacement hook' : 'dynamic vertex hook'), async () => {
  const { engine, labels, fake, restore } = await start();
  try {
    engine.post.taa = true;
    const lift = 'fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position + vec3f(0.0, v.params.k * v.time, 0.0), v.normal, v.tangent); }';
    const scene = await engine.createScene(
      { meshes: [panel, panel], statics: [{ mesh: 0, materials: [fixed ? 1 : 0] }],
        materials: [{ name: 'grey' }, { name: 'lifted', hook: 'lift', hookParams: { k: fixed ? 0 : 0.5 } }] },
      { hooks: [{ name: 'lift', wgsl: lift, maxDisplacement: fixed ? 0 : 2, castShadows: true, params: { k: 'f32' } }] },
    );
    const hooked = labels.filter((l) => l.startsWith('post.taa.movers.hook'));
    assert.ok(hooked.some((l) => l.endsWith('.static')) && hooked.some((l) => l.endsWith('.skinned')), `made as the scene loads: ${hooked.join()}`);
    const h = fixed ? null : scene.add(1, { materials: [1] });
    const camera = engine.createCamera();
    lookAt(camera, 0, 0, 5, 0, 0, 0);
    const dev = fake.device() as unknown as {
      createCommandEncoder(...a: unknown[]): { beginRenderPass(p: { label?: string }): Pass & { setPipeline(p: { label?: string }): void; setBindGroup(i: number, g: { label?: string }): void } };
      queue: { writeBuffer(b: { label?: string }, offset: number, data: ArrayBuffer, dataOffset?: number, size?: number): void };
    };
    // The movers' view uniform as written: the hook's material stride is float 57 (taa-frame.ts MOVER_HOOK + 1).
    let stride = -1;
    const write = dev.queue.writeBuffer.bind(dev.queue);
    dev.queue.writeBuffer = (b, offset, data, dataOffset, size) => {
      if (b.label === 'taa movers view') stride = new Float32Array(data, dataOffset ?? 0, (size ?? data.byteLength) / 4)[57];
      write(b, offset, data, dataOffset, size);
    };
    const seen: string[] = [];
    let draws = 0;
    const encoder = dev.createCommandEncoder.bind(dev);
    dev.createCommandEncoder = (...a) => {
      const e = encoder(...a), begin = e.beginRenderPass.bind(e);
      e.beginRenderPass = (p) => {
        const pass = begin(p);
        if (p.label === 'taa movers') {
          const draw = pass.drawIndexed.bind(pass), set = pass.setPipeline.bind(pass), group = pass.setBindGroup.bind(pass);
          pass.drawIndexed = (...x) => { draws++; draw(...x); };
          pass.setPipeline = (q) => { seen.push(`pipeline ${q.label}`); set(q); };
          pass.setBindGroup = (i, g) => { if (i === 1) seen.push(`group 1 ${g.label}`); group(i, g); };
        }
        return pass;
      };
      return e;
    };
    // Both vertex hooks must invalidate history, even if the offset is always zero.
    for (let f = 0; f < 3; f++) {
      seen.length = 0;
      draws = 0;
      engine.frame(scene, camera, f * 16);
      if (f === 0) continue;
      assert.equal(draws, 1, `frame ${f}: the hooked panel drawn into the velocity`);
      assert.ok(seen.some((s) => s.startsWith('pipeline post.taa.movers.hook') && s.endsWith('.static')), seen.join());
      assert.ok(seen.some((s) => s.startsWith('group 1 material set')), `its material's group: ${seen.join()}`);
      // The stride as the float of the scene's material count (the shader takes u32(velView.hook.y)), not the bits of
      // the frame uniform's u32 word read as a float.
      const materials = scene.internal.materials.count;
      assert.ok(materials >= 2 && Number.isInteger(materials));
      assert.equal(stride, materials, `stride ${stride}`);
    }
    assert.equal(engine.stats.lateCompiles, 0);
    assert.deepEqual(fake.misuse, []);
    h?.remove();
    scene.destroy();
  } finally {
    restore();
  }
});
