import { createEngine2D as open } from './vendor/zorzajs/2d/index.js';

const backend = new URLSearchParams(location.search).get('backend');
if (backend !== 'webgpu' && backend !== 'webgl2') {
  throw new Error('Choose a backend with ?backend=webgpu or ?backend=webgl2.');
}

export let engine;

export async function createEngine2D(canvas, options) {
  engine = await open(canvas, { ...options, backend, timestamps: backend === 'webgpu' });
  return engine;
}
