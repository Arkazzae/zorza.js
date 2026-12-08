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
import { createEngine, type SceneContent } from '../../src/engine.ts';
import { lookAt } from '../../src/scene/camera.ts';
import { installFakeWebGpu } from './fakes.ts';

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
    for (const name of ['post.taa', 'post.taa.velocity']) assert.ok(labels.includes(name), `${name}: ${labels.join()}`);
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

type Refs = { label?: string; refs?: Refs[] };
type Pass = { drawIndexed(...a: unknown[]): void };

test('taa: moving instances draw their velocity, from last frame\'s transforms copied in a submit before the frame\'s upload', async () => {
  const { engine, labels, fake, restore } = await start();
  try {
    engine.post.taa = true;
    const scene = await engine.createScene({ ...content(), meshes: [panel, panel] });
    for (const name of ['post.taa.movers.static', 'post.taa.movers.skinned']) assert.ok(labels.includes(name), `${name}: load work`);
    const h = scene.spawn(1);
    const camera = engine.createCamera();
    lookAt(camera, 0, 0, 5, 0, 0, 0);
    // What the queue is asked, in order: a submit that copies into the previous transforms is the snapshot.
    const dev = fake.device() as unknown as {
      queue: { writeBuffer(b: Refs, ...a: unknown[]): void; submit(list: Refs[]): void };
      createCommandEncoder(...a: unknown[]): { beginRenderPass(p: { label?: string }): Pass };
    };
    const events: string[] = [];
    let moverDraws = 0;
    const write = dev.queue.writeBuffer.bind(dev.queue), submit = dev.queue.submit.bind(dev.queue);
    dev.queue.writeBuffer = (b, ...a) => { events.push(`write ${b.label}`); write(b, ...a); };
    dev.queue.submit = (list) => {
      const snap = list.some((cb) => cb.refs?.some((r) => r.label === 'taa previous transforms'));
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
      scene.setPosition(h, 0.1 * f, 0, 0);
      engine.frame(scene, camera, f * 16);
      const snap = events.indexOf('snapshot'), upload = events.indexOf('write dynamic transforms');
      assert.ok(snap >= 0 && upload >= 0 && snap < upload, `frame ${f}: ${events.join()}`);
      assert.equal(events.lastIndexOf('snapshot'), snap, 'one snapshot a frame');
      assert.equal(moverDraws, 1, `frame ${f}: the moving panel drawn into the velocity`);
    }
    // A stretched instance is placed by another program (the stretch variants): it keeps the camera's motion for now.
    const stretched = await engine.createScene({ ...content(), meshes: [panel, panel, panel] }, { stretch: [2] });
    const a = stretched.spawn(1), b = stretched.spawn(2);
    for (let f = 0; f < 2; f++) {
      moverDraws = 0;
      stretched.setPosition(a, 0.1 * f, 0, 0);
      stretched.setTransformAxes(b, -0.1 * f, 0, 0, 0, 0, 0, 1, 2, 1, 1);
      engine.frame(stretched, camera, 48 + f * 16);
    }
    assert.equal(moverDraws, 1, 'the plain panel only');
    stretched.destroy();
    // Off: no snapshot and no movers' pass.
    engine.post.taa = false;
    events.length = 0;
    moverDraws = 0;
    scene.setPosition(h, 1, 0, 0);
    engine.frame(scene, camera, 64);
    assert.ok(!events.includes('snapshot') && moverDraws === 0, events.join());
    assert.equal(engine.stats.lateCompiles, 0);
    assert.deepEqual(fake.misuse, []);
    scene.destroy();
  } finally {
    restore();
  }
});
