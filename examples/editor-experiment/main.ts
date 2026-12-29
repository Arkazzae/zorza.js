// A level editor in a page, built from the package's public entries: click selects, the gizmo moves, Ctrl+Z and
// Ctrl+Y undo and redo, Ctrl+S saves to localStorage and Reload reads it back. With ?check=1 the page drives itself
// and compares pictures: an edit that is undone, and a document that is saved and loaded, draw the same pixels.
//   node tools/build.ts && node tools/shot.ts --page examples/editor-experiment/index.html --url-params "check=1"
// ?backend=webgl2 takes the other backend.

import { createEngine, createOrbit, lookAt } from '../../src/index.ts';
import { createGizmo, createOutline, type Gizmo, type GizmoMode, type Outline, type OutlineSet } from '../../src/scene/editing.ts';
import { rayFromCss } from '../../src/input/index.ts';
import { check, checks as results, diffImages, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';
import { createEditor } from './editor.ts';
import { createLevelAssets } from './level.ts';

const params = new URLSearchParams(location.search);
const BACKEND = params.get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const CHECK = params.has('check');
const KEY = 'zorza-editor-experiment';
const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const canvas = $<HTMLCanvasElement>('view');
/** The saved document: in localStorage, or in the page's memory where a sandbox refuses it. */
let memory: string | null = null;
function store(text: string): void {
  memory = text;
  try { localStorage.setItem(KEY, text); } catch { /* memory holds it */ }
}
function stored(): string | null {
  try { return localStorage.getItem(KEY) ?? memory; } catch { return memory; }
}

async function main(): Promise<void> {
  if (CHECK) { canvas.width = 640; canvas.height = 400; canvas.style.width = '640px'; canvas.style.height = '400px'; }
  const engine = await createEngine(canvas, { backend: BACKEND });
  const camera = engine.createCamera();
  lookAt(camera, 5, 5, 9, 0, 0.5, 0);
  const editor = await createEditor(engine, createLevelAssets(), camera);
  const orbit = CHECK ? null : createOrbit(camera, canvas, { claimPointer: (e) => gizmo.claimPointer(e) });

  let gizmo: Gizmo, outline: Outline, chosen: OutlineSet, mode: GizmoMode = 'translate';
  /** The handles and the outline belong to a scene, so a loaded document gets new ones. */
  async function bind(): Promise<void> {
    outline = await createOutline(editor.scene);
    chosen = outline.createSet({ width: 3 });
    gizmo = createGizmo(editor.scene, { camera, canvas, mode, onEnd: (change) => { editor.commitDrag(change); refresh(); } });
    refresh();
  }

  function refresh(): void {
    chosen.clear();
    for (const id of editor.selection) chosen.add(editor.node(id));
    const primary = editor.selection.at(-1);
    if (primary === undefined) gizmo.detach();
    else if (!gizmo.dragging) gizmo.attach(editor.node(primary));
    gizmo.mode = mode;
    $('items').replaceChildren(...editor.items().map((id) => {
      const li = document.createElement('li'), button = document.createElement('button');
      button.textContent = `${editor.node(id).name ?? ''} ${id}`;
      button.setAttribute('aria-pressed', String(editor.selection.includes(id)));
      button.onclick = (e) => { editor.select(id, e.shiftKey); refresh(); };
      li.append(button);
      return li;
    }));
    $('inspector').hidden = primary === undefined;
    if (primary !== undefined) {
      const at = editor.pose(primary).position, object = editor.object(primary);
      $('name').textContent = primary;
      (['x', 'y', 'z'] as const).forEach((axis, k) => { $<HTMLInputElement>(axis).value = String(+at[k].toFixed(3)); });
      $<HTMLInputElement>('visible').checked = editor.node(primary).visible;
      const material = $<HTMLSelectElement>('material');
      material.disabled = object === null;
      if (object !== null) material.value = String(object.material);
    }
    $<HTMLButtonElement>('undo').disabled = editor.history.undoCount === 0;
    $<HTMLButtonElement>('redo').disabled = editor.history.redoCount === 0;
    $('status').textContent = editor.history.dirty ? 'unsaved changes' : 'saved';
  }

  const at = (): [number, number, number] => [Math.round(camera.target[0]) + editor.items().length % 5 - 2, 0.5, Math.round(camera.target[2])];
  const act: Record<string, () => unknown> = {
    'add-crate': () => editor.select(editor.addItem({ mesh: 'crate', position: at() })),
    'add-pillar': () => { const p = at(); editor.select(editor.addItem({ mesh: 'pillar', position: [p[0], 1, p[2]] })); },
    'add-lamp': () => { const p = at(); editor.select(editor.addLamp({ position: [p[0], 2.5, p[2]] })); },
    duplicate: () => { if (editor.selection.length > 0) editor.duplicate(editor.selection).forEach((id, i) => editor.select(id, i > 0)); },
    delete: () => { if (editor.selection.length > 0) editor.remove(editor.selection); },
    undo: () => editor.history.undo(),
    redo: () => editor.history.redo(),
    translate: () => setMode('translate'),
    rotate: () => setMode('rotate'),
    scale: () => setMode('scale'),
    save: () => store(JSON.stringify({ scene: editor.save(), history: editor.saveHistory() })),
    reload: () => reload(stored()),
  };
  function setMode(next: GizmoMode): void {
    mode = next;
    for (const m of ['translate', 'rotate', 'scale']) $(m).setAttribute('aria-pressed', String(m === mode));
  }
  async function reload(document: string | null): Promise<void> {
    if (document === null) return;
    const saved = JSON.parse(document) as { scene: string; history: string };
    gizmo.remove();
    outline.destroy();
    try {
      await editor.load(saved.scene);
      editor.loadHistory(saved.history);
    } finally {
      await bind();
    }
  }
  async function run(name: string): Promise<void> {
    try {
      await act[name]();
      refresh();
    } catch (error) {
      $('status').textContent = error instanceof Error ? error.message : String(error);
    }
  }

  const material = $<HTMLSelectElement>('material');
  material.replaceChildren(...['wood', 'stone', 'brass'].map((name) => new Option(name)));
  for (const name of Object.keys(act)) $(name).onclick = () => { void run(name); };
  const primary = (): string => editor.selection.at(-1)!;
  for (const [k, axis] of (['x', 'y', 'z'] as const).entries()) {
    $(axis).onchange = () => {
      const value = Number($<HTMLInputElement>(axis).value), position = [...editor.pose(primary()).position];
      if (Number.isFinite(value)) { position[k] = value; editor.setPose(primary(), { position }); }
      refresh();
    };
  }
  $('visible').onchange = () => { editor.setVisible(primary(), $<HTMLInputElement>('visible').checked); refresh(); };
  material.onchange = () => { editor.setMaterial(primary(), material.value); refresh(); };

  // A click that neither took a handle nor turned the camera selects.
  let press: { x: number; y: number; handle: boolean } | null = null;
  const ray = new Float32Array(6);
  canvas.addEventListener('pointerdown', (e) => { press = e.button === 0 ? { x: e.offsetX, y: e.offsetY, handle: gizmo.handle !== null } : null; });
  canvas.addEventListener('pointerup', (e) => {
    if (press === null || press.handle || Math.hypot(e.offsetX - press.x, e.offsetY - press.y) > 4) return;
    editor.pick(rayFromCss(ray, e.offsetX, e.offsetY, canvas.clientWidth, canvas.clientHeight, camera.invViewProj), e.shiftKey);
    refresh();
  });
  addEventListener('keydown', (e) => {
    if (e.target instanceof HTMLInputElement) return;
    const key = e.key.toLowerCase(), command = e.ctrlKey || e.metaKey;
    const name = command ? (key === 'z' ? (e.shiftKey ? 'redo' : 'undo') : key === 'y' ? 'redo' : key === 'd' ? 'duplicate' : key === 's' ? 'save' : null)
      : key === 'delete' ? 'delete' : key === 'w' ? 'translate' : key === 'e' ? 'rotate' : key === 'r' ? 'scale' : null;
    if (name === null) return;
    e.preventDefault();
    void run(name);
  });

  await bind();
  if (CHECK) return checks();

  // A first level to work on; it is not part of the history.
  editor.addItem({ mesh: 'crate', position: [-2, 0.5, 0] });
  editor.addItem({ mesh: 'pillar', position: [1.5, 1, -1] });
  editor.addLamp({ position: [0, 2.5, 1] });
  editor.history.load({ done: [], undone: [] });
  refresh();
  let last = 0;
  const tick = (now: number): void => {
    harness.frame++;
    orbit!.update(Math.min((now - last) / 1000, 0.1));
    last = now;
    gizmo.update();
    engine.frame(editor.scene, camera, now);
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  harness.ready = true;

  async function checks(): Promise<void> {
    engine.post.dither = 0;
    let now = 0;
    const draw = (): Uint8ClampedArray => {
      let pixels!: Uint8ClampedArray;
      for (let i = 0; i < 3; i++) { gizmo.update(); engine.frame(editor.scene, camera, now += 16); pixels = readCanvas(canvas); }
      return pixels;
    };
    const differ = (a: Uint8ClampedArray, b: Uint8ClampedArray): number => diffImages(a, b, canvas.width).pixels;
    const clean = (): boolean => engine.stats.gpuErrors === 0 && engine.stats.lateCompiles === 0;

    const empty = draw();
    const crate = editor.addItem({ mesh: 'crate', position: [-2, 0.5, 0], tint: [1, 0.3, 0.2, 1] });
    editor.addItem({ mesh: 'pillar', position: [1.5, 1, -1], material: 'brass' });
    editor.addLamp({ position: [0, 2.5, 1] });
    refresh();
    const built = draw();
    check('built', differ(built, empty) > 3000, { pixels: differ(built, empty) });

    editor.select(crate);
    refresh();
    const marked = draw();
    check('outline and handles', differ(marked, built) > 500, { pixels: differ(marked, built) });

    // A drag along x with real pointer events on the canvas, from the handle's middle, one metre.
    const box = canvas.getBoundingClientRect();
    const screen = (x: number, y: number, z: number): [number, number] => {
      const m = camera.viewProj, w = m[3] * x + m[7] * y + m[11] * z + m[15];
      return [((m[0] * x + m[4] * y + m[8] * z + m[12]) / w + 1) / 2 * box.width, (1 - (m[1] * x + m[5] * y + m[9] * z + m[13]) / w) / 2 * box.height];
    };
    const origin = editor.pose(crate).position;
    const depth = Math.hypot(camera.position[0] - origin[0], camera.position[1] - origin[1], camera.position[2] - origin[2]);
    // Sixty hundredths of the x handle, which is 90 CSS pixels long at this depth.
    const length = 90 * 2 * depth * Math.tan(camera.fovY / 2) / box.height;
    const send = (type: string, p: readonly [number, number], buttons: number): void => {
      canvas.dispatchEvent(new PointerEvent(type, { clientX: box.left + p[0], clientY: box.top + p[1], pointerId: 1, pointerType: 'mouse', button: 0, buttons, bubbles: true }));
    };
    const from = screen(origin[0] + length * 0.6, origin[1], origin[2]), to = screen(origin[0] + length * 0.6 + 1, origin[1], origin[2]);
    send('pointerdown', from, 1); send('pointermove', to, 1); send('pointerup', to, 0);
    const moved = editor.pose(crate).position[0] - origin[0];
    check('drag', Math.abs(moved - 1) < 0.02 && editor.selection.at(-1) === crate, { moved: moved.toFixed(4), steps: editor.history.undoCount });

    editor.select(null);
    refresh();
    const dragged = draw();
    editor.history.undo();
    const back = draw();
    editor.history.redo();
    const again = draw();
    check('undo and redo of the drag', differ(back, built) === 0 && differ(again, dragged) === 0 && differ(dragged, built) > 500,
      { back: differ(back, built), again: differ(again, dragged), moved: differ(dragged, built) });

    editor.remove(editor.items());
    const cleared = draw();
    editor.history.undo();
    check('delete all and undo', differ(cleared, empty) === 0 && differ(draw(), dragged) === 0,
      { cleared: differ(cleared, empty), restored: differ(draw(), dragged) });

    await run('save');
    const saved = editor.save();
    editor.remove(editor.items());
    await reload(stored());
    const loaded = draw();
    check('save and reload', differ(loaded, dragged) === 0 && editor.save() === saved, { pixels: differ(loaded, dragged), bytes: saved.length });
    // Four steps back: the delete is not in the saved history, the drag and the three additions are.
    for (let i = 0; i < 4; i++) editor.history.undo();
    refresh();
    check('undo after reload', differ(draw(), empty) === 0 && editor.items().length === 0, { pixels: differ(draw(), empty), items: editor.items().length });
    for (let i = 0; i < 4; i++) editor.history.redo();
    check('redo after reload', differ(draw(), dragged) === 0, { pixels: differ(draw(), dragged) });

    // A level of 300 items: what saving, loading and an undo of deleting everything cost on the CPU.
    for (let i = 0; i < 300; i++) editor.addItem({ mesh: i % 2 ? 'pillar' : 'crate', position: [i % 20 - 10, 0.5, Math.floor(i / 20) - 8] });
    const time = async (work: () => unknown): Promise<string> => { const t = performance.now(); await work(); return (performance.now() - t).toFixed(1); };
    let text = '';
    const saveMs = await time(() => { text = editor.save(); });
    const deleteMs = await time(() => editor.remove(editor.items()));
    const undoMs = await time(() => editor.history.undo());
    const historyBytes = editor.saveHistory().length;
    gizmo.remove(); outline.destroy();
    const loadMs = await time(() => editor.load(text));
    await bind();
    draw();
    const level = { items: editor.items().length, saveMs, deleteMs, undoMs, loadMs, documentBytes: text.length, historyBytes };
    check('300 items', editor.items().length === 303, level);
    check('clean', clean(), { gpu: engine.stats.gpuErrors, late: engine.stats.lateCompiles });
    harness.stats.measured = Object.fromEntries(results.map((c) => [c.name, c.measured]));
    finishChecks();
    const keep = (): void => { harness.frame++; gizmo.update(); engine.frame(editor.scene, camera, now += 16); requestAnimationFrame(keep); };
    requestAnimationFrame(keep);
  }
}

main().catch((e: unknown) => fail(e instanceof Error ? `${e.message}\n${e.stack}` : String(e)));
