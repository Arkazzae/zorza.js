/** Packed median-split hierarchy shared by standalone triangle consumers. */
export interface TriangleBvh {
  readonly nodeBox: Float64Array;
  readonly nodeA: Int32Array;
  readonly nodeB: Int32Array;
  readonly nodeCount: number;
  readonly triOrder: Int32Array;
}

/** Inputs are validated by the consumer before building the hierarchy. */
export function buildTriangleBvh(V: Float64Array, I: Int32Array, leafSize: number): TriangleBvh {
  const tc = Math.floor(I.length / 3);
  // BVH: top-down median split on the widest centroid axis.
  const order = new Int32Array(tc);
  for (let t = 0; t < tc; t++) order[t] = t;
  const cent = new Float64Array(3 * tc);
  for (let t = 0; t < tc; t++) for (let k = 0; k < 3; k++) cent[3 * t + k] = (V[3 * I[3 * t] + k] + V[3 * I[3 * t + 1] + k] + V[3 * I[3 * t + 2] + k]) / 3;
  const boxes: number[] = [], na: number[] = [], nb: number[] = [];
  const build = (start: number, end: number): number => {
    const node = na.length;
    na.push(0); nb.push(0);
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
    let cx0 = Infinity, cy0 = Infinity, cz0 = Infinity, cx1 = -Infinity, cy1 = -Infinity, cz1 = -Infinity;
    for (let i = start; i < end; i++) {
      const t = order[i];
      for (let k = 0; k < 3; k++) {
        const v = 3 * I[3 * t + k];
        x0 = Math.min(x0, V[v]); y0 = Math.min(y0, V[v + 1]); z0 = Math.min(z0, V[v + 2]);
        x1 = Math.max(x1, V[v]); y1 = Math.max(y1, V[v + 1]); z1 = Math.max(z1, V[v + 2]);
      }
      cx0 = Math.min(cx0, cent[3 * t]); cy0 = Math.min(cy0, cent[3 * t + 1]); cz0 = Math.min(cz0, cent[3 * t + 2]);
      cx1 = Math.max(cx1, cent[3 * t]); cy1 = Math.max(cy1, cent[3 * t + 1]); cz1 = Math.max(cz1, cent[3 * t + 2]);
    }
    boxes.push(x0, y0, z0, x1, y1, z1);
    if (end - start <= leafSize) { na[node] = -1 - start; nb[node] = end - start; return node; }
    const ex = cx1 - cx0, ey = cy1 - cy0, ez = cz1 - cz0;
    const axis = ex >= ey && ex >= ez ? 0 : ey >= ez ? 1 : 2;
    const sub = Array.from(order.subarray(start, end)).sort((p, q) => cent[3 * p + axis] - cent[3 * q + axis] || p - q);
    order.set(sub, start);
    const mid = (start + end) >> 1;
    const l = build(start, mid), r = build(mid, end);
    na[node] = l; nb[node] = r;
    return node;
  };
  build(0, tc);
  return { nodeBox: Float64Array.from(boxes), nodeA: Int32Array.from(na), nodeB: Int32Array.from(nb),
    nodeCount: na.length, triOrder: order };
}
