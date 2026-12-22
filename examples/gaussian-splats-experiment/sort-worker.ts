// The depth sort off the main thread. One order array travels back and forth, so no array is allocated after the
// first message (the browser still allocates each message event).

import { DepthSorter } from './sort.ts';

export type SortRequest =
  | { readonly type: 'init'; readonly positions: Float32Array }
  | { readonly type: 'sort'; readonly fx: number; readonly fy: number; readonly fz: number; readonly order: Uint32Array };
export interface SortReply { readonly order: Uint32Array; readonly milliseconds: number }

const scope = globalThis as unknown as {
  onmessage: (event: MessageEvent<SortRequest>) => void;
  postMessage(message: SortReply, transfer: ArrayBufferLike[]): void;
};
let positions = new Float32Array(0), sorter = new DepthSorter(0);

scope.onmessage = ({ data }) => {
  if (data.type === 'init') {
    positions = data.positions as Float32Array<ArrayBuffer>;
    sorter = new DepthSorter(positions.length / 3);
    return;
  }
  const start = performance.now();
  sorter.sort(positions, data.fx, data.fy, data.fz, data.order);
  scope.postMessage({ order: data.order, milliseconds: performance.now() - start }, [data.order.buffer]);
};
