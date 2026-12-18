import { createAnchors, addInstanceAnchor, projectAnchors, addWorldAnchor } from '../../src/ui/anchors.ts';
// createLabels (src/ui/labels.ts, labels-3d.ts) through the engine on both backends, without a page: fake elements and a
// fake container. A label lands on the float the anchor of the same place lands on (projectAnchors), in a scene with and
// without per-axis scale; the elements are written only when they move by more than 0.1 CSS pixels or change state; a
// removed instance removes its label; a destroyed scene removes its labels; a view list moves them with its last
// canvas view; and the frame allocates nothing (labels-alloc-probe.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt, type Engine, type Scene, type SceneOptions } from '../../src/engine.ts';
import { createLabels, type Label } from '../../src/index.ts';
import { anchorOffset, A_VISIBLE, A_X, A_Y } from '../../src/ui/anchors.ts';
import { installFakeWebGpu } from '../render/fakes.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { checkAllocationProbe } from '../allocations/flag-sets.ts';
import { FakeContainer, FakeElement } from './label-fakes.ts';

const quad = buildMesh({ name: 'quad', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3] });
const ground = buildMesh({ name: 'ground', positions: [-4, 0, -4, 4, 0, -4, 4, 0, 4, -4, 0, 4], indices: [0, 2, 1, 0, 3, 2] });

const el = (): HTMLElement => new FakeElement() as unknown as HTMLElement;
const fake = (e: HTMLElement): FakeElement => e as unknown as FakeElement;
const box = (c: FakeContainer): HTMLElement => c as unknown as HTMLElement;

async function onBackend(backend: 'webgpu' | 'webgl2', use: (engine: Engine) => Promise<void>): Promise<void> {
  if (backend === 'webgpu') {
    const f = installFakeWebGpu();
    const engine = await createEngine(f.canvas, { fixedDt: 1 / 60 });
    try { await use(engine); } finally { engine.destroy(); f.restore(); }
  } else {
    const gl = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
    const engine = await createEngine(new FakeCanvas(gl.gl, 64, 48).canvas, { backend: 'webgl2', fixedDt: 1 / 60 });
    try { await use(engine); } finally { engine.destroy(); }
  }
}

async function sceneOf(engine: Engine, options: SceneOptions = {}): Promise<Scene> {
  return engine.createScene({ meshes: [quad, ground], materials: [{ name: 'paint' }], statics: [{ mesh: 1 }] }, options);
}

