import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createEngine2D, createLabels2D, fitCamera } from '../../src/2d/index.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { runProbe } from '../support/probe-process.ts';
import { commentIndex, productionModule } from '../../tools/production.ts';

const container = { appendChild() {} } as unknown as HTMLElement;
function element(): HTMLElement { return { style: {}, remove() {} } as HTMLElement; }

async function rig(width: number, height: number, dpr: number) {
  const { gl } = createFakeGl();
  const { canvas } = new FakeCanvas(gl, width, height);
  const engine = await createEngine2D(canvas, { backend: 'webgl2' });
  engine.resize(width, height, dpr);
  return { engine, canvas };
}

const close = (actual: number, expected: number, tolerance = 1e-8): void => {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} ≠ ${expected}`);
};

test('fit contains or covers a bounded rectangle, accounts for CSS padding and uses backing pixels for integer zoom', async () => {
  const { engine } = await rig(320, 200, 1.5);
  const camera = engine.createCamera({ pixelSnap: true });
  const point = { x: 0, y: 0 };
  const bounds = { x: -0.13, y: 4.12, width: 110, height: 80 };
  fitCamera(engine, camera, bounds, { padding: 10 });
  close(camera.zoom, 2.25);
  close(engine.worldToScreen(camera, bounds.x, bounds.y, point).y, 10);
  close(engine.worldToScreen(camera, bounds.x + bounds.width, bounds.y + bounds.height, point).y, 190);
  fitCamera(engine, camera, bounds, { mode: 'cover', padding: 10 });
  close(engine.worldToScreen(camera, bounds.x, bounds.y, point).x, 10);
  close(engine.worldToScreen(camera, bounds.x + bounds.width, bounds.y + bounds.height, point).x, 310);
  fitCamera(engine, camera, bounds, { padding: 10, integerZoom: true });
  close(camera.zoom * 1.5, 3);
  assert.throws(() => fitCamera(engine, camera, bounds, { padding: 100 }), /viewport/);
  assert.throws(() => fitCamera(engine, camera, { ...bounds, width: 0 }), /bounds/);
  engine.resize(120, 330, 1.35);
  fitCamera(engine, camera, { ...bounds, width: 1000 }, { integerZoom: true });
  close(camera.zoom, 0.12);
  engine.destroy();
});

test('fitCamera is an import: the development form names it when the old method is called, the production form lacks the text', async () => {
  const { engine } = await rig(320, 200, 1);
  const camera = engine.createCamera();
  assert.throws(() => (engine as unknown as { fitCamera(): void }).fitCamera(), /fitCamera is now an import: fitCamera\(engine, camera, bounds, options\)/);
  assert.throws(() => fitCamera({} as never, camera, { x: 0, y: 0, width: 1, height: 1 }), /needs an engine from createEngine2D/);
  engine.destroy();
  assert.throws(() => fitCamera(engine, camera, { x: 0, y: 0, width: 1, height: 1 }), /destroyed/);
  const root = new URL('../../', import.meta.url).pathname, file = 'src/2d/engine.ts';
  const source = readFileSync(root + file, 'utf8'), production = productionModule(source, file, commentIndex(root));
  assert.ok(source.includes('fitCamera is now an import'));
  assert.ok(!production.includes('fitCamera is now') && !production.includes('.fitCamera ='), 'production form');
});

test('clamp respects exact world edges and centers a smaller axis with pixel snapping', async () => {
  const { engine } = await rig(101, 240, 1.375);
  const camera = engine.createCamera({ x: 300, y: -300, zoom: 2, pixelSnap: true });
  const bounds = { x: 6.123, y: -3.4, width: 110, height: 20 };
  const point = { x: 0, y: 0 };
  engine.clampCamera(camera, bounds);
  const edge = engine.worldToScreen(camera, bounds.x + bounds.width, bounds.y + bounds.height * 0.5, point);
  assert.ok(edge.x >= 101 && edge.x < 102);
  close(edge.y, 120);
  const x = camera.x, y = camera.y;
  engine.clampCamera(camera, bounds);
  close(camera.x, x);
  close(camera.y, y);
  engine.clampCamera(camera, { ...bounds, width: 50.5 });
  close(engine.worldToScreen(camera, bounds.x, 0, point).x, 0);
  engine.destroy();
});

test('anchored zoom, picking and anchor projection agree through pan, zoom and fractional backing sizes', async () => {
  const { engine } = await rig(741, 395, 1.35);
  const camera = engine.createCamera();
  const scene = engine.createScene();
  const anchor = createLabels2D(scene, { container }).add(element(), { position: [0, 0] });
  const point = { x: 0, y: 0 }, world = { x: 0, y: 0 };
  for (const snap of [false, true]) {
    camera.pixelSnap = snap;
    for (const [width, height, dpr] of [[741, 395, 1.35], [391, 739, 1.2], [391, 739, 1.75]]) {
      engine.resize(width, height, dpr);
      camera.setView(102.26, 61.35);
      const x = width * 0.73, y = height * 0.38;
      engine.screenToWorld(camera, x, y, world);
      anchor.position.set(world.x, world.y);
      for (let i = 0; i < 80; i++) {
        engine.zoomCameraAt(camera, x, y, 0.5 + i * 0.057);
        engine.worldToScreen(camera, world.x, world.y, point);
        close(point.x, x, 0.25);
        close(point.y, y, 0.25);
        engine.render(scene, camera);
        assert.ok(anchor.visible);
        close(anchor.x, point.x, 0.25);
        close(anchor.y, point.y, 0.25);
      }
    }
  }
  const phaseX = camera.snapPhaseX, phaseY = camera.snapPhaseY;
  engine.resize(403, 721, 1.4);
  engine.worldToScreen(camera, world.x, world.y, point);
  engine.render(scene, camera);
  close(anchor.x, point.x, 0.25);
  close(anchor.y, point.y, 0.25);
  close(camera.snapPhaseX, phaseX);
  close(camera.snapPhaseY, phaseY);
  camera.setView(camera.x, camera.y);
  assert.equal(camera.snapPhaseX, 0);
  assert.equal(camera.snapPhaseY, 0);
  assert.throws(() => engine.zoomCameraAt(camera, 100, 100, -1), /positive zoom/);
  engine.destroy();
});

test('labels follow sprite and group poses and release their elements', async () => {
  const { engine } = await rig(100, 100, 1.5);
  const scene = engine.createScene(), other = engine.createScene();
  const camera = engine.createCamera({ x: 50, y: 50 });
  const texture = engine.createTexture({ width: 1, height: 1 });
  const group = scene.addGroup();
  group.x = 50; group.y = 25; group.scale = 2; group.rotation = Math.PI / 2;
  const sprite = group.addSprite({ texture, x: 4, y: 3 });
  sprite.scale = 3;
  const labels = createLabels2D(scene, { container });
  assert.throws(() => labels.add(element(), { follow: other.addSprite({ texture }) }), /live sprite/);
  assert.throws(() => labels.add(element(), { position: [2] }), /two finite/);
  const outside = labels.add(element(), { position: [-0.2, 0] });
  const name = labels.add(element(), { follow: sprite, offset: [1, 0] });
  engine.render(scene, camera);
  assert.equal(outside.visible, false);
  assert.equal(name.visible, true);
  close(name.x, 44); close(name.y, 39);
  sprite.rotation = Math.PI / 2;
  engine.render(scene, camera);
  close(name.x, 38); close(name.y, 33);
  sprite.remove();
  scene.addSprite({ texture });
  engine.render(scene, camera);
  assert.ok(name.removed);
  scene.destroy();
  assert.ok(outside.removed);
  engine.destroy();
});

test('numeric origin placement and nested output setters keep camera coordinates', async () => {
  const { engine } = await rig(320, 200, 1.5);
  const camera = engine.createCamera({ pixelSnap: true });
  const other = engine.createCamera({ x: 2, y: 1 });
  const origin = camera.setScreenOrigin;
  let received: number[] = [];
  camera.setScreenOrigin = (...args) => { received = args; origin.call(camera, ...args); };
  fitCamera(engine, camera, { x: 0, y: 0, width: 160, height: 100 });
  assert.deepEqual(received, [0, 0, 2, 320, 200, 480, 300]);

  const ordinary = engine.worldToScreen(camera, 13.5, 7.25, { x: 0, y: 0 });
  const out = { set x(value: number) {
    close(value, ordinary.x);
    engine.worldToScreen(other, 24.5, 11.5, { x: 0, y: 0 });
  }, y: 0 };
  engine.worldToScreen(camera, 13.5, 7.25, out);
  close(out.y, ordinary.y);
  engine.destroy();
});

test('fractional camera transforms have no sampled steady-state allocations', async () => {
  const script = fileURLToPath(new URL('./camera-alloc-probe.ts', import.meta.url));
  const flags = ['--expose-gc', '--no-concurrent-recompilation', '--no-concurrent-osr', '--no-concurrent-sparkplug'];
  for (const extra of [[], ['--max-inlined-bytecode-size=100'], ['--max-inlined-bytecode-size-cumulative=0']]) {
    const run = await runProbe([...flags, ...extra, script]);
    assert.equal(run.status, 0, `${extra.join(' ') || 'default flags'}: ${run.stderr || run.signal || 'camera allocation probe failed'}`);
  }
});

test('start reports step and elapsed seconds and stop inside update cancels the next frame', async t => {
  const { engine } = await rig(80, 60, 1);
  const camera = engine.createCamera(), scene = engine.createScene();
  let callback: FrameRequestCallback | undefined, scheduled = 0;
  const request = Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame');
  const cancel = Object.getOwnPropertyDescriptor(globalThis, 'cancelAnimationFrame');
  t.after(() => {
    engine.destroy();
    if (request) Object.defineProperty(globalThis, 'requestAnimationFrame', request);
    else Reflect.deleteProperty(globalThis, 'requestAnimationFrame');
    if (cancel) Object.defineProperty(globalThis, 'cancelAnimationFrame', cancel);
    else Reflect.deleteProperty(globalThis, 'cancelAnimationFrame');
  });
  globalThis.requestAnimationFrame = fn => { callback = fn; return ++scheduled; };
  globalThis.cancelAnimationFrame = () => { callback = undefined; };
  const seen: number[] = [];
  engine.start(scene, camera, (dt, elapsed) => {
    seen.push(dt, elapsed);
    if (elapsed === 0.05) engine.stop();
  });
  callback!(500);
  callback!(520);
  callback!(550);
  assert.deepEqual(seen, [0, 0, 0.02, 0.02, 0.03, 0.05]);
  assert.equal(scheduled, 3);
  scene.destroy();
  assert.throws(() => engine.start(scene, camera), /destroyed/);
});
