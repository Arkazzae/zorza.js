// zorzajs/css3d through the engine on both backends, over a fake page. Screen places are worked out by hand: a camera
// 5 m in front of the origin with a 90 degree field of view over 800 × 400 puts 40 CSS pixels on a metre at the origin's
// depth, and 200 / d pixels on a metre at depth d. What a browser does with the matrices is checked by
// examples/css3d-check.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt, type Camera, type Engine, type Scene, type SceneOptions } from '../../src/engine.ts';
import { createLabels } from '../../src/index.ts';
import { createPanels, type Panel, type PanelOptions, type Panels, type PanelsOptions } from '../../src/css3d/index.ts';
import { facesViewer, matrixCss } from '../../src/css3d/matrix.ts';
import { installFakeWebGpu } from '../render/fakes.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { checkAllocationProbe } from '../allocations/flag-sets.ts';
import { FakeElement, FakeResizeObserver, container, installFakeDom, matrixOf, onScreen } from './fake-dom.ts';

const quad = buildMesh({ name: 'quad', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3] });

const html = (e: FakeElement): HTMLElement => e as unknown as HTMLElement;
const SIZE = { width: 200, height: 200 } as const;
/** A quarter turn's half-angle sine. */
const HALF = Math.SQRT1_2;

interface World {
  engine: Engine;
  scene: Scene;
  camera: Camera;
  host: FakeElement;
  canvas: HTMLCanvasElement;
  draw(): void;
  panels(options?: PanelsOptions): Panels;
  add(panels: Panels, options?: Partial<PanelOptions>): { panel: Panel; element: FakeElement };
}

async function onBackend(backend: 'webgpu' | 'webgl2', use: (world: World) => Promise<void>, options: SceneOptions = {}): Promise<void> {
  const restore = installFakeDom();
  let done = (): void => {};
  let engine: Engine;
  let canvas: HTMLCanvasElement;
  if (backend === 'webgpu') {
    const f = installFakeWebGpu({ width: 800, height: 400 });
    canvas = f.canvas;
    engine = await createEngine(canvas, { fixedDt: 1 / 60 });
    done = () => f.restore();
  } else {
    const gl = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
    canvas = new FakeCanvas(gl.gl, 800, 400).canvas;
    engine = await createEngine(canvas, { backend: 'webgl2', fixedDt: 1 / 60 });
  }
  try {
    engine.resize(800, 400, 1);
    const scene = await engine.createScene({ meshes: [quad], materials: [{ name: 'paint' }] }, options);
    const camera = engine.createCamera({ fovY: Math.PI / 2, near: 0.1, far: 100 });
    lookAt(camera, 0, 0, 5, 0, 0, 0);
    const host = container();
    let now = 0;
    await use({
      engine, scene, camera, host, canvas,
      draw: () => engine.frame(scene, camera, now += 16),
      panels: (o = {}) => createPanels(scene, { container: html(host), ...o }),
      add(panels, o = {}) {
        const element = new FakeElement();
        return { panel: panels.add(html(element), { ...SIZE, ...o } as PanelOptions), element };
      },
    });
  } finally {
    engine.destroy();
    done();
    restore();
  }
}

