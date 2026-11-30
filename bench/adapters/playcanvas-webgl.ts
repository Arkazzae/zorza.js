// Bundle entry: PlayCanvas, webgl2 device.
import * as pc from 'playcanvas';
import { createPlayCanvasAdapter } from './playcanvas-common.ts';
import type { Adapter } from '../harness/adapter.ts';

export function createAdapter(): Adapter {
  return createPlayCanvasAdapter(pc, 'webgl2');
}
