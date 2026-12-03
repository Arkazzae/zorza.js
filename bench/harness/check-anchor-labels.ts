import type { CameraPose, Scene } from '../shared/types.ts';

/** Outside timing windows, check the actual DOM independently of each adapter's camera. */
export function checkAnchorLabels(scene: Scene, pose: CameraPose, width: number, height: number): void {
  const points = scene.anchors!;
  const elements = document.querySelectorAll<HTMLElement>('.anchor-labels span');
  if (elements.length !== points.length / 3) throw new Error(`expected ${points.length / 3} HTML labels, found ${elements.length}`);
  const [ex, ey, ez] = pose.eye;
  const dx = pose.target[0] - ex, dy = pose.target[1] - ey, dz = pose.target[2] - ez;
  const length = Math.hypot(dx, dy, dz);
  const fx = dx / length, fy = dy / length, fz = dz / length;
  const horizontal = Math.hypot(fx, fz);
  const rx = -fz / horizontal, rz = fx / horizontal;
  const focal = height / (2 * Math.tan(scene.fovY / 2));
  for (let i = 0; i < elements.length; i++) {
    const x = points[i * 3] - ex, y = points[i * 3 + 1] - ey, z = points[i * 3 + 2] - ez;
    const depth = fx * x + fy * y + fz * z;
    const px = width / 2 + (rx * x + rz * z) * focal / depth;
    const up = -rz * fy * x + horizontal * y + rx * fy * z;
    const py = height / 2 - up * focal / depth;
    const visible = depth > scene.near && px >= 0 && px <= width && py >= 0 && py <= height;
    const el = elements[i];
    if (el.textContent !== String(i + 1) || el.style.visibility !== (visible ? 'visible' : 'hidden')) {
      throw new Error(`wrong text or visibility for anchor ${i + 1}`);
    }
    if (!visible) continue;
    const m = new DOMMatrixReadOnly(el.style.transform);
    // The writer keeps the last transform for movements within 0.1 CSS px.
    if (Math.abs(m.e - px) > 0.12 || Math.abs(m.f - py) > 0.12) {
      throw new Error(`anchor ${i + 1} projected to ${m.e},${m.f}, expected ${px},${py}`);
    }
  }
}