const near = (actual: number, expected: number, within = 1e-3): void => assert.ok(Math.abs(actual - expected) <= within, `${actual} is not ${expected}`);
const at = (e: FakeElement, u: number, v: number, x: number, y: number): void => {
  const p = onScreen(e, u, v);
  near(p[0], x); near(p[1], y);
};

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: corners land where the camera puts them, turned, nested, perspective and orthographic`, async () => {
    await onBackend(backend, async (w) => {
      const panels = w.panels();
      // 2 m square at 1 cm a pixel.
      const flat = w.add(panels);
      // A quarter turn about +Y, a metre to the left, so that it faces the camera's side: its right edge goes to z = −1,
      // 6 m from the camera, its left edge to z = +1, 4 m from it.
      const turned = w.add(panels, { position: [-1, 0, 0], quaternion: [0, HALF, 0, HALF] });
      // In the turned panel's frame 1 m along its x is 1 m away from the camera; the child turns back to face it.
      const child = w.add(panels, { parent: turned.panel, position: [1, 0, 0], quaternion: [0, -HALF, 0, HALF] });
      w.draw();
      at(flat.element, 0, 0, 360, 160);
      at(flat.element, 200, 200, 440, 240);
      // 200 / d pixels a metre at depth d.
      at(turned.element, 200, 0, 400 - 200 / 6, 200 - 200 / 6);
      at(turned.element, 0, 0, 400 - 200 / 4, 200 - 200 / 4);
      // Centre (−1, 0, −1), 6 m away.
      at(child.element, 0, 0, 400 - 400 / 6, 200 - 200 / 6);
      at(child.element, 200, 200, 400, 200 + 200 / 6);
      // The browser sorts by z/w: the nearer centre is larger.
      const depth = (e: FakeElement): number => {
        const m = matrixOf(e);
        return (m[2] * 100 + m[6] * 100 + m[14]) / (m[3] * 100 + m[7] * 100 + m[15]);
      };
      assert.ok(depth(flat.element) > depth(child.element));
      w.camera.projection = 'orthographic';
      w.camera.height = 10;
      w.draw();
      // Orthographic, 10 m high: 40 pixels a metre at every depth.
      at(child.element, 0, 0, 320, 160);
      at(child.element, 200, 200, 400, 240);
    });
  });

  test(`${backend}: a panel follows an instance through its turn, scale, per-axis scale and removal`, async () => {
    await onBackend(backend, async (w) => {
      const panels = w.panels();
      const box = w.scene.add(0);
      box.position.set(1, 0, 0);
      // A quarter turn about +Z: the object's x points up.
      box.quaternion.set(0, 0, HALF, HALF);
      box.scale = 0.5;
      const p = w.add(panels, { follow: box, offset: [2, 0, 0] });
      const nested = w.add(panels, { parent: p.panel });
      w.draw();
      // 2 · 0.5 m up from (1, 0, 0): the centre at (440, 160). The square is 1 m, and its right edge is up.
      at(p.element, 100, 100, 440, 160);
      at(p.element, 200, 100, 440, 140);
      at(p.element, 100, 0, 420, 160);
      at(nested.element, 200, 100, 440, 140);
      // Stretched three times along the object's x, which is up here: the offset and the width both stretch.
      box.scale = [1.5, 0.5, 0.5];
      w.draw();
      at(p.element, 100, 100, 440, 80);
      at(p.element, 200, 100, 440, 20);
      at(p.element, 100, 0, 420, 80);
      box.remove();
      w.draw();
      assert.ok(p.panel.removed && nested.panel.removed);
      assert.equal(p.element.parentNode, null);
      assert.equal(nested.element.parentNode, null);
      assert.equal(panels.count, 0);
    }, { stretch: true });
  });

  test(`${backend}: a mirrored object keeps the panel's front on its +Z and its content unmirrored`, async () => {
    await onBackend(backend, async (w) => {
      const panels = w.panels();
      const box = w.scene.add(0);
      const p = w.add(panels, { follow: box, offset: [0, 0, 0.5] });
      // Scale, the camera's side that sees the front, and where the element's corner (0, 0) lands. The panel's centre is
      // 0.5 m from the origin towards that side, 4.5 m from the camera: the 2 m square is 400 / 4.5 pixels wide.
      const half = 200 / 4.5;
      const cases = [
        [[-1, 1, 1], 5, 400 - half, 200 - half],
        [[1, 1, -1], -5, 400 - half, 200 - half],
        // Upside down along y, front still +Z: a half turn in the screen's plane.
        [[1, -1, 1], 5, 400 + half, 200 + half],
        [[-1, -1, -1], -5, 400 + half, 200 + half],
      ] as const;
      for (const [scale, z, x, y] of cases) {
        box.scale = [...scale];
        lookAt(w.camera, 0, 0, -z, 0, 0, 0);
        w.draw();
        assert.ok(!p.panel.visible, `${scale} from the back`);
        lookAt(w.camera, 0, 0, z, 0, 0, 0);
        w.draw();
        assert.ok(p.panel.visible, `${scale} from the front`);
        at(p.element, 0, 0, x, y);
      }
    }, { stretch: true });
  });

  test(`${backend}: panels cover a canvas the page shows at another size than the engine's viewport`, async () => {
    await onBackend(backend, async (w) => {
      // 800 × 400 to the engine, 1600 × 800 CSS pixels on the page.
      const host = container(1600, 800), panels = w.panels({ container: html(host) });
      const p = w.add(panels);
      w.draw();
      const box = panels.container.style;
      assert.deepEqual([box.width, box.height], ['1600px', '800px']);
      at(p.element, 100, 100, 800, 400);
      // A view list without a view of the panels' own: they follow its last canvas view, the right half.
      const list = await w.engine.prepareViews(w.scene, [{ camera: w.camera, rect: { x: 400, y: 0, width: 400, height: 400 } }]);
      w.engine.frameViews(w.scene, list, 1000);
      assert.deepEqual([box.left, box.width, box.height], ['800px', '800px', '800px']);
    });
  });

  test(`${backend}: hidden objects, groups and parents hide their panels, from pointer and focus too`, async () => {
    await onBackend(backend, async (w) => {
      const panels = w.panels();
      const box = w.scene.add(0);
      const group = w.scene.createGroup({ position: [1, 0, 0] });
      const inner = w.scene.createGroup({ parent: group });
      inner.quaternion.set(0, 0, HALF, HALF);
      group.scale = 2;
      const a = w.add(panels, { follow: box });
      const child = w.add(panels, { parent: a.panel });
      const b = w.add(panels, { follow: inner, offset: [0.5, 0, 0] });
      w.draw();
      assert.deepEqual([a.element.style.visibility, child.element.style.visibility, b.element.style.visibility], ['visible', 'visible', 'visible']);
      // Twice the size, turned: 0.5 m of offset is 1 m up from (1, 0, 0), and the 2 m square is 4 m.
      at(b.element, 100, 100, 440, 160);
      at(b.element, 200, 100, 440, 80);
      box.visible = false;
      group.visible = false;
      w.draw();
      assert.deepEqual([a.element.style.visibility, child.element.style.visibility, b.element.style.visibility], ['hidden', 'hidden', 'hidden']);
      assert.ok(!a.panel.visible && !a.panel.removed);
      box.visible = true;
      group.visible = true;
      w.draw();
      assert.deepEqual([a.element.style.visibility, child.element.style.visibility, b.element.style.visibility], ['visible', 'visible', 'visible']);
      a.panel.enabled = false;
      w.draw();
      assert.deepEqual([a.element.style.visibility, child.element.style.visibility], ['hidden', 'hidden']);
      assert.ok(inner.remove() && !inner.alive);
      w.draw();
      assert.ok(b.panel.removed);
    }, { groups: true });
  });

  test(`${backend}: behind the camera or turned away hides; partly behind shows`, async () => {
    await onBackend(backend, async (w) => {
      const panels = w.panels();
      const behind = w.add(panels, { position: [0, 0, 8] });
      const away = w.add(panels, { quaternion: [0, 1, 0, 0] });
      // A 2 × 20 m floor strip from 5 m behind the camera's plane to 15 m ahead of it.
      const floor = w.add(panels, { height: 2000, position: [0, -1, 0], quaternion: [-HALF, 0, 0, HALF] });
      w.draw();
      assert.deepEqual([behind.element.style.visibility, away.element.style.visibility, floor.element.style.visibility], ['hidden', 'hidden', 'visible']);
      assert.equal(behind.element.transforms, 0);
      // Seen from behind the turned panel shows its front.
      lookAt(w.camera, 0, 0, -5, 0, 0, 0);
      w.draw();
      assert.equal(away.element.style.visibility, 'visible');
    });
  });

  test(`${backend}: a still scene writes nothing; a moved panel writes its transform alone`, async () => {
    await onBackend(backend, async (w) => {
      const panels = w.panels();
      const a = w.add(panels), b = w.add(panels, { position: [1, 0, 0] });
      w.draw();
      const count = (): number[] => [a.element.transforms, a.element.visibilities, b.element.transforms, b.element.visibilities];
      const box = panels.container as unknown as FakeElement;
      const boxStyle = JSON.stringify({ ...box.style });
      const before = count();
      w.draw();
      w.draw();
      assert.deepEqual(count(), before);
      b.panel.position[0] = 2;
      w.draw();
      assert.deepEqual(count(), [before[0], before[1], before[2] + 1, before[3]]);
      assert.equal(JSON.stringify({ ...box.style }), boxStyle);
      lookAt(w.camera, 0, 0, 6, 0, 0, 0);
      w.draw();
      assert.deepEqual(count(), [before[0] + 1, before[1], before[2] + 2, before[3]]);
    });
  });

  test(`${backend}: the canvas size and the safe area move the panels with the picture`, async () => {
    await onBackend(backend, async (w) => {
      const panels = w.panels();
      const p = w.add(panels);
      w.draw();
      // A fraction of a pixel that the engine's own size rounds away.
      w.host.rect = { left: 0, top: 0, width: 800.5, height: 400.25 };
      for (const o of FakeResizeObserver.live) o.run();
      w.draw();
      const k = 400.25 / 400;
      at(p.element, 100, 100, 800.5 / 2, 400.25 / 2);
      at(p.element, 200, 100, 800.5 / 2 + 40 * k, 400.25 / 2);
      w.host.rect = { left: 0, top: 0, width: 800, height: 400 };
      for (const o of FakeResizeObserver.live) o.run();
      // A safe area: the view's centre moves to the area's, here the right half.
      w.camera.safeArea = { x: 400, y: 0, width: 400, height: 400 };
      w.draw();
      at(p.element, 100, 100, 600, 200);
    });
  });

  test(`${backend}: one set of panels per canvas view, by list index or camera and rectangle`, async () => {
    await onBackend(backend, async (w) => {
      const second = w.engine.createCamera({ projection: 'orthographic', height: 10, near: 0.1, far: 100 });
      lookAt(second, 0, 0, 5, 0, 0, 0);
      const list = await w.engine.prepareViews(w.scene, [
        { camera: w.camera, rect: { x: 0, y: 0, width: 400, height: 400 } },
        { camera: second, rect: { x: 400, y: 0, width: 400, height: 400 } },
      ]);
      const left = w.panels({ view: { list, index: 0 } }), right = w.panels({ view: { list, index: 1 } });
      const a = w.add(left), b = w.add(right);
      w.engine.frameViews(w.scene, list, 16);
      // Each square view: 40 px to the metre at the origin, about its own middle.
      at(a.element, 100, 100, 200, 200);
      at(a.element, 200, 100, 240, 200);
      at(b.element, 200, 100, 240, 200);
      const boxOf = (p: Panels): string[] => { const s = (p.container as unknown as FakeElement).style; return [s.left ?? '0px', s.top ?? '0px', s.width, s.height]; };
      assert.deepEqual(boxOf(left), ['0px', '0px', '400px', '400px']);
      assert.deepEqual(boxOf(right), ['400px', '0px', '400px', '400px']);
      assert.throws(() => w.panels({ view: { list, index: 1 } }), /panels for this view already/);
      assert.throws(() => left.setView({ list, index: 1 }), /other panels for this view/);
      assert.throws(() => w.panels({ view: { list, index: 2 } }), /out of range/);
      // A rectangle and a camera instead of a list, in output pixels.
      right.setView({ camera: second, rect: { x: 200, y: 100, width: 200, height: 200 } });
      w.engine.frameViews(w.scene, list, 32);
      assert.deepEqual(boxOf(right), ['200px', '100px', '200px', '200px']);
      list.release();
      w.draw();
      assert.equal((a.element.parentNode as FakeElement).style.display, 'none');
      assert.ok(!a.panel.visible);
    });
  });

  test(`${backend}: the panels and the labels of a scene live together, whichever comes first`, async () => {
    for (const labelsFirst of [true, false]) {
      await onBackend(backend, async (w) => {
        const tag = new FakeElement();
        const make = () => createLabels(w.scene, { container: html(container()) });
        let labels = labelsFirst ? make() : null;
        const panels = w.panels();
        labels ??= make();
        labels.add(html(tag), { position: [0, 0, 0] });
        const p = w.add(panels);
        w.draw();
        assert.equal(tag.style.transform, 'translate3d(400.00px, 200.00px, 0) translate(-50%, -50%)');
        assert.equal(p.element.style.visibility, 'visible');
        assert.throws(() => createLabels(w.scene, { container: html(container()) }), /has labels already/);
        labels.remove();
        w.draw();
        assert.equal(p.element.style.visibility, 'visible');
        createLabels(w.scene, { container: html(container()) }).add(html(tag), { position: [0, 0, 0] });
        panels.remove();
        assert.equal(p.element.parentNode, null);
        w.draw();
        assert.equal(tag.style.visibility, 'visible');
        assert.throws(() => createLabels(w.scene, { container: html(container()) }), /has labels already/);
      });
    }
  });

  test(`${backend}: destroying the scene or the engine leaves nothing in the page; another scene hides the panels`, async () => {
    for (const end of ['scene', 'engine'] as const) {
      await onBackend(backend, async (w) => {
        const panels = w.panels();
        const p = w.add(panels);
        const tag = new FakeElement();
        createLabels(w.scene, { container: html(container()) }).add(html(tag));
        w.draw();
        const other = await w.engine.createScene({ meshes: [quad], materials: [{ name: 'paint' }] });
        w.engine.frame(other, w.camera, 100);
        assert.ok(!p.panel.visible);
        assert.equal((p.element.parentNode as FakeElement).style.display, 'none');
        w.draw();
        assert.ok(p.panel.visible);
        if (end === 'scene') w.scene.destroy(); else w.engine.destroy();
        assert.ok(p.panel.removed);
        assert.equal(p.element.parentNode, null);
        assert.equal(tag.parentNode, null);
        assert.equal(w.host.children.length, 0);
        assert.equal(FakeResizeObserver.live.size, 0);
        assert.throws(() => w.add(panels), /panels were removed/);
        if (end === 'scene') assert.throws(() => w.panels(), /scene was destroyed/);
      });
    }
  });
}

