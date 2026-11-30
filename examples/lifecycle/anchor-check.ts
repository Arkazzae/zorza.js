// mode=anchors: anchors against the rendered image. Small bright spheres on a
// black background, an anchor on each (world anchors and instance anchors
// with a local offset, the instances moving), at depths from 3 to 25 m. After
// the frame is drawn, the centroid of each sphere's bright pixels is found in
// a readback of the canvas and compared with the anchor's point, in CSS
// pixels. For instance anchors an invisible carrier moves and turns; the
// marker is attached to it with the anchor's offset, so the two must coincide.
// Run with --dpr 1 and 2 and with scale=0.7 (internal render scale): anchors
// are in canvas CSS pixels whatever the render resolution.

import { A_VISIBLE, A_X, A_Y, lookAt, type Camera, type Engine } from '../../src/engine.ts';
import { anchorOffset } from '../../src/ui/anchors.ts';
import { builder, finish, sphere } from '../shared/mesh-gen.ts';
import { addMaterial, addMesh, contentBuilder, finishContent } from '../shared/content.ts';
import { check, finishChecks, frames, harness, readCanvas, rng } from './harness.ts';

const MARKERS = 40;

export async function runAnchorCheck(engine: Engine, canvas: HTMLCanvasElement): Promise<void> {
  const c = contentBuilder();
  const glow = addMaterial(c, { name: 'marker', baseColorFactor: [0, 0, 0, 1], emissiveFactor: [4, 4, 4], roughnessFactor: 1 });
  const b = builder(); sphere(b, 0.06, 24, 16);
  const marker = addMesh(c, finish(b, 'marker', { material: glow }));
  const scene = await engine.createScene(finishContent(c), { dynamicCapacity: 2 * MARKERS });
  scene.envIntensity = 0;
  engine.post.dither = 0;
  engine.post.bloom = 0;
  const camera: Camera = engine.createCamera((55 * Math.PI) / 180, 0.1);
  lookAt(camera, 0.7, 1.4, 6, 0, 0.6, -6);
  const random = rng(4242);
  const carriers: number[] = [], anchors: number[] = [], offsets: number[][] = [];
  for (let i = 0; i < MARKERS; i++) {
    // Spread over the view at 3–25 m, kept apart so the bright blobs do not touch.
    const depth = 3 + (i / MARKERS) * 22, gx = (i % 8) / 7 - 0.5, gy = Math.floor(i / 8) / 4 - 0.5;
    const x = 0.7 + gx * depth * 0.9 + (random() - 0.5) * 0.2, y = 1.4 + gy * depth * 0.55, z = 6 - depth;
    const h = scene.spawn(marker);
    if (i % 2 === 0) {
      scene.setTransform(h, x, y, z, 0, 0, 0, 1, 1);
      anchors.push(scene.addAnchor(x, y, z));
      carriers.push(0);
      offsets.push([0, 0, 0]);
    } else {
      // An instance anchor on an invisible carrier; the marker is attached to the carrier at the same offset.
      const off = [0.4 * (random() - 0.5), 0.4 * (random() - 0.5), 0.4 * (random() - 0.5)];
      const carrier = scene.spawn(marker, { visible: false });
      scene.attach(h, carrier, { offset: [off[0], off[1], off[2], 1, 0, 0, 0, 1] });
      carriers.push(carrier);
      offsets.push([x, y, z]);
      anchors.push(scene.addInstanceAnchor(carrier, off[0], off[1], off[2]));
    }
  }
  harness.ready = true;
  let k = 0, pixels: Uint8ClampedArray | null = null;
  await frames((now) => {
    engine.frame(scene, camera, now, (_dt, t) => {
      for (let i = 1; i < MARKERS; i += 2) {
        // Carriers bob and turn about Y and X.
        const a = t * 0.7 + i, [x, y, z] = offsets[i];
        const qx = Math.sin(a * 0.3) * 0.3, qy = Math.sin(a / 2), l = Math.hypot(qx, qy, Math.cos(a / 2));
        scene.setTransform(carriers[i], x, y + 0.2 * Math.sin(a), z, qx / l, qy / l, 0, Math.cos(a / 2) / l, 1);
      }
    });
    harness.frame++;
    if (++k === 20) { pixels = readCanvas(canvas); return false; }
    return true;
  });
  const px = pixels!, w = canvas.width, h = canvas.height, cssW = canvas.clientWidth, cssH = canvas.clientHeight;
  // Captured by the frame closures' scope: dropped so the readback does not count as heap growth.
  pixels = null;
  const sx = w / cssW, sy = h / cssH;
  let worst = 0, measured = 0;
  const errors: number[] = [];
  for (let i = 0; i < MARKERS; i++) {
    const o = anchorOffset(scene.anchors, anchors[i]);
    if (scene.anchors.out[o + A_VISIBLE] === 0) continue;
    const ax = scene.anchors.out[o + A_X], ay = scene.anchors.out[o + A_Y];
    // Brightness-weighted centroid in a window around the anchor (backing-store pixels → CSS pixels).
    const cx = ax * sx, cy = ay * sy, rad = Math.ceil(14 * sx);
    let sw = 0, swx = 0, swy = 0;
    for (let yy = Math.max(0, Math.floor(cy) - rad); yy <= Math.min(h - 1, Math.floor(cy) + rad); yy++) {
      for (let xx = Math.max(0, Math.floor(cx) - rad); xx <= Math.min(w - 1, Math.floor(cx) + rad); xx++) {
        const v = px[(yy * w + xx) * 4 + 1];
        if (v < 8) continue;
        sw += v; swx += v * (xx + 0.5); swy += v * (yy + 0.5);
      }
    }
    if (sw === 0) continue;
    const ex = swx / sw / sx - ax, ey = swy / sw / sy - ay;
    const e = Math.hypot(ex, ey);
    errors.push(Math.round(e * 1000) / 1000);
    worst = Math.max(worst, e);
    measured++;
  }
  check('anchors: the projected points sit on the rendered markers (within 0.5 CSS px)', worst < 0.5 && measured >= MARKERS * 0.8,
    { worstCssPx: worst, markers: measured, devicePixelRatio, renderScale: engine.stats.renderScale, canvas: `${w}x${h}`, css: `${cssW}x${cssH}` });
  harness.stats.anchors = { errors, visible: scene.anchors.visible };
  void frames((now) => { engine.frame(scene, camera, now); harness.frame++; return true; });
  harness.stats.done = true;
  finishChecks();
}
