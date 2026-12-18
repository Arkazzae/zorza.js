import { createAnchors, addInstanceAnchor, projectAnchors, addWorldAnchor } from '../../src/ui/anchors.ts';
// createLabels in Chrome, on the backend of ?backend= (webgpu or webgl2), at the page's device pixel ratio: each label's
// element stands where the anchor of the same place says, measured with getBoundingClientRect against the canvas's own
// rectangle. The canvas sits off the page's origin. The places: world places, an instance turned and scaled, its child,
// and an instance with a per-axis scale; the anchors [0.5, 0.5] (the default), [0.5, 1] and [0, 0]. First with the
// `<div>` createLabels puts after the canvas, then with a container the page gives. Then the scene is destroyed and every
// element and the `<div>` must be gone from the page.
import { createEngine, lookAt, type Scene } from '../../src/engine.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createLabels, type Label, type Labels } from '../../src/index.ts';
import { anchorOffset, A_VISIBLE, A_X, A_Y } from '../../src/ui/anchors.ts';
import { check, checks, fail, finishChecks, harness } from '../lifecycle/harness.ts';

const params = new URLSearchParams(location.search);
const backend = params.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
/** Allowed difference, CSS pixels: an element is not written again for a move of up to 0.1 px, and is written to 0.01 px. */
const TOLERANCE = 0.12;
const TAG_W = 40, TAG_H = 16;

const box = buildMesh({ name: 'box', positions: [-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0], indices: [0, 1, 2, 0, 2, 3] });
const floor = buildMesh({ name: 'floor', positions: [-6, 0, -6, 6, 0, -6, 6, 0, 6, -6, 0, 6], indices: [0, 2, 1, 0, 3, 2] });

interface Pair { readonly label: Label; readonly anchor: number; readonly ax: number; readonly ay: number }

async function main(): Promise<void> {
  const canvas = document.getElementById('view') as HTMLCanvasElement;
  const engine = await createEngine(canvas, { backend, fixedDt: 1 / 60, onError: fail });
  harness.stats = { backend: engine.backend, dpr: devicePixelRatio, checks, checksDone: false };
  engine.resize(canvas.clientWidth, canvas.clientHeight, devicePixelRatio);
  const scene = await engine.createScene({ meshes: [box, floor], materials: [{ name: 'paint' }], statics: [{ mesh: 1 }] }, { stretch: true });
  const camera = engine.createCamera();
  lookAt(camera, 2, 4, 9, 0, 0.5, 0);
  const reference = createAnchors();
  const parent = scene.add(0), child = scene.add(0), stretched = scene.add(0);
  child.position.set(1.5, 0.5, 0); child.scale = 0.75; child.quaternion.set(0, 0, Math.SQRT1_2, Math.SQRT1_2); child.parent = parent;
  stretched.position.set(-2.5, 1, 1); stretched.quaternion.set(0, 0.3826834323650898, 0, 0.9238795325112867); stretched.scale = 1;
  stretched.scale.set(1, 2, 0.5);

  /** Adds a label per place, each with an anchor of the same place. */
  const labelAll = (labels: Labels): Pair[] => {
    const pairs: Pair[] = [];
    const tag = (): HTMLElement => {
      const e = document.createElement('div');
      e.className = 'tag';
      return e;
    };
    const add = (anchor: number, options: Parameters<Labels['add']>[1], ax = 0.5, ay = 0.5): void => {
      pairs.push({ label: labels.add(tag(), { ...options, anchor: [ax, ay] }), anchor, ax, ay });
    };
    add(addInstanceAnchor(reference, parent._handle, 0, 0.8, 0), { follow: parent, offset: [0, 0.8, 0] }, 0.5, 1);
    add(addInstanceAnchor(reference, child._handle, 0.25, 0.5, 0), { follow: child, offset: [0.25, 0.5, 0] });
    add(addInstanceAnchor(reference, stretched._handle, 0.5, 0.5, 0), { follow: stretched, offset: [0.5, 0.5, 0] }, 0, 0);
    add(addWorldAnchor(reference, 0, 0, 0), { position: [0, 0, 0] });
    add(addWorldAnchor(reference, 3, 2, -2), { position: [3, 2, -2] }, 0.5, 1);
    add(addWorldAnchor(reference, 30, 0, 0), { position: [30, 0, 0] }); // beside the view
    return pairs;
  };

  /** Frames with the objects moving; after each, every element against its anchor. */
  const compare = (what: string, pairs: Pair[], from: number): void => {
    let worst = 0, shown = 0, wrongState = 0;
    for (let f = 0; f < 12; f++) {
      const t = f / 12;
      parent.position.set(Math.sin(t * 3) * 1.5, 0.5, Math.cos(t * 2)); parent.quaternion.set(0, Math.sin(t), 0, Math.cos(t)); parent.scale = 1 + t * 0.5;
      stretched.scale.set(1 + t, 2 - t, 0.5);
      engine.frame(scene, camera, (from + f) * 16);
      const canvasBox = canvas.getBoundingClientRect();
      const ox = canvasBox.left + canvas.clientLeft, oy = canvasBox.top + canvas.clientTop;
      projectAnchors(reference, camera, scene.internal.dynamic, canvas.clientWidth, canvas.clientHeight);
    const out = reference.out;
      for (const p of pairs) {
        const o = anchorOffset(reference, p.anchor);
        const visible = out[o + A_VISIBLE] === 1;
        const style = getComputedStyle(p.label.element).visibility;
        if (p.label.visible !== visible || style !== (visible ? 'visible' : 'hidden')) wrongState++;
        if (!visible) continue;
        shown++;
        const r = p.label.element.getBoundingClientRect();
        const x = ox + out[o + A_X] - p.ax * TAG_W, y = oy + out[o + A_Y] - p.ay * TAG_H;
        worst = Math.max(worst, Math.abs(r.left - x), Math.abs(r.top - y), Math.abs(r.width - TAG_W), Math.abs(r.height - TAG_H));
      }
    }
    check(`${what}: every element on its anchor`, worst <= TOLERANCE && shown >= 4 * 12 && wrongState === 0, { worst, shown, wrongState });
  };

  const labels = createLabels(scene);
  const div = labels.container;
  check('the labels\' div follows the canvas', div.parentNode === canvas.parentNode && div.previousElementSibling === canvas
    && getComputedStyle(div).pointerEvents === 'none' && getComputedStyle(div).overflow === 'hidden', {});
  compare('the div after the canvas', labelAll(labels), 1);
  const elements = [...div.children];
  labels.remove();
  check('remove() takes the div and every element out of the page', !div.isConnected && elements.every((e) => !e.isConnected), { left: elements.filter((e) => e.isConnected).length });

  const given = document.getElementById('given')!;
  const mine = createLabels(scene, { container: given });
  compare('a container of the page', labelAll(mine), 20);
  scene.destroy();
  check('a destroyed scene takes its elements out and leaves the page\'s container', given.isConnected && given.childElementCount === 0 && mine.count === 0, { left: given.childElementCount });
  checkCleanup(scene);
  finishChecks();
  // The runner waits for frames to advance after ready.
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

function checkCleanup(scene: Scene): void {
  check('the destroyed scene has no labels', scene.destroyed && scene.labelHost.labels === null, {});
}

main().catch((e: unknown) => fail(e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e)));
