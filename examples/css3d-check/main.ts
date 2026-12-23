// The check page of zorzajs/css3d in a real browser: elements placed by createPanels over the engine's canvas, checked
// against three things that do not use its matrices: the engine's own projection of the same corners (projectAnchors),
// the pixels the engine drew for a quad of the same size and pose, and the ray from a screen point to the element's
// plane. Each check() of the page records one case. ?backend=webgpu|webgl2. Corners are within 0.01 CSS pixels at
// device pixel ratio 1.

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt, type Camera, type Engine, type Scene, type SceneContent } from '../../src/engine.ts';
import { createLabels } from '../../src/index.ts';
import { addInstanceAnchor, addWorldAnchor, anchorOffset, createAnchors, projectAnchors, A_X, A_Y } from '../../src/ui/anchors.ts';
import { check, checks, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';
import { createPanels, type Panel, type PanelOptions, type Panels } from '../../src/css3d/index.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
/** World units per CSS pixel: a 240 × 150 panel is 2.4 × 1.5 m. */
const UNIT = 0.01, W = 240, H = 150;
/** The accepted corner error, CSS pixels. */
const CORNER_PIXELS = devicePixelRatio === 1 ? 0.01 : 0.05;
const CORNERS: readonly (readonly [number, number])[] = [[0, 0], [1, 0], [1, 1], [0, 1]];

type V3 = [number, number, number];
type Quat = [number, number, number, number];
const turned = (axis: V3, angle: number): Quat => {
  const s = Math.sin(angle / 2) / Math.hypot(...axis);
  return [axis[0] * s, axis[1] * s, axis[2] * s, Math.cos(angle / 2)];
};
const rotate = (q: ArrayLike<number>, v: V3): V3 => {
  const [x, y, z, w] = [q[0], q[1], q[2], q[3]];
  const tx = 2 * (y * v[2] - z * v[1]), ty = 2 * (z * v[0] - x * v[2]), tz = 2 * (x * v[1] - y * v[0]);
  return [v[0] + w * tx + y * tz - z * ty, v[1] + w * ty + z * tx - x * tz, v[2] + w * tz + x * ty - y * tx];
};

/** A panel as the checks see it: its centre and axes in the world, computed here. */
interface Pose { centre: V3; right: V3; down: V3; normal: V3; halfWidth: number; halfHeight: number }

function pose(position: V3, q: Quat, parent: Pose | null = null, width = W, height = H): Pose {
  const axes: V3[] = [rotate(q, [1, 0, 0]), rotate(q, [0, -1, 0]), rotate(q, [0, 0, 1])];
  let centre = position;
  if (parent) {
    const lift = (v: V3): V3 => [0, 1, 2].map((k) => parent.right[k] * v[0] - parent.down[k] * v[1] + parent.normal[k] * v[2]) as V3;
    centre = lift(position).map((v, k) => v + parent.centre[k]) as V3;
    for (let i = 0; i < 3; i++) axes[i] = lift(axes[i]);
  }
  return { centre, right: axes[0], down: axes[1], normal: axes[2], halfWidth: width * UNIT / 2, halfHeight: height * UNIT / 2 };
}

const at = (p: Pose, u: number, v: number, lift = 0): V3 => [0, 1, 2].map((k) =>
  p.centre[k] + p.right[k] * (2 * u - 1) * p.halfWidth + p.down[k] * (2 * v - 1) * p.halfHeight + p.normal[k] * lift) as V3;

/** The engine's projection of world points, in CSS pixels of a view `width` × `height`. */
function project(scene: Scene, camera: Camera, points: V3[], width: number, height: number): [number, number][] {
  const set = createAnchors();
  const ids = points.map((p) => addWorldAnchor(set, ...p));
  projectAnchors(set, camera, scene.internal.dynamic, width, height);
  return ids.map((id) => [set.out[anchorOffset(set, id) + A_X], set.out[anchorOffset(set, id) + A_Y]]);
}

/** Zero-size children at an element's corners: their client rectangles are the corners as the browser drew them. */
function marks(element: HTMLElement): HTMLElement[] {
  return CORNERS.map(([u, v]) => {
    const mark = document.createElement('i');
    mark.className = 'mark';
    // From the border box's edge: an absolute child is placed from the padding box, 2 px in.
    mark.style.left = u ? 'calc(100% + 2px)' : '-2px';
    mark.style.top = v ? 'calc(100% + 2px)' : '-2px';
    element.append(mark);
    return mark;
  });
}

/** The largest distance between the browser's corners and the engine's, CSS pixels. */
function cornerError(layer: Panels, scene: Scene, camera: Camera, items: { marks: HTMLElement[]; pose: Pose; lift?: number }[]): number {
  const origin = layer.container.getBoundingClientRect();
  let worst = 0;
  for (const item of items) {
    const expected = project(scene, camera, CORNERS.map(([u, v]) => at(item.pose, u, v, item.lift ?? 0)), origin.width, origin.height);
    item.marks.forEach((mark, i) => {
      const r = mark.getBoundingClientRect();
      worst = Math.max(worst, Math.hypot(r.left - origin.left - expected[i][0], r.top - origin.top - expected[i][1]));
    });
  }
  return worst;
}

/** Where the ray through view point (x, y) meets the panel: distance along it and element pixels, or null. */
function rayHit(camera: Camera, width: number, height: number, x: number, y: number, p: Pose, margin: number): { t: number; u: number; v: number } | null | 'edge' {
  const m = camera.invViewProj, nx = x / width * 2 - 1, ny = 1 - y / height * 2;
  const unproject = (z: number): V3 => {
    const w = m[3] * nx + m[7] * ny + m[11] * z + m[15];
    return [0, 1, 2].map((k) => (m[k] * nx + m[4 + k] * ny + m[8 + k] * z + m[12 + k]) / w) as V3;
  };
  // Reverse-Z: 1 is the near plane, smaller is further.
  const near = unproject(1), far = unproject(0.5);
  const d = far.map((v, k) => v - near[k]) as V3;
  const length = Math.hypot(...d);
  const dot = (a: V3, b: V3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const facing = dot(d, p.normal);
  if (facing >= 0) return null;
  const t = dot(p.centre.map((v, k) => v - near[k]) as V3, p.normal) / facing;
  if (t <= 0) return null;
  const local = near.map((v, k) => v + d[k] * t - p.centre[k]) as V3;
  const u = dot(local, p.right), v = dot(local, p.down);
  const inside = Math.min(p.halfWidth - Math.abs(u), p.halfHeight - Math.abs(v));
  if (Math.abs(inside) < margin) return 'edge';
  return inside > 0 ? { t: t * length, u: (u + p.halfWidth) / UNIT, v: (v + p.halfHeight) / UNIT } : null;
}

/** The distance on screen from view point (x, y) to the panel's outline, CSS pixels; Infinity for a panel not wholly in front. */
function outlineDistance(camera: Camera, width: number, height: number, x: number, y: number, p: Pose): number {
  const m = camera.viewProj;
  const corners = CORNERS.map(([u, v]) => {
    const q = at(p, u, v), w = m[3] * q[0] + m[7] * q[1] + m[11] * q[2] + m[15];
    return [((m[0] * q[0] + m[4] * q[1] + m[8] * q[2] + m[12]) / w + 1) * width / 2, (1 - (m[1] * q[0] + m[5] * q[1] + m[9] * q[2] + m[13]) / w) * height / 2, w];
  });
  if (corners.some((c) => c[2] <= 0)) return Infinity;
  return Math.min(...corners.map((a, i) => {
    const b = corners[(i + 1) % 4], ex = b[0] - a[0], ey = b[1] - a[1];
    const t = Math.max(0, Math.min(1, ((x - a[0]) * ex + (y - a[1]) * ey) / (ex * ex + ey * ey)));
    return Math.hypot(x - a[0] - ex * t, y - a[1] - ey * t);
  }));
}

/**
 * Probes a grid of view points: elementFromPoint must give the panel the ray meets first, or nothing of the layer
 * where the ray meets none, and a mouse event there must carry the element pixel the ray meets.
 */
function pointerCheck(layer: Panels, camera: Camera, items: { element: HTMLElement; pose: Pose }[], onWrong?: (x: number, y: number) => void): Record<'probes' | 'hits' | 'other' | 'missing' | 'extra' | 'wrong' | 'farthestWrong' | 'offset', number> {
  const box = layer.container.getBoundingClientRect();
  let probes = 0, hits = 0, other = 0, missing = 0, extra = 0, offset = 0, farthest = 0;
  const screen = (p: Pose, u: number, v: number): [number, number] => {
    const m = camera.viewProj, q = at(p, u / (p.halfWidth * 2 / UNIT), v / (p.halfHeight * 2 / UNIT));
    const w = m[3] * q[0] + m[7] * q[1] + m[11] * q[2] + m[15];
    return [((m[0] * q[0] + m[4] * q[1] + m[8] * q[2] + m[12]) / w + 1) * box.width / 2, (1 - (m[1] * q[0] + m[5] * q[1] + m[9] * q[2] + m[13]) / w) * box.height / 2];
  };
  for (let y = 3.3; y < box.height; y += 7) {
    for (let x = 3.7; x < box.width; x += 7) {
      let best: { element: HTMLElement; t: number; u: number; v: number } | null = null, edge = false;
      for (const item of items) {
        // The browser's hit test is good to about a pixel, so points that close to an outline are left out.
        const hit = rayHit(camera, box.width, box.height, x, y, item.pose, 0.002);
        if (hit === 'edge' || outlineDistance(camera, box.width, box.height, x, y, item.pose) < 1) edge = true;
        else if (hit && (!best || hit.t < best.t)) best = { element: item.element, ...hit };
      }
      if (edge) continue;
      const cx = box.left + x, cy = box.top + y;
      const found = document.elementFromPoint(cx, cy)?.closest<HTMLElement>('.panel') ?? null;
      probes++;
      if (found !== (best?.element ?? null)) {
        if (!found) missing++; else if (!best) extra++; else other++;
        onWrong?.(x, y);
        farthest = Math.max(farthest, Math.min(...items.map((i) => outlineDistance(camera, box.width, box.height, x, y, i.pose))));
        continue;
      }
      if (!best) continue;
      hits++;
      let ox = NaN, oy = NaN;
      best.element.addEventListener('mousemove', (e) => { ox = e.offsetX; oy = e.offsetY; }, { once: true });
      best.element.dispatchEvent(new MouseEvent('mousemove', { clientX: cx, clientY: cy, bubbles: true }));
      // offsetX and offsetY are measured from the padding box, inside the 2 px border. The pixel they name is brought
      // back to the screen and compared with the point of the event, whose fraction the browser drops.
      const [sx, sy] = screen(items.find((i) => i.element === best.element)!.pose, ox + 2, oy + 2);
      offset = Math.max(offset, Math.hypot(sx - (Math.floor(cx) - box.left), sy - (Math.floor(cy) - box.top)));
    }
  }
  return { probes, hits, other, missing, extra, wrong: other + missing + extra, farthestWrong: Number(farthest.toFixed(2)), offset: Number(offset.toFixed(2)) };
}

function quad(name: string, width: number, height: number, material: number): ReturnType<typeof buildMesh> {
  const x = width / 2, y = height / 2;
  return buildMesh({
    name, material, positions: [-x, -y, 0, x, -y, 0, x, y, 0, -x, y, 0], normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], indices: [0, 1, 2, 0, 2, 3],
  });
}

async function setUp(canvas: HTMLCanvasElement, transparent: boolean): Promise<{ engine: Engine; scene: Scene; camera: Camera }> {
  const engine = await createEngine(canvas, { backend, transparent, fixedDt: 1 / 60, onError: fail });
  engine.resize(canvas.clientWidth, canvas.clientHeight, devicePixelRatio);
  const scene = await engine.createScene({
    meshes: [quad('quad', W * UNIT, H * UNIT, 0), quad('block', 1, 1, 1)],
    materials: [{ name: 'red', unlit: true, color: [1, 0, 0] }, { name: 'green', unlit: true, color: [0, 0.6, 0] }],
  } as unknown as SceneContent, { groups: true });
  const camera = engine.createCamera({ near: 0.1, far: 100 });
  lookAt(camera, 1.5, 1, 8, 0, 0, 0);
  return { engine, scene, camera };
}

function element(label: string): HTMLDivElement {
  const div = document.createElement('div');
  div.className = 'panel';
  const text = document.createElement('div');
  text.textContent = label;
  const button = document.createElement('button');
  button.textContent = 'count 0';
  let count = 0;
  button.addEventListener('click', () => { button.textContent = `count ${++count}`; });
  div.append(text, button);
  return div;
}

async function main(): Promise<void> {
  const canvas = document.getElementById('view') as HTMLCanvasElement;
  const { engine, scene, camera } = await setUp(canvas, false);
  harness.stats = { backend: engine.backend, dpr: devicePixelRatio, checksDone: false };
  const layer = createPanels(scene);
  let now = 0;
  const draw = (): void => { engine.frame(scene, camera, now += 16); };

  const panel = (label: string, position: V3, q: Quat, extra: Partial<PanelOptions> = {}): { panel: Panel; element: HTMLElement; marks: HTMLElement[]; pose: Pose } => {
    const e = element(label);
    const p = layer.add(e, { width: W, height: H, unit: UNIT, position, quaternion: q, ...extra });
    return { panel: p, element: e, marks: marks(e), pose: pose(position, q, null, p.width, p.height) };
  };
  const qa = turned([0.3, 1, 0.1], 0.7), qb = turned([1, 0.2, 0], -0.5), qc = turned([0, 1, 0.3], 0.6);
  const a = panel('turned', [-2.2, 0.4, 0.5], qa);
  const b = panel('tilted back', [1.9, -0.6, -0.4], qb);
  // Nested in the engine's terms: a child whose frame is its parent's.
  const local: V3 = [0.9, 1.1, 0.4];
  const child = panel('child of turned', local, qc, { parent: a.panel, width: 120, height: 70 });
  child.pose = pose(local, qc, a.pose, 120, 70);
  // Nested in the DOM: a child element that CSS lifts 60 px off its parent and turns, in the parent's 3D context.
  a.element.style.transformStyle = 'preserve-3d';
  const inner = document.createElement('div');
  inner.style.cssText = 'position:absolute;left:20px;top:70px;width:100px;height:40px;background:#a44;transform:translateZ(60px) rotateY(30deg)';
  a.element.append(inner);
  const innerMarks = CORNERS.map(([u, v]) => {
    const mark = document.createElement('i');
    mark.className = 'mark';
    mark.style.left = `${u * 100}%`; mark.style.top = `${v * 100}%`;
    inner.append(mark);
    return mark;
  });
  /** The same corners worked out in the world: CSS turns the child about its centre, then lifts it. */
  const innerExpected = (): [number, number][] => {
    const box = layer.container.getBoundingClientRect(), s = Math.sin(Math.PI / 6), c = Math.cos(Math.PI / 6);
    return project(scene, camera, CORNERS.map(([u, v]) => {
      // Centre of the child in the parent's border box: 2 px of border, then its own left and top.
      const cx = 2 + 20 + 50, cy = 2 + 70 + 20, dx = (u - 0.5) * 100, dy = (v - 0.5) * 40;
      const px = cx + dx * c, py = cy + dy, pz = 60 - dx * s;
      return at(a.pose, px / W, py / H, pz * UNIT);
    }), box.width, box.height);
  };
  const innerError = (): number => {
    const box = layer.container.getBoundingClientRect(), expected = innerExpected();
    return Math.max(...innerMarks.map((mark, i) => {
      const r = mark.getBoundingClientRect();
      return Math.hypot(r.left - box.left - expected[i][0], r.top - box.top - expected[i][1]);
    }));
  };

  const all = [a, b, child];
  for (const projection of ['perspective', 'orthographic'] as const) {
    camera.projection = projection; camera.height = 6;
    draw();
    const error = cornerError(layer, scene, camera, all);
    check(`${projection}: corners on the engine's projection, nested panel included`, error <= CORNER_PIXELS, { pixels: error });
    const deep = innerError();
    check(`${projection}: a DOM child lifted and turned by CSS stands where the world says`, deep <= CORNER_PIXELS, { pixels: deep });
    const box = layer.container.getBoundingClientRect(), corners = project(scene, camera, CORNERS.map(([u, v]) => at(b.pose, u, v)), box.width, box.height);
    const r = b.element.getBoundingClientRect();
    const bounds = Math.max(
      Math.abs(r.left - box.left - Math.min(...corners.map((c) => c[0]))), Math.abs(r.top - box.top - Math.min(...corners.map((c) => c[1]))),
      Math.abs(r.right - box.left - Math.max(...corners.map((c) => c[0]))), Math.abs(r.bottom - box.top - Math.max(...corners.map((c) => c[1]))),
    );
    check(`${projection}: getBoundingClientRect is the box of the projected corners`, bounds <= CORNER_PIXELS, { pixels: bounds });
    // The child lifted by CSS covers part of its parent and is not in this probe.
    inner.style.display = 'none';
    const pointer = pointerCheck(layer, camera, all);
    inner.style.display = '';
    (harness.stats as Record<string, unknown>)[`pointer ${projection}`] = pointer;
    check(`${projection}: elementFromPoint and offsetX follow the ray`, pointer.wrong <= 2 && pointer.farthestWrong <= 3 && pointer.hits > 300 && pointer.offset <= 2, pointer);
  }
  camera.projection = 'perspective';
  inner.remove();

  // Against the engine's own pixels: a red quad of the same size and pose, sampled 1.5 device pixels in and out.
  const drawn = scene.add(0);
  drawn.position.set(...(b.pose.centre));
  drawn.quaternion.set(...qb);
  draw();
  {
    const pixels = readCanvas(canvas), box = layer.container.getBoundingClientRect(), sx = canvas.width / box.width, sy = canvas.height / box.height;
    const corners = b.marks.map((m) => { const r = m.getBoundingClientRect(); return [(r.left - box.left) * sx, (r.top - box.top) * sy]; });
    const mid = [0, 1].map((k) => corners.reduce((s, c) => s + c[k], 0) / 4);
    const red = (x: number, y: number): boolean => {
      const o = (Math.floor(y) * canvas.width + Math.floor(x)) * 4;
      return pixels[o] > 120 && pixels[o + 1] < 80;
    };
    let inside = 0, outside = 0;
    for (let i = 0; i < 4; i++) {
      const p = corners[i], q = corners[(i + 1) % 4];
      // Along each edge, moved 1.5 px along its normal.
      let nx = q[1] - p[1], ny = p[0] - q[0];
      const n = Math.hypot(nx, ny);
      nx /= n; ny /= n;
      if (nx * ((p[0] + q[0]) / 2 - mid[0]) + ny * ((p[1] + q[1]) / 2 - mid[1]) < 0) { nx = -nx; ny = -ny; }
      for (let s = 0.05; s < 1; s += 0.05) {
        const x = p[0] + (q[0] - p[0]) * s, y = p[1] + (q[1] - p[1]) * s;
        if (red(x - nx * 1.5, y - ny * 1.5)) inside++;
        if (red(x + nx * 1.5, y + ny * 1.5)) outside++;
      }
    }
    check('the element\'s edges are the edges of the quad the engine drew', inside === 76 && outside === 0, { inside, outside, samples: 76 });
  }
  drawn.remove();

  // Depth between elements: two panels that cut through each other.
  const c = panel('cuts', [0, 1.3, 0], turned([0, 1, 0], 0.8));
  const d = panel('through', [0, 1.3, 0], turned([0, 1, 0], -0.8));
  draw();
  const cut = pointerCheck(layer, camera, [c, d, ...all]);
  (harness.stats as Record<string, unknown>)['pointer crossing'] = cut;
  check('two crossing panels are hit by depth', cut.wrong <= 2 && cut.farthestWrong <= 3 && cut.hits > 300, cut);
  c.panel.remove(); d.panel.remove();

  // Turned away: not drawn, not hit.
  const away = panel('away', [0, 1.3, 1], turned([0, 1, 0], Math.PI));
  draw();
  const centre = (p: Pose): [number, number] => {
    const box = layer.container.getBoundingClientRect(), [s] = project(scene, camera, [p.centre], box.width, box.height);
    return [box.left + s[0], box.top + s[1]];
  };
  check('a panel seen from behind is not hit', document.elementFromPoint(...centre(away.pose))?.closest('.panel') !== away.element, {});
  away.panel.remove();

  // Across the camera's plane: a floor strip from in front of the camera to behind it.
  const floor = panel('floor', [0, -1.5, 6], turned([1, 0, 0], -Math.PI / 2), { width: 300, height: 900 });
  draw();
  // Where each disagreement meets the floor's plane, in its element pixels, inside the panel or not.
  const planeAt: number[][] = [];
  const behind = pointerCheck(layer, camera, [floor, b, a, child], (x, y) => {
    const box = layer.container.getBoundingClientRect(), huge = 1e4;
    const hit = rayHit(camera, box.width, box.height, x, y, { ...floor.pose, halfWidth: huge, halfHeight: huge }, 0);
    if (hit && hit !== 'edge') planeAt.push([Math.round(hit.u - huge / UNIT + floor.panel.width / 2), Math.round(hit.v - huge / UNIT + floor.panel.height / 2)]);
    else planeAt.push([]);
  });
  (harness.stats as Record<string, unknown>).behindWrongAt = planeAt;
  (harness.stats as Record<string, unknown>)['pointer behind'] = behind;
  check('a panel that reaches behind the camera is cut there', behind.wrong <= behind.probes * 0.01, behind);
  floor.panel.remove();

  // Clipping: a panel over the canvas's edge is not hit outside it.
  const edge = panel('edge', [5.4, 0, 0], [0, 0, 0, 1]);
  draw();
  const box = layer.container.getBoundingClientRect(), corners = project(scene, camera, [at(edge.pose, 1, 0.5)], box.width, box.height);
  const outside = document.elementFromPoint(box.right + 4, box.top + corners[0][1]);
  check('the box clips to the canvas', corners[0][0] > box.width + 10 && !outside?.closest('.panel'), { rightEdge: corners[0][0], width: box.width });
  edge.panel.remove();

  // A follower of a turned, scaled instance, against the engine's instance anchors of the same corners.
  {
    const object = scene.add(1);
    object.position.set(0.5, -0.8, 1);
    object.quaternion.set(...turned([0.2, 1, 0.4], 0.5));
    object.scale = 0.8;
    const e = element('follows'), offset: V3 = [0, 1.2, 0.6];
    const follower = layer.add(e, { width: W, height: H, unit: UNIT, follow: object, offset });
    const corners = marks(e);
    const error = (): number => {
      const box = layer.container.getBoundingClientRect(), set = createAnchors();
      const ids = CORNERS.map(([u, v]) => addInstanceAnchor(set, object._handle, offset[0] + (u - 0.5) * W * UNIT, offset[1] - (v - 0.5) * H * UNIT, offset[2]));
      projectAnchors(set, camera, scene.internal.dynamic, box.width, box.height);
      return Math.max(...corners.map((m, i) => {
        const r = m.getBoundingClientRect(), o = anchorOffset(set, ids[i]);
        return Math.hypot(r.left - box.left - set.out[o + A_X], r.top - box.top - set.out[o + A_Y]);
      }));
    };
    draw();
    const first = error();
    object.position.x = -1;
    draw();
    const moved = error();
    check('a panel follows a turned and scaled instance', Math.max(first, moved) <= CORNER_PIXELS, { first, moved });

    // Keyboard and pointer: focus follows the browser's own answer to "can this be seen", visibility included. The
    // check cannot move focus itself: the runner's frame may not without a user's gesture.
    const button = e.querySelector('button')!;
    const reachable = (): boolean => button.checkVisibility({ visibilityProperty: true });
    const shown = reachable();
    object.visible = false;
    draw();
    const hidden = reachable();
    object.visible = true;
    const camera0 = [...camera.position] as V3;
    lookAt(camera, 0, 0, -8, 0, 0, -16);
    draw();
    const behind = reachable();
    lookAt(camera, ...camera0, 0, 0, 0);
    draw();
    check('only a shown element can be seen, so only it takes focus', shown && !hidden && !behind && reachable(), { shown, hidden, behind });
    follower.remove();
    object.remove();
  }

  // A group node, nested, hidden with its parent group.
  {
    const group = scene.createGroup({ position: [-1, 0.5, 0] }), node = scene.createGroup({ parent: group });
    const e = element('group');
    const q = turned([0, 1, 0], 0.4);
    node.quaternion.set(...q);
    layer.add(e, { width: W, height: H, unit: UNIT, follow: node });
    draw();
    const item = { marks: marks(e), pose: pose([-1, 0.5, 0], q) };
    const error = cornerError(layer, scene, camera, [item]);
    group.visible = false;
    draw();
    check('a panel follows a group node and hides with it', error <= CORNER_PIXELS && getComputedStyle(e).visibility === 'hidden', { pixels: error });
    group.remove();
    draw();
    check('the panel of a removed group node is gone', !e.isConnected, {});
  }

  // Writes: a still camera writes nothing.
  draw();
  const observer = new MutationObserver(() => {});
  observer.observe(layer.container, { subtree: true, attributes: true, attributeFilter: ['style'] });
  draw(); draw();
  const still = observer.takeRecords().length;
  camera.position[0] += 0.1;
  draw();
  const moving = observer.takeRecords().length;
  observer.disconnect();
  camera.position[0] -= 0.1;
  draw();
  check('a still camera writes no style', still === 0 && moving === all.length, { still, moving });

  // The box clips without being a scroll container, so focus on an element past the edge cannot scroll the view.
  {
    const e = element('past the edge');
    const panel = layer.add(e, { width: W, height: H, unit: UNIT, position: [7, 0, 0] });
    draw();
    const box = layer.container, before = a.element.getBoundingClientRect().left - box.getBoundingClientRect().left;
    e.querySelector('button')!.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    box.scrollLeft = 100;
    const after = a.element.getBoundingClientRect().left - box.getBoundingClientRect().left;
    check('nothing past the edge scrolls the view', box.scrollLeft === 0 && after === before, { scrollLeft: box.scrollLeft, moved: after - before });
    scrollTo(0, 0);
    panel.remove();
  }

  // A safe area moves the picture's centre.
  camera.safeArea = { x: canvas.width / 3, y: 0, width: canvas.width * 2 / 3, height: canvas.height };
  draw();
  const safe = cornerError(layer, scene, camera, all);
  check('a safe area moves the panels with the picture', safe <= CORNER_PIXELS, { pixels: safe });
  camera.safeArea = undefined;

  // The canvas moved in the page without changing size: fit().
  document.getElementById('below')!.style.paddingLeft = '57.5px';
  layer.fit();
  draw();
  const shifted = cornerError(layer, scene, camera, all);
  check('fit() follows a canvas that moved', shifted <= CORNER_PIXELS, { pixels: shifted });
  document.getElementById('below')!.style.paddingLeft = '';
  layer.fit();

  // Resize, to sizes that are not whole CSS pixels.
  const twoFrames = (): Promise<void> => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())));
  for (const [width, height] of [[641.5, 360.25], [800, 450]]) {
    canvas.style.width = `${width}px`; canvas.style.height = `${height}px`;
    engine.resize(width, height, devicePixelRatio);
    // The panels' own ResizeObserver measures the canvas; nothing here calls fit().
    await twoFrames();
    draw();
    const error = cornerError(layer, scene, camera, all);
    check(`resized to ${width} × ${height}`, error <= CORNER_PIXELS, { pixels: error });
  }

  // Beside the HTML labels of the same places: a label keeps its size and stays upright, a panel turns and shrinks.
  {
    draw();
    const labels = createLabels(scene);
    const tag = document.createElement('div');
    tag.className = 'tag';
    tag.textContent = 'label';
    labels.add(tag, { position: b.pose.centre });
    draw();
    const r = tag.getBoundingClientRect(), [x, y] = centre(b.pose), e = b.element.getBoundingClientRect();
    const centrePixels = Math.hypot((r.left + r.right) / 2 - x, (r.top + r.bottom) / 2 - y);
    (harness.stats as Record<string, unknown>).labels = { centrePixels, label: [r.width, r.height], panelBounds: [e.width, e.height] };
    check('a label and a panel of one place share its centre', centrePixels <= 0.1, { pixels: centrePixels });
    labels.remove();
  }

  // Two views side by side: a set of panels each, and their own elements.
  {
    const views = await engine.prepareViews(scene, [
      { camera, rect: { x: 0, y: 0, width: canvas.width / 2, height: canvas.height } },
      { camera: engine.createCamera({ projection: 'orthographic', height: 5, near: 0.1, far: 100 }), rect: { x: canvas.width / 2, y: 0, width: canvas.width / 2, height: canvas.height } },
    ]);
    const second = views.views[1].camera;
    lookAt(second, -3, 2, 6, 0, 0, 0);
    const sets = [createPanels(scene, { view: { list: views, index: 0 } }), createPanels(scene, { view: { list: views, index: 1 } })];
    const items = sets.map((set) => {
      const e = element('view');
      set.add(e, { width: W, height: H, unit: UNIT, position: b.pose.centre, quaternion: qb });
      return { marks: marks(e), pose: b.pose };
    });
    layer.container.style.visibility = 'hidden';
    engine.frameViews(scene, views, now += 16);
    const errors = sets.map((set, i) => cornerError(set, scene, i ? second : camera, [items[i]]));
    check('split views: each set follows its view\'s camera', Math.max(...errors) <= CORNER_PIXELS, { left: errors[0], right: errors[1] });
    for (const set of sets) set.remove();
    views.release();
    layer.container.style.visibility = '';
  }

  // The transparent canvas over its layer: where it drew nothing the element shows, and whatever it drew covers the
  // element, whether it is in front of it or behind it.
  const over = await setUp(document.getElementById('over') as HTMLCanvasElement, true);
  const overCanvas = document.getElementById('over') as HTMLCanvasElement;
  const holder = document.createElement('div');
  holder.style.cssText = 'position:absolute;left:11px;top:7px;width:800px;height:450px';
  overCanvas.before(holder);
  const under = createPanels(over.scene, { container: holder });
  const behindElement = element('under the canvas');
  under.add(behindElement, { width: W, height: H, unit: UNIT, position: [0, 0, 0] });
  const front = over.scene.add(1), back = over.scene.add(1);
  front.position.set(-0.8, 0, 1);
  back.position.set(0.9, 0, -1.5);
  const drawOver = (): void => { over.engine.frame(over.scene, over.camera, now += 16); };
  drawOver();
  {
    const pixels = readCanvas(overCanvas), area = under.container.getBoundingClientRect();
    const alphaAt = (p: V3): number => {
      const [[x, y]] = project(over.scene, over.camera, [p], area.width, area.height);
      return pixels[(Math.floor(y * overCanvas.height / area.height) * overCanvas.width + Math.floor(x * overCanvas.width / area.width)) * 4 + 3];
    };
    const alpha = { front: alphaAt([-0.8, 0, 1]), behind: alphaAt([0.9, 0, -1.5]), clear: alphaAt([0, 0.6, 0]) };
    check('transparent canvas over the element: front geometry covers it, clear pixels show it', alpha.front === 255 && alpha.clear === 0, alpha);
    check('transparent canvas over the element: geometry behind it covers it too (no hole can be punched)', alpha.behind === 255, alpha);
    const [[x, y]] = project(over.scene, over.camera, [[0, 0.6, 0]], area.width, area.height);
    document.getElementById('above')!.scrollIntoView();
    const moved = under.container.getBoundingClientRect();
    check('a canvas with pointer-events none lets the pointer reach the element', document.elementFromPoint(moved.left + x, moved.top + y)?.closest('.panel') === behindElement, {});
    scrollTo(0, 0);
  }

  // For the capture: two crossing panels and the strip that reaches behind the camera stay on the page.
  panel('cuts', [0, 1.3, 0], turned([0, 1, 0], 0.8));
  panel('through', [0, 1.3, 0], turned([0, 1, 0], -0.8));
  panel('floor', [0, -1.5, 6], turned([1, 0, 0], -Math.PI / 2), { width: 300, height: 900 });
  draw();
  drawOver();
  // Destroying a scene takes its elements out of the page.
  {
    const gone = await engine.createScene({ meshes: [quad('gone', 1, 1, 0)], materials: [{ name: 'red' }] } as unknown as SceneContent);
    const set = createPanels(gone), e = element('gone');
    set.add(e, { width: W, height: H });
    engine.frame(gone, camera, now += 16);
    const shown = e.isConnected && set.container.isConnected;
    gone.destroy();
    check('scene.destroy() takes the elements and their box out of the page', shown && !e.isConnected && !set.container.isConnected, {});
    draw();
  }
  (harness.stats as Record<string, unknown>).measured = checks.map((c) => `${c.name}: ${JSON.stringify(c.measured)}`);
  finishChecks();
  const tick = (): void => {
    draw();
    drawOver();
    harness.frame++;
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => fail(e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e)));