test('without a container the box goes after the canvas, over its content box', async () => {
  await onBackend('webgpu', async (w) => {
    const page = new FakeElement(), canvas = w.canvas as unknown as FakeElement;
    assert.throws(() => createPanels(w.scene), /canvas is not in a page/);
    // The engine's fake canvas is no element: give it what a canvas in a page has.
    Object.assign(canvas, {
      getBoundingClientRect: () => ({ left: 30, top: 20, width: 814, height: 406 }),
      parentNode: page,
      computed: { position: 'fixed', 'border-left-width': '3px', 'border-right-width': '3px', 'border-top-width': '2px', 'border-bottom-width': '2px', 'padding-left': '4px', 'padding-right': '4px', 'padding-top': '1px', 'padding-bottom': '1px' },
      after: (box: FakeElement) => { page.appendChild(box); },
    });
    const panels = createPanels(w.scene);
    const p = w.add(panels);
    w.draw();
    const box = page.children[0];
    assert.deepEqual([box.style.position, box.style.left, box.style.top, box.style.width, box.style.height], ['fixed', '37px', '23px', '800px', '400px']);
    at(p.element, 100, 100, 400, 200);
    panels.remove();
    assert.equal(page.children.length, 0);
  });
});

test('bad input is refused with a message', async () => {
  await onBackend('webgpu', async (w) => {
    const panels = w.panels();
    const { panel, element } = w.add(panels);
    const bad = (options: unknown, message: RegExp): void => assert.throws(() => panels.add(html(new FakeElement()), options as PanelOptions), message);
    assert.throws(() => panels.add(html(element), SIZE), /belongs to a panel already/);
    assert.throws(() => panels.add(null as never, SIZE), /expected an element/);
    bad(undefined, /width and height/);
    bad({ width: 0, height: 1 }, /positive numbers/);
    bad({ width: 1, height: Infinity }, /positive numbers/);
    bad({ ...SIZE, unit: 0 }, /unit/);
    bad({ ...SIZE, position: [0, Number.NaN, 0] }, /position/);
    bad({ ...SIZE, quaternion: [0, 0, 0, 0] }, /quaternion/);
    bad({ ...SIZE, offset: [0, 0, 0] }, /takes position/);
    const box = w.scene.add(0);
    bad({ ...SIZE, follow: box, position: [0, 0, 0] }, /takes offset/);
    bad({ ...SIZE, follow: box, parent: panel }, /not both/);
    bad({ ...SIZE, follow: {} }, /live object/);
    box.remove();
    bad({ ...SIZE, follow: box }, /live object/);
    assert.throws(() => { panel.unit = -1; }, /unit/);
    assert.throws(() => w.panels(), /panels for this view already/);
    assert.throws(() => createPanels({} as never), /expected a scene/);
    assert.throws(() => createPanels(w.scene, { container: 1 as never, view: { camera: w.camera, rect: { x: 0, y: 0, width: 1, height: 1 } } }), /container must be an element/);
    assert.throws(() => w.panels({ view: { camera: w.camera, rect: { x: 0, y: 0, width: 0, height: 1 } } }), /positive size/);
    panel.remove();
    panel.remove();
    bad({ ...SIZE, parent: panel }, /live panel/);
    panels.remove();
    panels.remove();
  });
});

test('in a worker or in Node, without a DOM, it is refused', () => {
  assert.equal(typeof document, 'undefined');
  assert.throws(() => createPanels({} as never), /need a page \(a DOM\).*not in a worker/s);
});

test('matrix3d holds 16 numbers column by column, and a matrix that is not finite shows nothing', () => {
  const m = Float64Array.from({ length: 16 }, (_, i) => i + 0.5);
  m[3] = 1e-12;
  assert.equal(matrixCss(m), 'matrix3d(0.5,1.5,2.5,0,4.5,5.5,6.5,7.5,8.5,9.5,10.5,11.5,12.5,13.5,14.5,15.5)');
  assert.equal(facesViewer(new Float64Array(16).fill(Number.NaN), Float64Array.of(1, 1)), false);
});

test('the frame allocates nothing while nothing moves, with and without followed objects', async () => {
  await checkAllocationProbe(new URL('./panels-alloc-probe.ts', import.meta.url));
});