/** Unit quaternions written out (no sine in the run: its last bit is the engine's to choose). */
const TURNS = [
  [0, 0, 0, 1], [0, 0.09983341664682815, 0, 0.9950041652780258], [0, 0.19866933079506122, 0, 0.9800665778412416],
  [0, 0.29552020666133955, 0, 0.955336489125606], [0.1, 0.2, 0.3, 0.9273618495495703],
] as const;

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: canvas scene changes hide and restore labels`, async () => {
    await onBackend(backend, async engine => {
      const a = await sceneOf(engine), b = await sceneOf(engine);
      const camera = engine.createCamera({ position: [0, 0, 5] });
      const node = el();
      createLabels(a, { container: box(new FakeContainer()) }).add(node, { position: [0, 0, 0] });
      const list = await engine.prepareViews(b, [{ camera }]);
      engine.frame(a, camera, 16);
      assert.equal(node.style.visibility, 'visible');
      engine.frame(b, camera, 32);
      assert.equal(node.style.visibility, 'hidden');
      engine.frame(a, camera, 48);
      assert.equal(node.style.visibility, 'visible');
      engine.frameViews(b, list, 64);
      assert.equal(node.style.visibility, 'hidden');
    });
  });

  test(`${backend}: a texture-only frame drops labels of a removed parent and its children`, async () => {
    await onBackend(backend, async engine => {
      const scene = await engine.createScene({
        meshes: [quad], materials: [{ name: 'paint' }],
        textures: [{ usage: 'color', target: { width: 32, height: 64 } }],
      });
      const camera = engine.createCamera();
      lookAt(camera, 0, 0, 5, 0, 0, 0);
      const parent = scene.add(0), child = scene.add(0, { parent, onParentRemoved: 'remove' });
      const container = new FakeContainer(), labels = createLabels(scene, { container: box(container) });
      const a = labels.add(el(), { follow: parent }), b = labels.add(el(), { follow: child });
      const keep = labels.add(el(), { position: [1, 0, 0] });
      const list = await engine.prepareViews(scene, [{ camera, destination: 0 }]);
      engine.frame(scene, camera, 16);
      assert.ok(a.visible && b.visible && keep.visible);
      const x = keep.x, writes = fake(keep.element).transforms;
      engine.frameViews(scene, list, 32, () => { parent.remove(); });
      assert.ok(!parent.alive && !child.alive);
      assert.ok(a.removed && b.removed);
      assert.equal(container.children.size, 1);
      assert.equal(engine.stats.anchors, 1);
      assert.equal(keep.x, x);
      assert.equal(fake(keep.element).transforms, writes);
      list.release();
      scene.destroy();
      assert.equal(fake(a.element).removed, 1);
      assert.equal(fake(b.element).removed, 1);
    });
  });

  test(`${backend}: reusing a descriptor does not redirect an already prepared canvas label`, async () => {
    await onBackend(backend, async engine => {
      const scene = await sceneOf(engine);
      const camera = engine.createCamera({ position: [0, 0, 5] });
      const tag = createLabels(scene, { container: box(new FakeContainer()) }).add(el(), { position: [0, 0, 0] });
      const view = { camera, destination: -1 };
      const list = await engine.prepareViews(scene, [view]);
      view.destination = 0;
      engine.frameViews(scene, list, 16);
      assert.ok(tag.visible);
      assert.equal(list.views[0].destination, -1);
    });
  });

  test(`${backend}: a later texture view sharing the camera cannot shift a canvas label`, async () => {
    await onBackend(backend, async engine => {
      engine.resize(64, 48, 1);
      const scene = await engine.createScene({
        meshes: [quad], materials: [{ name: 'paint' }],
        textures: [{ usage: 'color', target: { width: 32, height: 64 } }],
      });
      const camera = engine.createCamera();
      lookAt(camera, 0, 0, 5, 0, 0, 0);
      const labels = createLabels(scene, { container: box(new FakeContainer()) });
      const tag = labels.add(el(), { follow: scene.add(0, { position: [1, 0, 0] }) });
      const list = await engine.prepareViews(scene, [{ camera }, { camera, destination: 0 }]);
      engine.frame(scene, camera, 16);
      const x = tag.x;
      assert.ok(tag.visible && x > 32);
      engine.frameViews(scene, list, 32);
      assert.ok(tag.visible && Math.abs(tag.x - x) < 1e-4, `canvas x changed from ${x} to ${tag.x}`);
      assert.equal(camera.aspect, 0.5, 'the camera retains the last rendered view');
      list.release();
      scene.destroy();
    });
  });

  for (const [name, options] of [['plain', {}], ['SceneOptions.stretch', { stretch: true }]] as const) {
    test(`${backend}, ${name}: every label lands on the float its anchor lands on, and shows when the anchor is visible`, async () => {
      await onBackend(backend, async (engine) => {
        engine.resize(800, 600, 1);
        const scene = await sceneOf(engine, options);
        const camera = engine.createCamera();
        lookAt(camera, 1, 3, 9, 0, 0.5, 0);
        const reference = createAnchors();
        const a = scene.add(0), b = scene.add(0), c = scene.add(0);
        b.position.set(1, 0.5, 0); b.scale = 0.75; b.quaternion.set(0, 0, Math.SQRT1_2, Math.SQRT1_2); b.parent = a;
        c.position.set(-2, 1, 0.5); c.quaternion.set(0, 0, 0, 1); c.scale = 0.8;
        const container = new FakeContainer();
        const labels = createLabels(scene, { container: box(container) });
        const pairs: [Label, number][] = [];
        const both = (anchor: number, options: Parameters<typeof labels.add>[1]): void => { pairs.push([labels.add(el(), options), anchor]); };
        both(addInstanceAnchor(reference, a._handle, 0.5, 1, 0), { follow: a, offset: [0.5, 1, 0] });
        both(addInstanceAnchor(reference, b._handle, -0.25, 0.5, 0.75), { follow: b, offset: [-0.25, 0.5, 0.75] });
        both(addInstanceAnchor(reference, c._handle, 0, 0, 0), { follow: c });
        both(addWorldAnchor(reference, 1, 2, 3), { position: [1, 2, 3] });
        both(addWorldAnchor(reference, 0, 0, 20), { position: [0, 0, 20] }); // behind the camera
        both(addWorldAnchor(reference, 40, 0, 0), { position: [40, 0, 0] }); // beside the view
        assert.ok(container.children.size === 6);
        let shown = 0;
        for (let f = 0; f < TURNS.length; f++) {
          const q = TURNS[f];
          a.position.set(0.5 + f * 0.125, 0.25, -1 + f * 0.0625); a.quaternion.set(q[0], q[1], q[2], q[3]); a.scale = 1.5;
          if ('stretch' in options) a.scale.set(1 + f * 0.25, f % 2 === 0 ? 0.5 : -0.75, 1.5);
          engine.frame(scene, camera, 16 * (f + 1));
          projectAnchors(reference, camera, scene.internal.dynamic, 800, 600);
          const out = reference.out;
          for (const [label, anchor] of pairs) {
            const o = anchorOffset(reference, anchor);
            assert.equal(label.visible, out[o + A_VISIBLE] === 1, `frame ${f}: visible`);
            if (!label.visible) continue;
            shown++;
            // The anchor's out is a Float32Array; the label keeps the double, which rounds to it.
            assert.ok(Math.fround(label.x) === out[o + A_X] && Math.fround(label.y) === out[o + A_Y], `frame ${f}: ${label.x},${label.y} against ${out[o + A_X]},${out[o + A_Y]}`);
            assert.equal(fake(label.element).style.visibility, 'visible');
          }
        }
        assert.ok(shown >= 3 * TURNS.length, `labels shown: ${shown}`);
        assert.ok(!pairs[4][0].visible && !pairs[5][0].visible, 'behind and beside the camera');
        assert.equal(fake(pairs[4][0].element).style.visibility, 'hidden');
        scene.destroy();
      });
    });
  }

  test(`${backend}: an element is written when it moved by more than 0.1 CSS pixels or changed state, and never by a still frame`, async () => {
    await onBackend(backend, async (engine) => {
      engine.resize(800, 600, 1);
      const scene = await sceneOf(engine);
      const camera = engine.createCamera({ projection: 'orthographic', height: 6, near: 0.1, far: 100 });
      lookAt(camera, 0, 0, 9, 0, 0, 0);
      const crate = scene.add(0);
      const labels = createLabels(scene, { container: box(new FakeContainer()) });
      const name = labels.add(el(), { follow: crate, offset: [0, 1, 0] }), e = fake(name.element);
      const corner = labels.add(el(), { position: [0, 0, 0], anchor: [0, 0] }), tip = labels.add(el(), { position: [1, 0, 0], anchor: [0.5, 1] });
      assert.equal(e.style.position, 'absolute');
      assert.equal(e.style.visibility, 'hidden', 'hidden until the first frame places it');
      engine.frame(scene, camera, 16);
      // 600 CSS pixels for 6 units: 100 px a unit, the origin at the middle.
      assert.ok(Math.abs(name.x - 400) < 1e-3 && Math.abs(name.y - 200) < 1e-3, `${name.x}, ${name.y}`);
      assert.equal(e.style.transform, 'translate3d(400.00px, 200.00px, 0) translate(-50%, -50%)');
      assert.equal(fake(corner.element).style.transform, 'translate3d(400.00px, 300.00px, 0)');
      assert.equal(fake(tip.element).style.transform, 'translate3d(500.00px, 300.00px, 0) translate(-50%, -100%)');
      const written = (): number => e.transforms + e.visibilities;
      const first = written();
      assert.equal(first, 3, 'hidden by add, then shown and placed by the frame');
      for (let f = 2; f < 6; f++) engine.frame(scene, camera, 16 * f);
      assert.equal(written(), first, 'a still frame writes nothing');
      crate.position.set(0.0009, 0, 0); // 0.09 px
      engine.frame(scene, camera, 96);
      assert.equal(written(), first, 'a move of 0.09 px is not written');
      crate.position.set(0.0011, 0, 0); // 0.11 px from the last written place
      engine.frame(scene, camera, 112);
      assert.equal(e.transforms, 2);
      name.enabled = false;
      engine.frame(scene, camera, 128);
      assert.ok(e.style.visibility === 'hidden' && name.visible && !name.enabled);
      crate.position.set(1, 0, 0);
      engine.frame(scene, camera, 144);
      assert.ok(e.transforms === 2 && name.x > 499, 'a disabled label is placed and not written');
      name.enabled = true;
      engine.frame(scene, camera, 160);
      assert.ok((e.style.visibility as string) === 'visible' && e.style.transform.startsWith('translate3d(500.00px, 200.00px'), e.style.transform);
      // A world label moves when its position is written.
      corner.position.y += 1;
      engine.frame(scene, camera, 176);
      assert.ok(Math.abs(corner.y - 200) < 1e-3 && corner.position.y === 1);
      corner.position.set(-1, -1, 0);
      engine.frame(scene, camera, 192);
      assert.ok(Math.abs(corner.x - 300) < 1e-3 && Math.abs(corner.y - 400) < 1e-3);
      scene.destroy();
    });
  });

  test(`${backend}: a removed instance removes its label, also when a new instance takes its slot`, async () => {
    await onBackend(backend, async (engine) => {
      engine.resize(800, 600, 1);
      const scene = await sceneOf(engine);
      const camera = engine.createCamera();
      lookAt(camera, 0, 2, 9, 0, 0, 0);
      const crate = scene.add(0), other = scene.add(0);
      const container = new FakeContainer();
      const labels = createLabels(scene, { container: box(container) });
      const name = labels.add(el(), { follow: crate }), keep = labels.add(el(), { follow: other }), e = fake(name.element);
      engine.frame(scene, camera, 16);
      const x = name.x, y = name.y;
      assert.ok(name.visible && !name.removed && Number(labels.count) === 2);
      crate.remove();
      engine.frame(scene, camera, 32);
      assert.ok(name.removed && !name.visible && Number(e.removed) === 1 && !container.children.has(e) && Number(labels.count) === 1);
      // A new instance in the freed slot, with another handle: the label stays removed.
      const mask = scene.internal.dynamic.slotMask, taken: number[] = [];
      let next = scene.add(0);
      while ((next._handle & mask) !== (crate._handle & mask) && taken.length < 64) { taken.push(next._handle); next = scene.add(0); }
      assert.ok((next._handle & mask) === (crate._handle & mask) && next !== crate, 'the new instance takes the slot');
      engine.frame(scene, camera, 40);
      assert.ok(name.removed && Number(labels.count) === 1);
      assert.ok(name.x === x && name.y === y, 'a removed label keeps its last place');
      assert.ok(keep.visible && !keep.removed);
      assert.throws(() => { name.position.x = 1; }, /label: the label was removed/);
      assert.throws(() => { name.enabled = false; }, /label: the label was removed/);
      // Its element may go to a new label; its slot is used again.
      const again = labels.add(name.element, { follow: next });
      engine.frame(scene, camera, 48);
      assert.ok(again.visible && container.children.has(e) && Number(labels.count) === 2);
      again.remove();
      again.remove();
      assert.ok(again.removed && Number(e.removed) === 2 && Number(labels.count) === 1);
      scene.destroy();
    });
  });

  test(`${backend}: a destroyed scene removes its labels; a scene has one set of labels at a time`, async () => {
    await onBackend(backend, async (engine) => {
      const scene = await sceneOf(engine);
      const container = new FakeContainer();
      const labels = createLabels(scene, { container: box(container) });
      const name = labels.add(el(), { position: [0, 1, 0] });
      assert.throws(() => createLabels(scene, { container: box(container) }), /createLabels: the scene has labels already/);
      labels.remove();
      labels.remove();
      assert.ok(name.removed && container.children.size === 0 && container.removed === 0, 'the game\'s container stays');
      assert.throws(() => labels.add(el()), /labels\.add: the labels were removed/);
      const second = createLabels(scene, { container: box(container) });
      const other = second.add(el());
      engine.frame(scene, engine.createCamera(), 16);
      scene.destroy();
      assert.ok(other.removed && container.children.size === 0);
      assert.throws(() => second.add(el()), /labels\.add: the labels were removed/);
      assert.throws(() => createLabels(scene, { container: box(container) }), /createLabels: the scene was destroyed/);
    });
  });
}

test('labels.add refuses options of the wrong kind, naming the option', async () => {
  await onBackend('webgpu', async (engine) => {
    const scene = await sceneOf(engine);
    const crate = scene.add(0);
    const labels = createLabels(scene, { container: box(new FakeContainer()) });
    assert.throws(() => labels.add(el(), { follow: crate, position: [0, 1, 0] }), /a label that follows an object takes offset, not position/);
    assert.throws(() => labels.add(el(), { offset: [0, 1, 0] }), /a label that follows nothing takes position/);
    const foreign = await sceneOf(engine);
    const other = foreign.add(0);
    assert.throws(() => labels.add(el(), { follow: other }), /follow must be a live instance of this scene/);
    foreign.destroy();
    const removed = scene.add(0);
    removed.remove();
    assert.throws(() => labels.add(el(), { follow: removed }), /follow must be a live instance of this scene/);
    assert.throws(() => labels.add(el(), { follow: 77 as never }), /follow must be a live instance of this scene/);
    assert.throws(() => labels.add(el(), { position: [0, Number.NaN, 0] }), /position must be three finite numbers/);
    assert.throws(() => labels.add(el(), { follow: crate, offset: [0, 1] }), /offset must be three finite numbers/);
    assert.throws(() => labels.add(el(), { anchor: [0.5] }), /anchor must be two finite numbers/);
    assert.throws(() => labels.add(null as unknown as HTMLElement), /labels\.add: expected an element/);
    const e = el();
    labels.add(e);
    assert.throws(() => labels.add(e), /the element belongs to a label already/);
    assert.ok(Number(labels.count) === 1);
    assert.throws(() => createLabels({} as Scene), /createLabels: expected a scene from engine\.createScene/);
    assert.throws(() => createLabels(scene, 3 as never), /createLabels: expected an options object/);
    labels.remove();
    // Without a container the canvas must be in a page: a Node canvas is not.
    assert.throws(() => createLabels(scene), /createLabels: the canvas is not in a page; give the labels a container/);
    scene.destroy();
  });
});

test('WebGL 2 projects the full view onto the CSS box even when the drawing buffer is smaller', async () => {
  const gl = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const canvas = new FakeCanvas(gl.gl, 64, 48);
  const engine = await createEngine(canvas.canvas, { backend: 'webgl2', fixedDt: 1 / 60 });
  try {
    engine.resize(64, 48, 1);
    // The fake reads drawingBufferWidth and drawingBufferHeight from its attached size provider.
    (gl.gl as unknown as { __attach(size: { width: number; height: number }): void }).__attach({ width: 32, height: 24 });
    const scene = await sceneOf(engine);
    const camera = engine.createCamera();
    lookAt(camera, 0, 0, 5, 0, 0, 0);
    const tag = createLabels(scene, { container: box(new FakeContainer()) }).add(el(), { position: [0, 0, 0] });
    const list = await engine.prepareViews(scene, [{ camera }]);
    engine.frameViews(scene, list, 16);
    assert.equal(list.rects[0].width, 32);
    assert.equal(canvas.width, 64);
    assert.deepEqual([tag.x, tag.y], [32, 24]);
    list.release();
    scene.destroy();
  } finally { engine.destroy(); }
});

test('a view list moves the labels with its last view that draws into the canvas, inside that view\'s rectangle', async () => {
  const f = installFakeWebGpu();
  try {
    const engine = await createEngine(f.canvas, { fixedDt: 1 / 60 });
    // CSS pixels are half the output pixels: the rectangles are given in output pixels.
    engine.resize(400, 300, 2);
    const scene = await sceneOf(engine);
    const left = engine.createCamera(), right = engine.createCamera();
    lookAt(left, 0, 2, 9, 0, 0, 0);
    lookAt(right, 3, 1, 6, 0, 0.5, 0);
    const labels = createLabels(scene, { container: box(new FakeContainer()) });
    const name = labels.add(el(), { position: [0.25, 0.5, 0] });
    // The halves of the output (the ratio may be capped below 2: knobs.maxDpr).
    const w = f.canvas.width / 2, h = f.canvas.height;
    const list = await engine.prepareViews(scene, [
      { camera: left, rect: { x: 0, y: 0, width: w, height: h } },
      { camera: right, rect: { x: w, y: 0, width: w, height: h } },
    ]);
    engine.frameViews(scene, list, 16);
    // The same place through the right camera, as it stands after the frame, over its half in CSS pixels.
    const a = createAnchors(1), o = anchorOffset(a, addWorldAnchor(a, 0.25, 0.5, 0));
    projectAnchors(a, right, scene.internal.dynamic, 200, 300);
    assert.ok(name.visible && a.out[o + A_VISIBLE] === 1);
    assert.ok(Math.abs(name.x - (200 + a.out[o + A_X])) < 1e-3 && Math.abs(name.y - a.out[o + A_Y]) < 1e-3, `${name.x}, ${name.y}`);
    list.release();
    scene.destroy();
    engine.destroy();
  } finally {
    f.restore();
  }
});

test('a frame of labels allocates nothing: a still camera, and moving objects with their labels disabled', async () => {
  const outputs = await checkAllocationProbe(new URL('./labels-alloc-probe.ts', import.meta.url));
  for (const output of outputs) {
    assert.match(output, /"name":"labels, a still frame","sampledBytes":0,/);
    assert.match(output, /"name":"labels, moving objects, disabled labels","sampledBytes":0,/);
  }
});
