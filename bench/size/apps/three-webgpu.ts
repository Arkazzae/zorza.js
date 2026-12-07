// Minimal three.js app on WebGPURenderer (tools/size.ts), from 'three/webgpu' as three's WebGPU examples import it.
import {
  Color, DirectionalLight, HemisphereLight, Mesh, MeshStandardMaterial, NeutralToneMapping, PerspectiveCamera, PlaneGeometry, Scene,
  SphereGeometry, WebGPURenderer,
} from 'three/webgpu';
import { fail, state, wanted } from './common.ts';
import { runThree } from './three-scene.ts';

async function main(): Promise<void> {
  const renderer = new WebGPURenderer({ canvas: document.querySelector('canvas')!, antialias: true });
  await renderer.init();
  state.backend = (renderer.backend as { isWebGPUBackend?: boolean }).isWebGPUBackend ? 'webgpu' : 'webgl2';
  if (state.backend !== wanted) throw new Error(`three started ${state.backend}, not ${wanted}`);
  runThree({ Scene, PerspectiveCamera, Mesh, SphereGeometry, PlaneGeometry, MeshStandardMaterial, Color, DirectionalLight, HemisphereLight, NeutralToneMapping }, renderer);
}

main().catch(fail);
