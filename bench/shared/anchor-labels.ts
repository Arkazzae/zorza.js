// The scene owns fixed world-space anchors. All adapters write the same labels
// after rendering, using CSS pixels at the canvas's origin and a 0.1 px threshold.
export function createLabelWriter(count: number) {
  const layer = document.createElement('div');
  layer.className = 'anchor-labels';
  layer.setAttribute('aria-hidden', 'true');
  const elements: HTMLElement[] = [];
  const lastX = new Float32Array(count).fill(NaN);
  const lastY = new Float32Array(count).fill(NaN);
  const shown = new Int8Array(count).fill(-1);
  for (let i = 0; i < count; i++) {
    const el = document.createElement('span');
    el.textContent = String(i + 1);
    layer.append(el);
    elements.push(el);
  }
  document.body.append(layer);
  return (i: number, x: number, y: number, visible: boolean): void => {
    const state = Number(visible);
    const changed = shown[i] !== state;
    if (changed) {
      elements[i].style.visibility = visible ? 'visible' : 'hidden';
      shown[i] = state;
    }
    if (visible && (changed || Math.abs(x - lastX[i]) > 0.1 || Math.abs(y - lastY[i]) > 0.1)) {
      elements[i].style.transform = `translate3d(${x.toFixed(2)}px, ${y.toFixed(2)}px, 0)`;
      lastX[i] = x;
      lastY[i] = y;
    }
  };
}

/** Project with the active perspective camera after its engine updates the matrices. */
export function createMatrixLabels(points: Float32Array, width: number, height: number, near: number, viewProjection: () => ArrayLike<number>) {
  const write = createLabelWriter(points.length / 3);
  return (): void => {
    const m = viewProjection();
    for (let p = 0; p < points.length; p += 3) {
      const x = points[p], y = points[p + 1], z = points[p + 2];
      const w = m[3] * x + m[7] * y + m[11] * z + m[15];
      if (w <= near) { write(p / 3, 0, 0, false); continue; }
      const px = (1 + (m[0] * x + m[4] * y + m[8] * z + m[12]) / w) * width * 0.5;
      const py = (1 - (m[1] * x + m[5] * y + m[9] * z + m[13]) / w) * height * 0.5;
      write(p / 3, px, py, px >= 0 && px <= width && py >= 0 && py <= height);
    }
  };
}
